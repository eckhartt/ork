import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Command } from 'commander';
import { OrkError, bodyVersion, canonicalBody } from '@ork/core';
import {
  DraftSaver,
  makeBase,
  openDraftStore,
  readDraftKey,
  type ClientPersistence,
  type DraftKey,
  type RecordReader,
} from '@ork/core/client-persistence';
import {
  OPERATIONS,
  RemoteError,
  STREAM_ROUTE,
  STREAM_TICKET_RE,
  STREAM_TICKETS_ROUTE,
  PROFILE_ID_RE,
  REMOTE_PROFILE_VERSION,
  parseClientFrame,
  parseEnvelope,
  streamProtocols,
  type EndpointProfile,
  type OperationName,
  type RemoteFetch,
} from '@ork/core/remote';
import { osCredentialLookup, storeHint, type CredentialLookup } from './credentials.js';
import {
  ORK_REMOTE_NOT_CONFIGURED,
  openRemote,
  REMOTE_RECORD_KINDS,
  associateCheckout,
  listAssociations,
  readProfileRecord,
  saveProfile,
  recordedWrite,
  remoteStore,
  selectRoute,
  settle,
  type RemoteSession,
} from './remote.js';
import { fail, printJson } from './ui.js';
import { captureLegacyDraft } from '@ork/core/handover';
import { handoverPrepared } from './handover.js';

/**
 * The desktop chassis's native bridge to migrated graphs (ticket
 * `01M44WRMWZ`; specification `01M44SZ5ZZ` §7 and §8).
 *
 * The webview never holds a key. Every graph request it makes runs as one
 * `ork remote-graph bridge` process, exactly as its device-state requests do:
 * one JSON request on stdin, one JSON line on stdout. That process reads the
 * profile from this device's ClientPersistence, looks the key up in the OS
 * credential store by its reference, and makes the authenticated HTTPS
 * request with the shared RemoteClient. What goes back to the page is the
 * service's answer — result, receipt, identities, codes — and never the key.
 *
 * Writes keep the CLI's rule: validated, then durably recorded on this device
 * under the page's operation ID *before* they are sent (`recordedWrite`), so a
 * window that dies mid-request leaves an ID to recover by receipt. Body saves
 * do not come through `write` at all: they go through `draft`, the approved
 * `DraftSaver` over the same durable per-draft records the CLI uses, so text
 * is on this device before it is on the wire and an acknowledgement settles
 * only the local revision it was sent for.
 *
 * The live stream is `ork remote-graph stream`: one long-lived process per
 * connection that mints the single-use ticket with the key and the profile's
 * configured Origin, holds the WebSocket and relays frames as lines. The
 * ticket stays in that process too.
 *
 * Nothing here elects, contacts or starts a local service, opens a graph
 * store or falls back to one. A failure is the answer.
 */

export const GRAPH_BRIDGE_OPS = [
  'mode',
  'profiles',
  'route',
  'graphs',
  'read',
  'write',
  'status',
  'draft',
  'drafts',
  'settings',
  'saveProfile',
  'associate',
  'setMode',
  // The stopped-service handover: is the old window asked to flush its
  // drafts at quit, and the durable flush of one draft (no network, no daemon).
  'handover',
  'captureDraft',
] as const;
export type GraphBridgeOp = (typeof GRAPH_BRIDGE_OPS)[number];

export const DRAFT_ACTIONS = ['view', 'recordBase', 'edit', 'submit', 'reconcile', 'rebase', 'discardRecovery'] as const;
export type DraftAction = (typeof DRAFT_ACTIONS)[number];

/** The bridge's own refusal for a request it will not run. */
const ORK_BAD_REQUEST = 'ORK_BAD_REQUEST';

export type GraphBridgeAnswer =
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        outcome?: string;
        operationId?: string;
        details?: Record<string, unknown>;
        receipt?: unknown;
        generation?: string;
        revision?: string;
      };
    };

export interface GraphBridgeDeps {
  store?: ClientPersistence;
  lookup?: CredentialLookup;
  fetch?: RemoteFetch;
  /** Where a relative checkout resolves from (the chassis passes absolute ones). */
  cwd?: string;
}

// ── the desktop mode switch ───────────────────────────────────────────

/**
 * Whether the desktop window on this device uses remote profiles directly.
 *
 * `legacy` — the default, and what an absent record means — keeps the window
 * on the local daemon exactly as before. `direct` puts it on remote profiles
 * and ClientPersistence: no daemon is elected for it, its arrangement lives on
 * this device, and a checkout with no association is refused rather than
 * served locally. It is an explicit device choice, so configuring a profile
 * for the CLI never moves the desktop by itself.
 */
export type DesktopMode = 'direct' | 'legacy';

const MODE_KIND = 'remote-desktop';
const MODE_KEY = 'mode';

interface ModeRecord {
  v: typeof REMOTE_PROFILE_VERSION;
  mode: DesktopMode;
  setAt: string;
}

const modeReader: RecordReader<ModeRecord> = (value) => {
  const v = value as ModeRecord;
  if (typeof value !== 'object' || value === null || v.v !== REMOTE_PROFILE_VERSION) return { ok: false, reason: 'not a desktop mode record' };
  if (v.mode !== 'direct' && v.mode !== 'legacy') return { ok: false, reason: 'unknown desktop mode' };
  if (Object.keys(value).some((k) => !['v', 'mode', 'setAt'].includes(k))) return { ok: false, reason: 'unexpected fields' };
  return { ok: true, value: v };
};

export function readDesktopMode(store: ClientPersistence): DesktopMode {
  const read = store.readRecord(MODE_KIND, MODE_KEY, modeReader);
  if (read.state === 'absent') return 'legacy';
  if (read.state === 'refused') {
    throw new OrkError(`the desktop mode record could not be read (${read.reason}); the window stays where it is`, read.code);
  }
  return read.value.mode;
}

export function writeDesktopMode(store: ClientPersistence, mode: DesktopMode): void {
  const read = store.readRecord(MODE_KIND, MODE_KEY, modeReader);
  if (read.state === 'refused') throw new OrkError(`the desktop mode record could not be read (${read.reason}); nothing was saved`, read.code);
  const wrote = store.casRecord(MODE_KIND, MODE_KEY, read.revision, { v: REMOTE_PROFILE_VERSION, mode, setAt: new Date().toISOString() }, modeReader);
  if (!wrote.ok) throw new OrkError('the desktop mode changed while it was being saved; nothing was saved — try again', wrote.code);
}

/**
 * Every endpoint profile on this device — ID, service and origin, never the
 * key or its reference — so a window can find the explicit profile behind a
 * stored service ID. Each is read back through the validated record path; an
 * unreadable one is reported, never guessed at.
 */
export function listProfiles(store: ClientPersistence): {
  profiles: Array<{ profileId: string; serviceId: string; origin: string }>;
  refused: Array<{ file: string; reason: string }>;
} {
  const dir = join(store.root, 'records', REMOTE_RECORD_KINDS.profile);
  const profiles: Array<{ profileId: string; serviceId: string; origin: string }> = [];
  const refused: Array<{ file: string; reason: string }> = [];
  if (!existsSync(dir)) return { profiles, refused };
  for (const name of readdirSync(dir).sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    let key: unknown;
    try {
      key = (JSON.parse(readFileSync(join(dir, name), 'utf8')) as { key?: unknown }).key;
    } catch {
      key = undefined;
    }
    if (typeof key !== 'string' || !PROFILE_ID_RE.test(key)) {
      refused.push({ file: name, reason: 'not a readable profile record' });
      continue;
    }
    try {
      const profile = readProfileRecord(store, key);
      if (profile === null) refused.push({ file: name, reason: 'the record is not filed under its own key' });
      else profiles.push({ profileId: profile.profileId, serviceId: profile.serviceId, origin: profile.origin });
    } catch (err) {
      refused.push({ file: name, reason: (err as Error).message });
    }
  }
  return { profiles, refused };
}

/**
 * A profile as the desktop settings show it: its identity, origin and the
 * credential-store label its key is filed under, with the platform command
 * that puts a key there. Never the key: the settings never take or show one.
 */
function profileSummary(profile: EndpointProfile): {
  profileId: string;
  serviceId: string;
  origin: string;
  credentialAccount: string;
  storeHint: string;
} {
  return {
    profileId: profile.profileId,
    serviceId: profile.serviceId,
    origin: profile.origin,
    credentialAccount: profile.credential.account,
    storeHint: storeHint(profile.credential),
  };
}

/** Everything the desktop settings show about connections on this device, in one read. */
function settings(store: ClientPersistence): Record<string, unknown> {
  const listed = listProfiles(store);
  const profiles = listed.profiles.map((p) => {
    const profile = readProfileRecord(store, p.profileId);
    return profile === null ? p : profileSummary(profile);
  });
  const associations = listAssociations(store);
  return {
    mode: readDesktopMode(store),
    profiles,
    associations: associations.associations.map((a) => ({ checkout: a.checkout, profileId: a.profileId, serviceId: a.serviceId, graphId: a.graphId, verifiedAt: a.verifiedAt })),
    refused: [...listed.refused, ...associations.refused],
  };
}

// ── one request ───────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function refused(code: string, message: string): GraphBridgeAnswer {
  return { ok: false, error: { code, message } };
}

/** Any failure, as an answer: a RemoteError keeps its outcome, receipt and identities; everything else its code. */
export function answerOf(err: unknown): GraphBridgeAnswer {
  if (err instanceof RemoteError) {
    const out: Extract<GraphBridgeAnswer, { ok: false }>['error'] = { code: err.code, message: err.message, outcome: err.outcome };
    if (Object.keys(err.details).length > 0) out.details = err.details;
    if (err.operationId !== undefined) out.operationId = err.operationId;
    if (err.receipt !== undefined) out.receipt = err.receipt;
    if (err.generation !== undefined) out.generation = err.generation;
    if (err.revision !== undefined) out.revision = err.revision;
    return { ok: false, error: out };
  }
  const e = err as { code?: unknown; message?: unknown; details?: unknown };
  const answer: GraphBridgeAnswer = {
    ok: false,
    error: { code: typeof e.code === 'string' ? e.code : 'ORK_ERROR', message: typeof e.message === 'string' ? e.message : String(err) },
  };
  if (isObject(e.details) && Object.keys(e.details).length > 0) answer.error.details = e.details;
  return answer;
}

/**
 * The base a legacy window says its draft was typed against, kept only when
 * its version describes its canonical body — otherwise none, never a wrong one.
 */
function capturedBase(value: unknown): { body: string; bodyVersion: string } | null {
  if (!isObject(value) || typeof value.body !== 'string' || typeof value.bodyVersion !== 'string') return null;
  const body = canonicalBody(value.body);
  return bodyVersion(body) === value.bodyVersion ? { body, bodyVersion: value.bodyVersion } : null;
}

/** The arguments each op takes, beside `op`. Anything else refuses before any work. */
const ALLOWED: Record<GraphBridgeOp, readonly string[]> = {
  mode: [],
  profiles: [],
  route: ['checkout', 'graph'],
  graphs: ['profileId'],
  read: ['profileId', 'graphId', 'name', 'args'],
  write: ['profileId', 'graphId', 'name', 'args'],
  status: ['profileId', 'graphId', 'operationId'],
  draft: ['profileId', 'key', 'action', 'base', 'text', 'expectedRevision', 'recoveryId'],
  drafts: ['serviceId', 'graphId'],
  settings: [],
  saveProfile: ['profileId', 'serviceId', 'origin', 'account', 'replace'],
  associate: ['profileId', 'graphId', 'checkout', 'replace'],
  setMode: ['mode'],
  handover: [],
  captureDraft: ['checkout', 'registration', 'nodeId', 'text', 'base', 'recoveries', 'status', 'captureId'],
};

function stringArg(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== 'string' || v === '') throw new OrkError(`'${name}' must be a non-empty string`, ORK_BAD_REQUEST);
  return v;
}

/**
 * The key lookup, with its failure made definite: a key that cannot be had is
 * looked up before anything is sent, so the answer is a refusal — never an
 * unknown outcome a draft would then hold as uncertain.
 */
function definiteLookup(lookup: CredentialLookup): CredentialLookup {
  return async (ref) => {
    try {
      return await lookup(ref);
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown };
      throw new RemoteError(
        typeof e.message === 'string' ? e.message : 'no key could be read; nothing was sent',
        typeof e.code === 'string' ? e.code : 'ORK_CREDENTIAL_UNAVAILABLE',
        { outcome: 'refused' },
      );
    }
  };
}

/** A session on one profile and graph, or the refusal that nothing can be sent. */
function sessionOn(store: ClientPersistence, deps: GraphBridgeDeps, profileId: string, graphId: string): RemoteSession {
  if (!PROFILE_ID_RE.test(profileId)) throw new OrkError('not a profile ID', ORK_BAD_REQUEST);
  const profile = readProfileRecord(store, profileId);
  if (profile === null) {
    throw new OrkError(`no remote profile '${profileId}' is configured on this device; nothing was sent`, ORK_REMOTE_NOT_CONFIGURED);
  }
  return openRemote(
    { kind: 'remote', via: 'graph', profile, selection: { profileId, serviceId: profile.serviceId, graphId } },
    { store, lookup: definiteLookup(deps.lookup ?? osCredentialLookup), ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }) },
  );
}

/** Answer one request. Total: every failure is an answer, never a throw. */
export async function answerGraphBridgeRequest(text: string, deps: GraphBridgeDeps = {}): Promise<GraphBridgeAnswer> {
  let request: unknown;
  try {
    request = JSON.parse(text);
  } catch {
    return refused(ORK_BAD_REQUEST, 'the bridge request is not JSON');
  }
  if (!isObject(request)) return refused(ORK_BAD_REQUEST, 'the bridge request is not an object');
  const { op, ...args } = request;
  if (typeof op !== 'string' || !(GRAPH_BRIDGE_OPS as readonly string[]).includes(op)) {
    return refused(ORK_BAD_REQUEST, `'${String(op)}' is not a remote-graph bridge operation`);
  }
  for (const key of Object.keys(args)) {
    if (!ALLOWED[op as GraphBridgeOp].includes(key)) return refused(ORK_BAD_REQUEST, `'${key}' is not an argument of ${op}`);
  }
  try {
    const store = deps.store ?? remoteStore();
    switch (op as GraphBridgeOp) {
      case 'mode':
        return { ok: true, result: { mode: readDesktopMode(store) } };
      case 'handover':
        return { ok: true, result: { captureDrafts: handoverPrepared(store) } };
      case 'captureDraft': {
        // Durable before it answers: the window reports a draft flushed only on this answer.
        const checkout = realpathSync(stringArg(args, 'checkout'));
        const saved = captureLegacyDraft(store, {
          checkout,
          registration: stringArg(args, 'registration'),
          nodeId: stringArg(args, 'nodeId'),
          text: args.text === null ? null : typeof args.text === 'string' ? args.text : (() => { throw new OrkError("'text' is a string or null", ORK_BAD_REQUEST); })(),
          base: capturedBase(args.base),
          recoveries: (Array.isArray(args.recoveries) ? args.recoveries : []) as Array<{ text: string; reason: string; code: string | null }>,
          status: stringArg(args, 'status'),
          capturedAt: new Date().toISOString(),
          captureId: stringArg(args, 'captureId'),
        });
        return { ok: true, result: { captured: true, revision: saved.revision, checkout } };
      }
      case 'profiles':
        return { ok: true, result: listProfiles(store) };
      case 'route':
        return { ok: true, result: route(store, args, deps) };
      case 'graphs': {
        const session = sessionOn(store, deps, stringArg(args, 'profileId'), '');
        const list = await session.client.listGraphs();
        return { ok: true, result: { serviceId: session.selection.serviceId, graphs: list.graphs } };
      }
      case 'read': {
        const name = stringArg(args, 'name') as OperationName;
        const spec = Object.hasOwn(OPERATIONS, name) ? OPERATIONS[name] : undefined;
        if (spec === undefined || spec.tier !== 'read' || spec.scope !== 'graph') {
          return refused(ORK_BAD_REQUEST, `'${name}' is not a graph read`);
        }
        const session = sessionOn(store, deps, stringArg(args, 'profileId'), stringArg(args, 'graphId'));
        const answer = await session.client.read(session.selection.graphId, name, isObject(args.args) ? args.args : {});
        return { ok: true, result: answer };
      }
      case 'write': {
        const name = stringArg(args, 'name') as OperationName;
        const spec = Object.hasOwn(OPERATIONS, name) ? OPERATIONS[name] : undefined;
        if (spec === undefined || spec.tier !== 'write') return refused(ORK_BAD_REQUEST, `'${name}' is not a graph write`);
        if (name === 'setBody') {
          // Text goes through the draft saver, so it is durable on this device first.
          return refused(ORK_BAD_REQUEST, 'a body save goes through the draft saver, not a bare write');
        }
        if (!isObject(args.args)) return refused(ORK_BAD_REQUEST, "'args' must be an object");
        const session = sessionOn(store, deps, stringArg(args, 'profileId'), stringArg(args, 'graphId'));
        const written = await recordedWrite(session, name, args.args);
        return { ok: true, result: { ...written, graphId: session.selection.graphId } };
      }
      case 'status': {
        const session = sessionOn(store, deps, stringArg(args, 'profileId'), stringArg(args, 'graphId'));
        const operationId = stringArg(args, 'operationId');
        const answer = await session.client.operationStatus(session.selection.graphId, operationId);
        const receipt = answer.result.receipt;
        if (receipt.state === 'committed' || receipt.state === 'rejected') settle(session, operationId, receipt.state, receipt);
        return { ok: true, result: answer };
      }
      case 'draft':
        return { ok: true, result: await draft(store, deps, args) };
      case 'settings':
        return { ok: true, result: settings(store) };
      case 'saveProfile': {
        const profile = saveProfile(store, {
          profileId: stringArg(args, 'profileId'),
          serviceId: stringArg(args, 'serviceId'),
          origin: stringArg(args, 'origin'),
          account: stringArg(args, 'account'),
          replace: args.replace === true,
        });
        return { ok: true, result: { profile: profileSummary(profile) } };
      }
      case 'associate': {
        const answer = await associateCheckout(
          store,
          { lookup: definiteLookup(deps.lookup ?? osCredentialLookup), ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }) },
          { profileId: stringArg(args, 'profileId'), graphId: stringArg(args, 'graphId'), checkout: stringArg(args, 'checkout'), replace: args.replace === true },
        );
        return { ok: true, result: answer };
      }
      case 'setMode': {
        const mode = args.mode;
        if (mode !== 'direct' && mode !== 'legacy') return refused(ORK_BAD_REQUEST, "the desktop mode is 'direct' or 'legacy'");
        writeDesktopMode(store, mode);
        return { ok: true, result: { mode: readDesktopMode(store), appliesAt: 'next-launch' } };
      }
      case 'drafts': {
        const filter: { serviceId?: string; graphId?: string } = {};
        if (args.serviceId !== undefined) filter.serviceId = stringArg(args, 'serviceId');
        if (args.graphId !== undefined) filter.graphId = stringArg(args, 'graphId');
        return { ok: true, result: openDraftStore(store).list(filter) };
      }
    }
  } catch (err) {
    return answerOf(err);
  }
}

/**
 * Which graph a checkout or an explicit `<profile>:<graphId>` selection
 * addresses on this device — the CLI's own `selectRoute`, so the window and
 * the CLI can never disagree. `local` means no association: in a direct
 * window that is a refusal, never a reason to start the daemon.
 */
function route(store: ClientPersistence, args: Record<string, unknown>, deps: GraphBridgeDeps): Record<string, unknown> {
  const graph = args.graph === undefined ? undefined : stringArg(args, 'graph');
  const checkout = args.checkout === undefined ? undefined : stringArg(args, 'checkout');
  if ((graph === undefined) === (checkout === undefined)) throw new OrkError("route takes exactly one of 'checkout' and 'graph'", ORK_BAD_REQUEST);
  const found = selectRoute({
    ...(graph === undefined ? {} : { graph }),
    ...(checkout === undefined ? {} : { repo: checkout }),
    env: {},
    cwd: deps.cwd ?? process.cwd(),
    store,
  });
  if (found.kind === 'local') return { kind: 'local' };
  return {
    kind: 'remote',
    profileId: found.selection.profileId,
    serviceId: found.selection.serviceId,
    graphId: found.selection.graphId,
    origin: found.profile.origin,
    checkout: found.checkout ?? null,
  };
}

async function draft(store: ClientPersistence, deps: GraphBridgeDeps, args: Record<string, unknown>): Promise<unknown> {
  const action = stringArg(args, 'action') as DraftAction;
  if (!(DRAFT_ACTIONS as readonly string[]).includes(action)) throw new OrkError(`'${action}' is not a draft action`, ORK_BAD_REQUEST);
  const key = readDraftKey(args.key);
  if ('error' in key) throw new OrkError(key.error, ORK_BAD_REQUEST);
  const session = sessionOn(store, deps, stringArg(args, 'profileId'), key.graphId);
  // The DraftSaver refuses a key on another service; checked here as well so the refusal is the same either way.
  if (session.selection.serviceId !== key.serviceId) {
    throw new OrkError(
      `this draft belongs to service ${key.serviceId}, not ${session.selection.serviceId}; nothing will be sent`,
      'ORK_SERVICE_MISMATCH',
    );
  }
  const saver = new DraftSaver({ store: openDraftStore(store), transport: session.client, key: key as DraftKey });
  switch (action) {
    case 'view':
      return saver.view();
    case 'recordBase': {
      const base = args.base;
      if (!isObject(base) || typeof base.generation !== 'string' || typeof base.body !== 'string') {
        throw new OrkError("'base' must carry generation and body", ORK_BAD_REQUEST);
      }
      return saver.recordBase(makeBase(base.generation, base.body, typeof base.bodyVersion === 'string' ? base.bodyVersion : undefined));
    }
    case 'edit': {
      if (typeof args.text !== 'string') throw new OrkError("'text' must be a string", ORK_BAD_REQUEST);
      const expected = args.expectedRevision;
      if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
        throw new OrkError("'expectedRevision' must be the persistence revision this writer last read", ORK_BAD_REQUEST);
      }
      return saver.edit(args.text, expected);
    }
    case 'submit':
      return saver.submit();
    case 'reconcile':
      return saver.reconcile();
    case 'rebase': {
      if (args.text !== undefined && typeof args.text !== 'string') throw new OrkError("'text' must be a string", ORK_BAD_REQUEST);
      return saver.rebase(args.text as string | undefined);
    }
    case 'discardRecovery':
      return saver.discardRecovery(stringArg(args, 'recoveryId'));
  }
}

// ── the stream ────────────────────────────────────────────────────────

/** What the stream process prints, one JSON object per line. */
export type StreamLine =
  | { kind: 'open'; epoch: string }
  | { kind: 'frame'; frame: unknown }
  | { kind: 'end'; code: number; reason: string; error?: { code: string; message: string } };

/** The part of a WebSocket the stream drives, so a test can stand in for Bun's. */
export interface StreamSocket {
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code: number; reason: string }) => void): void;
  addEventListener(type: 'error', listener: () => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type StreamSocketFactory = (url: string, init: { protocols: string[]; headers: Record<string, string> }) => StreamSocket;

const bunSocket: StreamSocketFactory = (url, init) =>
  // Bun's client takes headers: a native client sets the Origin it was configured with.
  new WebSocket(url, { protocols: init.protocols, headers: init.headers } as never) as unknown as StreamSocket;

const TICKET_TIMEOUT_MS = 30_000;

/**
 * Mint one single-use stream ticket with the profile's key and its own
 * configured Origin. The ticket is returned to the caller in this process
 * only; it is never printed, logged or put in a URL.
 */
export async function mintStreamTicket(
  profile: EndpointProfile,
  lookup: CredentialLookup,
  fetcher: RemoteFetch = (url, init) => (globalThis.fetch as unknown as RemoteFetch)(url, init),
): Promise<{ ticket: string; epoch: string }> {
  const key = await lookup(profile.credential);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TICKET_TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const response = await fetcher(`${profile.origin}${STREAM_TICKETS_ROUTE}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
        'content-type': 'application/json',
        origin: profile.origin,
      },
      body: '{}',
      redirect: 'manual',
      signal: controller.signal,
    });
    status = response.status;
    text = await response.text();
  } catch {
    throw new OrkError(`the service could not be reached for a stream ticket (${controller.signal.aborted ? 'timeout' : 'network'})`, 'ORK_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
  }
  if (status >= 300 && status < 400) throw new OrkError('the stream ticket request was redirected; it is not followed', 'ORK_UNAVAILABLE');
  let env;
  try {
    env = parseEnvelope(JSON.parse(text));
  } catch {
    throw new OrkError('the service answered the stream ticket request with something that is not an envelope', 'ORK_UNAVAILABLE');
  }
  if (env.serviceId !== profile.serviceId) {
    throw new OrkError(`${profile.origin} answered as service ${env.serviceId}, not the expected ${profile.serviceId}`, 'ORK_SERVICE_MISMATCH');
  }
  if (!env.ok) throw Object.assign(new OrkError(env.error.message, env.error.code), { details: env.error.details ?? {} });
  const result = env.result as { ticket?: unknown; epoch?: unknown } | null;
  if (typeof result?.ticket !== 'string' || !STREAM_TICKET_RE.test(result.ticket) || typeof result.epoch !== 'string') {
    throw new OrkError('the service answered a malformed stream ticket', 'ORK_UNAVAILABLE');
  }
  return { ticket: result.ticket, epoch: result.epoch };
}

/** The WebSocket URL for a profile: its own origin, `wss`, the stream route, no query. */
export function streamUrl(profile: EndpointProfile): string {
  return `wss://${new URL(profile.origin).host}${STREAM_ROUTE}`;
}

export interface GraphStream {
  /** Send one client frame (validated first; an invalid one is dropped and reported). */
  send(frame: unknown): void;
  close(): void;
  /** Settles once the socket is gone and `end` was emitted. */
  ended: Promise<void>;
}

/**
 * One stream connection on a profile: ticket, WebSocket, frames relayed to
 * `emit` in order. Every way it ends emits exactly one `end`.
 */
export async function openGraphStream(options: {
  profile: EndpointProfile;
  lookup: CredentialLookup;
  emit: (line: StreamLine) => void;
  fetch?: RemoteFetch;
  socket?: StreamSocketFactory;
}): Promise<GraphStream> {
  const { profile, emit } = options;
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => (finish = resolve));
  let done = false;
  const end = (line: Extract<StreamLine, { kind: 'end' }>) => {
    if (done) return;
    done = true;
    emit(line);
    finish();
  };
  let minted: { ticket: string; epoch: string };
  try {
    minted = await mintStreamTicket(profile, options.lookup, options.fetch);
  } catch (err) {
    const e = err as { code?: string; message?: string };
    end({ kind: 'end', code: 1006, reason: 'no stream ticket', error: { code: e.code ?? 'ORK_ERROR', message: e.message ?? String(err) } });
    return { send: () => {}, close: () => {}, ended };
  }
  const ws = (options.socket ?? bunSocket)(streamUrl(profile), {
    protocols: streamProtocols(minted.ticket),
    headers: { origin: profile.origin },
  });
  ws.addEventListener('open', () => {
    if (!done) emit({ kind: 'open', epoch: minted.epoch });
  });
  ws.addEventListener('message', (event) => {
    if (done) return;
    let frame: unknown;
    try {
      frame = JSON.parse(String(event.data));
    } catch {
      ws.close(1002, 'unreadable frame');
      end({ kind: 'end', code: 1002, reason: 'the service sent a frame that is not JSON' });
      return;
    }
    emit({ kind: 'frame', frame });
  });
  ws.addEventListener('close', (event) => end({ kind: 'end', code: event.code, reason: event.reason }));
  ws.addEventListener('error', () => {
    // A close follows an error; it is what reports.
  });
  return {
    send(frame) {
      if (done) return;
      try {
        ws.send(JSON.stringify(parseClientFrame(frame)));
      } catch {
        /* an invalid frame from the page is never sent */
      }
    },
    close() {
      if (done) return;
      ws.close(1000, 'closed by the window');
    },
    ended,
  };
}

// ── commands ──────────────────────────────────────────────────────────

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export function registerGraphBridge(program: Command, deps: () => GraphBridgeDeps = () => ({})): void {
  const graph = program
    .command('remote-graph')
    .description("the desktop's native bridge to migrated graphs — keys stay in this process");

  graph
    .command('bridge')
    .description(`answer one desktop request from stdin as one JSON line (ops: ${GRAPH_BRIDGE_OPS.join(', ')})`)
    .action(async () => {
      const answer = await answerGraphBridgeRequest(await readStdin(), deps());
      process.stdout.write(`${JSON.stringify(answer)}\n`);
      if (!answer.ok) process.exitCode = 1;
    });

  graph
    .command('stream')
    .description('hold one authenticated stream connection, relaying frames as JSON lines; client frames on stdin')
    .requiredOption('--profile <profileId>', 'the profile whose service to stream from')
    .action(async (opts: { profile: string }) => {
      const write = (line: StreamLine) => process.stdout.write(`${JSON.stringify(line)}\n`);
      const d = deps();
      let profile: EndpointProfile | null;
      try {
        if (!PROFILE_ID_RE.test(opts.profile)) throw new OrkError('not a profile ID', ORK_BAD_REQUEST);
        profile = readProfileRecord(d.store ?? remoteStore(), opts.profile);
        if (profile === null) throw new OrkError(`no remote profile '${opts.profile}' is configured on this device`, ORK_REMOTE_NOT_CONFIGURED);
      } catch (err) {
        const e = err as { code?: string; message?: string };
        write({ kind: 'end', code: 1006, reason: 'no profile', error: { code: e.code ?? 'ORK_ERROR', message: e.message ?? String(err) } });
        process.exitCode = 1;
        return;
      }
      const stream = await openGraphStream({ profile, lookup: d.lookup ?? osCredentialLookup, emit: write, ...(d.fetch === undefined ? {} : { fetch: d.fetch }) });
      // The window's frames, one per line. Its end — the window closing — ends the connection.
      const input = createInterface({ input: process.stdin });
      input.on('line', (text) => {
        if (text.trim() === '') return;
        let frame: unknown;
        try {
          frame = JSON.parse(text);
        } catch {
          return;
        }
        if (isObject(frame) && frame.type === 'close') stream.close();
        else stream.send(frame);
      });
      input.on('close', () => stream.close());
      await stream.ended;
      input.close();
      process.exit(0);
    });
}

/** `ork remote desktop [direct|legacy]`: show or set how this device's desktop window reaches graphs. */
export function registerDesktopMode(remote: Command, store: () => ClientPersistence = () => remoteStore()): void {
  remote
    .command('desktop [mode]')
    .description("show or set the desktop window's mode: direct (remote profiles, no daemon) or legacy (local daemon)")
    .option('--json', 'machine-readable output')
    .action((mode: string | undefined, opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        if (mode !== undefined) {
          if (mode !== 'direct' && mode !== 'legacy') throw new OrkError("the desktop mode is 'direct' or 'legacy'", 'ORK_VALIDATION');
          writeDesktopMode(store(), mode);
        }
        const current = readDesktopMode(store());
        if (json) printJson({ mode: current, ...(mode === undefined ? {} : { saved: true }) });
        else {
          process.stdout.write(`desktop mode: ${current}\n`);
          if (mode !== undefined) process.stdout.write('the window reads this when it starts; relaunch it to apply\n');
        }
      } catch (err) {
        fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
      }
    });
}

