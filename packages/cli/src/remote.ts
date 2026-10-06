import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { EXIT_UNKNOWN, OrkError, statusNames, type OrkConfig } from '@ork/core';
import {
  deviceStateRoot,
  openClientPersistence,
  type ClientPersistence,
  type RecordRead,
  type RecordReader,
} from '@ork/core/client-persistence';
import {
  GRAPH_ID_RE,
  OPERATION_ID_RE,
  RemoteClient,
  RemoteError,
  ORK_UNKNOWN_OUTCOME_REMOTE,
  makeProfile,
  parseGraphSelector,
  readAssociation,
  readProfile,
  requestDigest,
  validateArgs,
  REMOTE_PROFILE_VERSION,
  type EndpointProfile,
  type GraphAssociation,
  type GraphSelection,
  type OperationName,
  type Receipt,
  type RemoteFetch,
  type RemoteNode,
} from '@ork/core/remote';
import { osCredentialLookup, storeHint, type CredentialLookup } from './credentials.js';
import { orkHome } from './home.js';
import { fail, printJson } from './ui.js';

/**
 * Remote graphs from the CLI (specification `01M44SZ5ZZ` §8, ticket
 * `01M44WRE3T`): endpoint profiles, graph associations, routing before any
 * local election, and the narrow remote read/create/body path over the shared
 * RemoteClient.
 *
 * ## Routing comes first
 *
 * `selectRoute` runs before anything local: explicit `--graph`, else the
 * checkout named by `--repo`, `ORK_REPO` or the working directory, matched
 * against the device's *explicit* associations. A match routes to that
 * service and graph and nowhere else — a missing key, a different service, an
 * unsupported contract or a dead network is the answer, and the local
 * daemon and direct-store path is never tried for it. No match is the unmigrated
 * local mode, unchanged. Nothing here infers an association from a Git remote
 * or a matching node ID; an unreadable association record fails closed.
 *
 * ## Writes keep their operation ID
 *
 * Every remote write is validated, then durably recorded on this device under
 * its operation ID *before* it is sent. An answer that leaves the outcome
 * unknown exits 3 naming that ID; `ork remote op status` asks the service for
 * its receipt and `ork remote op retry` resends the identical recorded
 * request under the same ID. Nothing ever resubmits under a new ID.
 */

export const ORK_REMOTE_NOT_CONFIGURED = 'ORK_REMOTE_NOT_CONFIGURED';
export const ORK_REMOTE_AMBIGUOUS = 'ORK_REMOTE_AMBIGUOUS';
export const ORK_REMOTE_UNSUPPORTED_COMMAND = 'ORK_CAPABILITY_UNSUPPORTED';

const PROFILE_KIND = 'remote-profile';
const ASSOCIATION_KIND = 'remote-association';
const OPERATION_KIND = 'remote-operation';
const GRAPH_KIND = 'remote-graph';

/** The ClientPersistence record kinds this module owns. */
export const REMOTE_RECORD_KINDS = {
  profile: PROFILE_KIND,
  association: ASSOCIATION_KIND,
  operation: OPERATION_KIND,
  graph: GRAPH_KIND,
} as const;

// ── device records ────────────────────────────────────────────────────

export function remoteStore(home: string = orkHome()): ClientPersistence {
  return openClientPersistence(deviceStateRoot(home));
}

const profileReader: RecordReader<EndpointProfile> = readProfile;
const associationReader: RecordReader<GraphAssociation> = readAssociation;

/** A write recorded before it is sent. `args` is dropped once its outcome is definite. */
export interface PendingOperation {
  v: typeof REMOTE_PROFILE_VERSION;
  operationId: string;
  profileId: string;
  serviceId: string;
  graphId: string;
  operation: OperationName;
  digest: string;
  state: 'sending' | 'unknown' | 'committed' | 'rejected';
  args: Record<string, unknown> | null;
  receipt: Receipt | null;
  recordedAt: string;
  updatedAt: string;
}

const operationReader: RecordReader<PendingOperation> = (value) => {
  const v = value as PendingOperation;
  if (typeof value !== 'object' || value === null) return { ok: false, reason: 'not an object' };
  if (v.v !== REMOTE_PROFILE_VERSION || !OPERATION_ID_RE.test(v.operationId) || !GRAPH_ID_RE.test(v.graphId)) {
    return { ok: false, reason: 'not a pending operation' };
  }
  if (!['sending', 'unknown', 'committed', 'rejected'].includes(v.state)) return { ok: false, reason: 'bad state' };
  if (v.args !== null && (typeof v.args !== 'object' || v.args.operationId !== v.operationId)) return { ok: false, reason: 'bad args' };
  return { ok: true, value: v };
};

/** The last authority generation this device observed for a graph. */
interface ObservedGraph {
  v: typeof REMOTE_PROFILE_VERSION;
  serviceId: string;
  graphId: string;
  generation: string;
  observedAt: string;
}

const observedReader: RecordReader<ObservedGraph> = (value) => {
  const v = value as ObservedGraph;
  if (typeof value !== 'object' || value === null || v.v !== REMOTE_PROFILE_VERSION || typeof v.generation !== 'string') {
    return { ok: false, reason: 'not an observed graph' };
  }
  return { ok: true, value: v };
};

function unreadable(kind: string, read: RecordRead<unknown>): never {
  const reason = read.state === 'refused' ? read.reason : 'unreadable';
  throw new OrkError(`the device's ${kind} record could not be read (${reason}); nothing was sent`, read.state === 'refused' ? read.code : 'ORK_DEVICE_STATE_INVALID');
}

export function readProfileRecord(store: ClientPersistence, profileId: string): EndpointProfile | null {
  const read = store.readRecord(PROFILE_KIND, profileId, profileReader);
  if (read.state === 'absent') return null;
  if (read.state === 'refused') unreadable('profile', read);
  return read.value;
}

function casOrRefuse<T>(store: ClientPersistence, kind: string, key: string, expected: number, value: T, read: RecordReader<T>): void {
  const wrote = store.casRecord(kind, key, expected, value, read);
  if (!wrote.ok) throw new OrkError(`the ${kind} record changed while it was being saved; nothing was saved — try again`, wrote.code);
}

// ── routing ───────────────────────────────────────────────────────────

export type Route =
  | { kind: 'local' }
  | { kind: 'remote'; selection: GraphSelection; profile: EndpointProfile; via: 'graph' | 'association'; checkout?: string };

/** A path's real form when it exists; otherwise its absolute form. */
function realOrAbsolute(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Which graph this invocation is about, decided before anything local runs.
 *
 * `--graph <profile>:<graphId>` selects a graph explicitly and needs no
 * checkout. Otherwise the checkout (`--repo`, then `ORK_REPO`, then the
 * working directory) is matched against the associations recorded on this
 * device — the checkout itself or the nearest enclosing directory that has
 * one. Two associations on the way up are ambiguous and refuse.
 */
export function selectRoute(input: {
  graph?: string;
  repo?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  store: ClientPersistence;
}): Route {
  const env = input.env ?? process.env;
  const cwd = input.cwd ?? process.cwd();
  if (input.graph !== undefined) {
    if (input.repo !== undefined) {
      throw new OrkError('--graph and --repo both select a graph; give one', ORK_REMOTE_AMBIGUOUS);
    }
    const { profileId, graphId } = parseGraphSelector(input.graph);
    const profile = readProfileRecord(input.store, profileId);
    if (profile === null) {
      throw new OrkError(`no remote profile '${profileId}' is configured on this device; nothing was sent`, ORK_REMOTE_NOT_CONFIGURED);
    }
    return { kind: 'remote', via: 'graph', profile, selection: { profileId, serviceId: profile.serviceId, graphId } };
  }
  const chosen = input.repo ?? (env.ORK_REPO !== undefined && env.ORK_REPO !== '' ? env.ORK_REPO : cwd);
  const checkout = realOrAbsolute(isAbsolute(chosen) ? chosen : resolve(cwd, chosen));
  const found: GraphAssociation[] = [];
  for (let dir = checkout; ; dir = dirname(dir)) {
    const read = input.store.readRecord(ASSOCIATION_KIND, dir, associationReader);
    if (read.state === 'refused') unreadable(`association (${dir})`, read);
    if (read.state === 'ok') found.push(read.value);
    if (dirname(dir) === dir) break;
  }
  if (found.length === 0) return { kind: 'local' };
  if (found.length > 1) {
    throw new OrkError(
      `${checkout} is inside more than one associated checkout (${found.map((a) => a.checkout).join(', ')}); ` +
        'nothing was sent and no local service was started — name the graph with --graph <profile>:<graphId>',
      ORK_REMOTE_AMBIGUOUS,
    );
  }
  const association = found[0]!;
  const profile = readProfileRecord(input.store, association.profileId);
  if (profile === null) {
    throw new OrkError(
      `${association.checkout} is associated with profile '${association.profileId}', which is not configured on this device; ` +
        'nothing was sent and no local service was started',
      ORK_REMOTE_NOT_CONFIGURED,
    );
  }
  if (profile.serviceId !== association.serviceId) {
    throw new OrkError(
      `profile '${profile.profileId}' now expects service ${profile.serviceId}, but ${association.checkout} was associated with ` +
        `service ${association.serviceId}; an association is never rebound silently — associate it again if that is intended`,
      'ORK_SERVICE_MISMATCH',
    );
  }
  return {
    kind: 'remote',
    via: 'association',
    profile,
    checkout: association.checkout,
    selection: { profileId: association.profileId, serviceId: association.serviceId, graphId: association.graphId },
  };
}

/** The refusal every not-yet-remote command gives a migrated graph. */
export function remoteUnsupported(route: Extract<Route, { kind: 'remote' }>, what = 'this command'): OrkError {
  return new OrkError(
    `${what} is not available for a migrated graph yet (service ${route.selection.serviceId}, graph ${route.selection.graphId}); ` +
      'nothing was sent and no local service was started',
    ORK_REMOTE_UNSUPPORTED_COMMAND,
  );
}

// ── the remote session ────────────────────────────────────────────────

export interface RemoteDeps {
  lookup?: CredentialLookup;
  fetch?: RemoteFetch;
  store?: ClientPersistence;
}

export interface RemoteSession {
  client: RemoteClient;
  selection: GraphSelection;
  profile: EndpointProfile;
  store: ClientPersistence;
}

export function openRemote(route: Extract<Route, { kind: 'remote' }>, deps: RemoteDeps = {}): RemoteSession {
  const lookup = deps.lookup ?? osCredentialLookup;
  const store = deps.store ?? remoteStore();
  const { profile } = route;
  const client = new RemoteClient({
    origin: profile.origin,
    serviceId: profile.serviceId,
    credential: () => lookup(profile.credential),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  return { client, selection: route.selection, profile, store };
}

export function observe(session: RemoteSession, generation: string | undefined): void {
  if (generation === undefined) return;
  const key = `${session.selection.serviceId}/${session.selection.graphId}`;
  try {
    const current = session.store.readRecord(GRAPH_KIND, key, observedReader);
    if (current.state === 'refused') return;
    if (current.state === 'ok' && current.value.generation === generation) return;
    session.store.casRecord(
      GRAPH_KIND,
      key,
      current.revision,
      { v: REMOTE_PROFILE_VERSION, serviceId: session.selection.serviceId, graphId: session.selection.graphId, generation, observedAt: new Date().toISOString() },
      observedReader,
    );
  } catch {
    // An observation is a convenience: a later write names a generation and the service checks it.
  }
}

function observedGeneration(session: RemoteSession): string | null {
  const read = session.store.readRecord(GRAPH_KIND, `${session.selection.serviceId}/${session.selection.graphId}`, observedReader);
  return read.state === 'ok' ? read.value.generation : null;
}

// ── output ────────────────────────────────────────────────────────────

/**
 * A remote node in the CLI's node JSON shape: the same keys, with what a
 * remote answer cannot supply (`file`, and the graph-derived category,
 * blocked, superseded and lastActivity) present as `null` rather than
 * guessed, plus the identities and versions the answer is labelled with.
 */
export function remoteNodeJson(
  node: RemoteNode,
  label: { serviceId: string; graphId: string; generation?: string; revision?: string },
  withBody = false,
): Record<string, unknown> {
  const fm = node.fm as Record<string, unknown>;
  const out: Record<string, unknown> = {
    id: fm.id,
    type: fm.type,
    title: fm.title,
    status: fm.status,
    category: null,
    archived: fm.archived === true,
    parent: fm.parent ?? null,
    edges: fm.edges ?? [],
    bindings: fm.bindings ?? {},
    meta: fm.meta ?? {},
    file: null,
    blocked: null,
    superseded: null,
    lastActivity: null,
  };
  if (withBody) {
    out.body = node.body;
    out.bodyVersion = node.bodyVersion;
  }
  out.serviceId = label.serviceId;
  out.graphId = label.graphId;
  if (label.generation !== undefined) out.generation = label.generation;
  if (label.revision !== undefined) out.revision = label.revision;
  out.versions = node.versions;
  return out;
}

export function remoteNodeLine(node: RemoteNode): string {
  const fm = node.fm as Record<string, unknown>;
  const archived = fm.archived === true ? '  [📦 archived]' : '';
  return `${String(fm.id).slice(0, 10).toLowerCase()}  ${String(fm.status).padEnd(8)} ${String(fm.type).padEnd(9)} ${String(fm.title)}${archived}`;
}

/** Report a remote failure: unknown outcomes exit 3 with their operation ID; everything else exits 1. */
export function failRemote(err: unknown, json: boolean): never {
  if (err instanceof RemoteError) {
    if (json) printJson({ error: err.toJSON() });
    else {
      process.stderr.write(`ork: ${err.message}\n`);
      if (err.operationId !== undefined && err.outcome !== 'refused') {
        process.stderr.write(`ork: operation ${err.operationId} is ${err.outcome}`);
        process.stderr.write(err.outcome === 'unknown' ? ` — check it with: ork remote op status ${err.operationId}\n` : '\n');
      }
    }
    process.exit(err.outcome === 'unknown' ? EXIT_UNKNOWN : 1);
  }
  fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
}

// ── writes, recorded before they are sent ─────────────────────────────

/**
 * Validate, record durably under the operation ID, send, then settle the
 * record from the answer. A record that cannot be made durable means
 * nothing is sent.
 */
export async function recordedWrite(
  session: RemoteSession,
  operation: OperationName,
  args: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; receipt: Receipt; generation?: string; revision?: string }> {
  const { graphId, serviceId, profileId } = session.selection;
  let checked: Record<string, unknown>;
  try {
    checked = validateArgs(operation, args);
  } catch (err) {
    const e = err as RemoteError;
    throw new RemoteError(e.message, e.code, { outcome: 'refused', details: e.details });
  }
  const operationId = checked.operationId as string;
  const now = new Date().toISOString();
  const record: PendingOperation = {
    v: REMOTE_PROFILE_VERSION,
    operationId,
    profileId,
    serviceId,
    graphId,
    operation,
    digest: requestDigest(graphId, operation, args),
    state: 'sending',
    args: checked,
    receipt: null,
    recordedAt: now,
    updatedAt: now,
  };
  const existing = session.store.readRecord(OPERATION_KIND, operationId, operationReader);
  if (existing.state === 'refused') unreadable('operation', existing);
  if (existing.state === 'ok') {
    if (existing.value.digest !== record.digest || existing.value.graphId !== graphId || existing.value.serviceId !== serviceId) {
      throw new RemoteError(
        `operation ID ${operationId} already names a different request on this device; choose a new ID for a new request`,
        'ORK_OPERATION_ID_REUSED',
        { outcome: 'refused', operationId },
      );
    }
  } else {
    casOrRefuse(session.store, OPERATION_KIND, operationId, 0, record, operationReader);
  }
  return sendRecorded(session, operation, checked, 'first');
}

/**
 * Send a recorded write and settle its record from the answer. `first` is the
 * one send `recordedWrite` makes; `retry` resends a record whose earlier send
 * was uncertain. A stale-generation refusal that carries no receipt was given
 * before anything was reserved: for the first send that is a definite "not
 * applied", but for a retry it says nothing about the original send — which a
 * former authority may have committed before a restore — so the record stays
 * unknown under its ID.
 */
async function sendRecorded(
  session: RemoteSession,
  operation: OperationName,
  checked: Record<string, unknown>,
  send: 'first' | 'retry',
): Promise<{ result: Record<string, unknown>; receipt: Receipt; generation?: string; revision?: string }> {
  const operationId = checked.operationId as string;
  try {
    const answer = await session.client.write<Record<string, unknown>>(session.selection.graphId, operation, checked);
    observe(session, answer.generation);
    settle(session, operationId, 'committed', answer.receipt);
    return answer;
  } catch (err) {
    if (err instanceof RemoteError) {
      if (err.generation !== undefined) observe(session, err.generation);
      const current = (err.details as { currentGeneration?: unknown }).currentGeneration;
      if (typeof current === 'string') observe(session, current);
      const staleBeforeReservation = err.code === 'ORK_STALE_GENERATION' && err.receipt === undefined;
      if (staleBeforeReservation) settle(session, operationId, send === 'first' ? 'rejected' : 'unknown', null);
      else if (err.outcome === 'rejected' || err.outcome === 'refused') settle(session, operationId, 'rejected', err.receipt ?? null);
      else settle(session, operationId, 'unknown', err.receipt ?? null);
    }
    throw err;
  }
}

export function settle(session: RemoteSession, operationId: string, state: PendingOperation['state'], receipt: Receipt | null): void {
  try {
    const read = session.store.readRecord(OPERATION_KIND, operationId, operationReader);
    if (read.state !== 'ok') return;
    const definite = state === 'committed' || state === 'rejected';
    session.store.casRecord(
      OPERATION_KIND,
      operationId,
      read.revision,
      { ...read.value, state, receipt, args: definite ? null : read.value.args, updatedAt: new Date().toISOString() },
      operationReader,
    );
  } catch {
    // The record stays as it was — still naming the ID, still recoverable by receipt.
  }
}

export function newOperationId(given: string | undefined): string {
  if (given === undefined) return randomUUID();
  if (!OPERATION_ID_RE.test(given)) {
    throw new RemoteError('--operation-id must be 16–128 letters, digits, - or _', 'ORK_VALIDATION', { outcome: 'refused' });
  }
  return given;
}

// ── the narrow command path: info, show, body, create ─────────────────

/**
 * `ork info` for a migrated graph: the service's `info` read — configuration
 * and graph-relative artifact descriptors, labelled with the authority
 * generation and the revision it describes. It is the graph-level read that
 * names a generation even when the graph has no node yet, so it is also what
 * lets a device observe the generation a first root create must name.
 */
export async function remoteInfo(session: RemoteSession, opts: { json: boolean }): Promise<void> {
  const answer = await session.client.read<Record<string, unknown>>(session.selection.graphId, 'info', {});
  observe(session, answer.generation);
  const { serviceId, graphId } = session.selection;
  if (opts.json) {
    printJson({ serviceId, graphId, generation: answer.generation, revision: answer.revision, ...answer.result });
    return;
  }
  // The local `ork info` layout, with the graph's identity where a checkout's paths would be.
  const config = answer.result.config as OrkConfig;
  const out = process.stdout;
  out.write(`graph:   ${serviceId}/${graphId}${answer.revision ? ` @ ${answer.revision.slice(0, 12)}` : ''}\n`);
  out.write(`edges:   ${config.edgeTypes.join(', ')}\n`);
  const types = Object.keys(config.types);
  const width = Math.max(...types.map((name) => name.length));
  out.write('types:\n');
  for (const name of types) out.write(`  ${name.padEnd(width)}  ${statusNames(name, config).join(' | ')}\n`);
}

export async function remoteShow(session: RemoteSession, ref: string, opts: { body?: boolean; json: boolean }): Promise<void> {
  const answer = await session.client.resolve(session.selection.graphId, ref);
  observe(session, answer.generation);
  const node = answer.result.node;
  const label = { serviceId: session.selection.serviceId, graphId: session.selection.graphId, generation: answer.generation, revision: answer.revision };
  if (opts.json) {
    printJson(remoteNodeJson(node, label, true));
    return;
  }
  const fm = node.fm as Record<string, unknown>;
  const out = process.stdout;
  out.write(`${remoteNodeLine(node)}\n`);
  out.write(`  id:     ${String(fm.id)}\n`);
  out.write(`  graph:  ${session.selection.serviceId}/${session.selection.graphId}${answer.revision ? ` @ ${answer.revision.slice(0, 12)}` : ''}\n`);
  if (fm.parent) out.write(`  parent: ${String(fm.parent)}\n`);
  for (const edge of (fm.edges as Array<{ type: string; to: string }> | undefined) ?? []) out.write(`  edge:   -${edge.type}→ ${edge.to}\n`);
  for (const [key, value] of Object.entries((fm.bindings as Record<string, unknown> | undefined) ?? {})) out.write(`  bind:   ${key} = ${String(value)}\n`);
  for (const [key, value] of Object.entries((fm.meta as Record<string, unknown> | undefined) ?? {})) out.write(`  meta:   ${key} = ${JSON.stringify(value)}\n`);
  if (opts.body && node.body) out.write(`\n${node.body}\n`);
}

export async function remoteBody(
  session: RemoteSession,
  ref: string,
  body: string | undefined,
  opts: {
    expectBodyVersion?: string;
    operationId?: string;
    json: boolean;
    /** Told the node and generation after a body read, and after a committed replacement — never before it. */
    onObserved?: (node: RemoteNode, generation: string | undefined) => void;
  },
): Promise<void> {
  const label = { serviceId: session.selection.serviceId, graphId: session.selection.graphId };
  const answer = await session.client.resolve(session.selection.graphId, ref);
  observe(session, answer.generation);
  const node = answer.result.node;
  if (body === undefined) {
    if (opts.expectBodyVersion !== undefined) {
      fail('--expect-body-version is for a replacement; a read needs no precondition', opts.json, 'ORK_VALIDATION');
    }
    opts.onObserved?.(node, answer.generation);
    if (opts.json) {
      printJson({ id: node.fm.id, body: node.body, bodyVersion: node.bodyVersion, ...label, generation: answer.generation, revision: answer.revision });
    } else process.stdout.write(node.body + (node.body.endsWith('\n') ? '' : '\n'));
    return;
  }
  if (answer.generation === undefined) {
    throw new RemoteError('the service did not name its authority generation; nothing was sent', 'ORK_UNAVAILABLE', { outcome: 'refused' });
  }
  const operationId = newOperationId(opts.operationId);
  try {
    const written = await recordedWrite(session, 'setBody', {
      operationId,
      expectGeneration: answer.generation,
      nodeId: node.fm.id,
      body,
      ...(opts.expectBodyVersion === undefined ? {} : { expectBodyVersion: opts.expectBodyVersion }),
    });
    const updated = await nodeAfter(session, written.result, node.fm.id);
    opts.onObserved?.(updated, written.generation);
    const at = { ...label, generation: written.generation, revision: written.revision };
    if (opts.json) printJson({ ...remoteNodeJson(updated, at, true), operationId, receipt: written.receipt });
    else process.stdout.write(`${remoteNodeLine(updated)}\n`);
  } catch (err) {
    // The refusal carries the body it protected, exactly as the local path reports it.
    if (err instanceof RemoteError && err.code === 'ORK_BODY_CONFLICT' && opts.json) {
      const d = err.details as { body?: string; bodyVersion?: string; expectBodyVersion?: string };
      printJson({
        error: err.toJSON(),
        id: node.fm.id,
        body: d.body ?? null,
        bodyVersion: d.bodyVersion ?? null,
        expected: d.expectBodyVersion ?? opts.expectBodyVersion ?? null,
      });
      process.exit(1);
    }
    throw err;
  }
}

/** The node a write produced: from its answer, or — for a replayed answer that carries only identities — read back. */
export async function nodeAfter(session: RemoteSession, result: Record<string, unknown>, nodeId: string): Promise<RemoteNode> {
  if (result.node !== undefined) return result.node as RemoteNode;
  return (await session.client.resolve(session.selection.graphId, nodeId)).result.node;
}

export interface RemoteCreateInput {
  type: string;
  title: string;
  body?: string;
  status?: string;
  parentRef?: string;
  edges: Array<{ type: string; ref: string }>;
  bindings?: Record<string, number | string>;
  meta?: Record<string, unknown>;
}

export async function remoteCreate(session: RemoteSession, input: RemoteCreateInput, opts: { operationId?: string; json: boolean }): Promise<void> {
  const { graphId, serviceId } = session.selection;
  let generation: string | undefined;
  const resolveId = async (ref: string): Promise<string> => {
    const answer = await session.client.resolve(graphId, ref);
    observe(session, answer.generation);
    generation = answer.generation ?? generation;
    return answer.result.node.fm.id;
  };
  const parent = input.parentRef === undefined ? undefined : await resolveId(input.parentRef);
  const edges: Array<{ type: string; to: string }> = [];
  for (const edge of input.edges) edges.push({ type: edge.type, to: await resolveId(edge.ref) });
  generation ??= observedGeneration(session) ?? undefined;
  if (generation === undefined) {
    throw new RemoteError(
      `no authority generation has been observed for graph ${graphId} on this device, so a create cannot name one; ` +
        'read the graph first (ork info, or ork show <ref>) or create under a --parent. nothing was sent',
      'ORK_PRECONDITION_REQUIRED',
      { outcome: 'refused', graphId },
    );
  }
  const operationId = newOperationId(opts.operationId);
  const written = await recordedWrite(session, 'create', {
    operationId,
    expectGeneration: generation,
    type: input.type,
    title: input.title,
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(parent === undefined ? {} : { parent }),
    ...(edges.length > 0 ? { edges } : {}),
    ...(input.bindings === undefined ? {} : { bindings: input.bindings }),
    ...(input.meta === undefined ? {} : { meta: input.meta }),
  });
  const node = await nodeAfter(session, written.result, written.result.nodeId as string);
  if (opts.json) printJson({ ...remoteNodeJson(node, { serviceId, graphId, generation: written.generation, revision: written.revision }), operationId, receipt: written.receipt });
  else process.stdout.write(`${String(node.fm.id)}  ${serviceId}/${graphId}\n`);
}

// ── `ork remote` ──────────────────────────────────────────────────────

// ── configuration shared by the CLI and the desktop settings ──────────

/**
 * Record an endpoint profile: the service ID it must answer as, its HTTPS
 * origin and the OS credential-store label its key is filed under — never
 * the key. An existing profile is replaced only when asked explicitly.
 */
export function saveProfile(
  store: ClientPersistence,
  input: { profileId: string; serviceId: string; origin: string; account: string; replace: boolean },
): EndpointProfile {
  const next = makeProfile({ profileId: input.profileId, serviceId: input.serviceId, origin: input.origin, account: input.account });
  const current = store.readRecord(PROFILE_KIND, input.profileId, profileReader);
  if (current.state === 'refused') unreadable('profile', current);
  if (current.state === 'ok' && !input.replace) {
    throw new OrkError(`profile '${input.profileId}' already exists; pass --replace to reconfigure it explicitly`, 'ORK_CONFLICT');
  }
  casOrRefuse(store, PROFILE_KIND, input.profileId, current.revision, next, profileReader);
  return next;
}

/**
 * Associate a checkout with a graph on a profile, once the service confirms
 * that graph is registered and available. An existing association is
 * replaced only when asked explicitly; nothing is inferred from a remote URL.
 */
export async function associateCheckout(
  store: ClientPersistence,
  deps: RemoteDeps,
  input: { profileId: string; graphId: string; checkout: string; replace: boolean; pendingActivation?: boolean },
): Promise<{ association: GraphAssociation; graph: { graphId: string; displayName: string; availability: string; reason?: string } }> {
  if (!GRAPH_ID_RE.test(input.graphId)) throw new OrkError('--graph-id expects a full graph ULID', 'ORK_VALIDATION');
  const p = readProfileRecord(store, input.profileId);
  if (p === null) throw new OrkError(`no remote profile '${input.profileId}' is configured on this device`, ORK_REMOTE_NOT_CONFIGURED);
  const path = realOrAbsolute(input.checkout);
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new OrkError(`${path} is not a directory`, 'ORK_VALIDATION');
  const session = openRemote({ kind: 'remote', via: 'graph', profile: p, selection: { profileId: p.profileId, serviceId: p.serviceId, graphId: input.graphId } }, { ...deps, store });
  const list = await session.client.listGraphs();
  const graph = list.graphs.find((g) => g.graphId === input.graphId);
  if (graph === undefined) {
    throw new OrkError(`service ${p.serviceId} has no registered graph ${input.graphId}; nothing was associated`, 'ORK_GRAPH_NOT_FOUND');
  }
  // A handover routes the checkout before the server activates (specification
  // `01M44SZ5ZZ` §10): explicitly, and only to a graph the service lists as
  // staging. Until activation every graph command through it answers
  // unavailable — no side is guessed active, and nothing local starts.
  const staging = input.pendingActivation === true && graph.availability === 'unavailable' && graph.reason === 'staging';
  if (graph.availability !== 'available' && !staging) {
    throw new OrkError(
      `graph ${input.graphId} is ${graph.reason ?? 'unavailable'}; nothing was associated` +
        (input.pendingActivation === true ? ' (a pending-activation route accepts only a staging graph)' : ''),
      'ORK_UNAVAILABLE',
    );
  }
  const current = store.readRecord(ASSOCIATION_KIND, path, associationReader);
  if (current.state === 'refused') unreadable('association', current);
  if (current.state === 'ok' && !input.replace) {
    throw new OrkError(`${path} is already associated with ${current.value.serviceId}/${current.value.graphId}; pass --replace to change it`, 'ORK_CONFLICT');
  }
  const association: GraphAssociation = {
    v: REMOTE_PROFILE_VERSION,
    profileId: p.profileId,
    serviceId: p.serviceId,
    graphId: input.graphId,
    checkout: path,
    verifiedAt: new Date().toISOString(),
  };
  casOrRefuse(store, ASSOCIATION_KIND, path, current.revision, association, associationReader);
  return { association, graph };
}

/**
 * Remove the association for exactly this checkout, only if it still names
 * the expected service and graph. Used by a handover's pre-activation
 * recovery; a copy of the removed record is kept aside.
 */
export function dissociateCheckout(store: ClientPersistence, input: { checkout: string; serviceId: string; graphId: string }): { removed: boolean } {
  const path = realOrAbsolute(input.checkout);
  const current = store.readRecord(ASSOCIATION_KIND, path, associationReader);
  if (current.state === 'refused') unreadable('association', current);
  if (current.state === 'absent') return { removed: false };
  if (current.value.serviceId !== input.serviceId || current.value.graphId !== input.graphId) {
    throw new OrkError(`${path} is associated with ${current.value.serviceId}/${current.value.graphId}, not this handover's graph; left as it is`, 'ORK_CONFLICT');
  }
  const removed = store.removeRecord(ASSOCIATION_KIND, path, current.revision, associationReader);
  if (!removed.ok) throw new OrkError('the association changed while it was being removed; nothing was removed — try again', removed.code);
  return { removed: removed.removed };
}

/** Every association on this device, read back through the validated record path. */
export function listAssociations(store: ClientPersistence): { associations: GraphAssociation[]; refused: Array<{ file: string; reason: string }> } {
  const dir = join(store.root, 'records', ASSOCIATION_KIND);
  const associations: GraphAssociation[] = [];
  const refused: Array<{ file: string; reason: string }> = [];
  if (!existsSync(dir)) return { associations, refused };
  for (const name of readdirSync(dir).sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    let key: unknown;
    try {
      key = (JSON.parse(readFileSync(join(dir, name), 'utf8')) as { key?: unknown }).key;
    } catch {
      key = undefined;
    }
    if (typeof key !== 'string') {
      refused.push({ file: name, reason: 'not a readable association record' });
      continue;
    }
    const read = store.readRecord(ASSOCIATION_KIND, key, associationReader);
    if (read.state === 'ok') associations.push(read.value);
    else refused.push({ file: name, reason: read.state === 'refused' ? read.reason : 'the record is not filed under its own key' });
  }
  return { associations, refused };
}

export interface RemoteProgramOptions {
  /** The checkout selected by --repo / ORK_REPO / cwd, for `associate`. */
  checkout: () => string;
  deps?: RemoteDeps;
}

export function registerRemote(program: Command, options: RemoteProgramOptions): void {
  const remote = program.command('remote').description('endpoint profiles and graph associations for migrated graphs');
  const deps = (): RemoteDeps => options.deps ?? {};
  const store = (): ClientPersistence => deps().store ?? remoteStore();

  const profile = remote.command('profile').description('named services: origin, expected service ID and key reference');
  profile
    .command('add <profileId>')
    .description('record a service profile; the key itself stays in the OS credential store')
    .requiredOption('--origin <https-origin>', 'https://host[:port] of the service')
    .requiredOption('--service-id <id>', 'the service ID it must answer as')
    .requiredOption('--credential <label>', 'the OS credential store account label holding the key (never the key)')
    .option('--replace', 'explicitly reconfigure an existing profile')
    .option('--json', 'machine-readable output')
    .action((profileId: string, opts: { origin: string; serviceId: string; credential: string; replace?: boolean; json?: boolean }) => {
      const json = !!opts.json;
      try {
        const next = saveProfile(store(), { profileId, serviceId: opts.serviceId, origin: opts.origin, account: opts.credential, replace: !!opts.replace });
        if (json) printJson({ profile: next, saved: true });
        else {
          process.stdout.write(`profile ${profileId}: ${next.origin} as service ${next.serviceId}\n`);
          process.stdout.write(`key reference: ${next.credential.account} — store the key with:\n  ${storeHint(next.credential)}\n`);
        }
      } catch (err) {
        fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
      }
    });
  profile
    .command('show <profileId>')
    .description('print a profile (it holds no key)')
    .option('--json', 'machine-readable output')
    .action((profileId: string, opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        const p = readProfileRecord(store(), profileId);
        if (p === null) throw new OrkError(`no remote profile '${profileId}' is configured on this device`, ORK_REMOTE_NOT_CONFIGURED);
        if (json) printJson({ profile: p });
        else process.stdout.write(`${p.profileId}  ${p.origin}  service ${p.serviceId}  key reference ${p.credential.account}\n`);
      } catch (err) {
        fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
      }
    });

  remote
    .command('graphs <profileId>')
    .description("list the service's registered graphs (discovery; no content)")
    .option('--json', 'machine-readable output')
    .action(async (profileId: string, opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        const p = readProfileRecord(store(), profileId);
        if (p === null) throw new OrkError(`no remote profile '${profileId}' is configured on this device`, ORK_REMOTE_NOT_CONFIGURED);
        const session = openRemote({ kind: 'remote', via: 'graph', profile: p, selection: { profileId, serviceId: p.serviceId, graphId: '' } }, { ...deps(), store: store() });
        const list = await session.client.listGraphs();
        if (json) printJson({ serviceId: p.serviceId, graphs: list.graphs });
        else for (const g of list.graphs) process.stdout.write(`${g.graphId}  ${g.displayName}  ${g.availability}${g.reason ? ` (${g.reason})` : ''}\n`);
      } catch (err) {
        failRemote(err, json);
      }
    });

  remote
    .command('associate')
    .description('associate a checkout with a graph on a profile, after the service confirms both')
    .requiredOption('--profile <profileId>', 'the profile')
    .requiredOption('--graph-id <graphId>', 'the graph ID (from `ork remote graphs`)')
    .option('--checkout <path>', 'the checkout (default: --repo, ORK_REPO, else cwd)')
    .option('--replace', 'explicitly replace an existing association for this checkout')
    .option('--pending-activation', 'route to a graph the service still lists as staging (a handover, before activation)')
    .option('--json', 'machine-readable output')
    .action(async (opts: { profile: string; graphId: string; checkout?: string; replace?: boolean; pendingActivation?: boolean; json?: boolean }) => {
      const json = !!opts.json;
      try {
        const { association, graph } = await associateCheckout(store(), deps(), {
          profileId: opts.profile,
          graphId: opts.graphId,
          checkout: opts.checkout ?? options.checkout(),
          replace: !!opts.replace,
          pendingActivation: !!opts.pendingActivation,
        });
        if (json) printJson({ association, graph });
        else process.stdout.write(`${association.checkout} → ${association.serviceId}/${association.graphId} (${graph.displayName}) via profile ${association.profileId}\n`);
      } catch (err) {
        failRemote(err, json);
      }
    });

  const op = remote.command('op').description('remote write outcomes recorded on this device');
  const recorded = (operationId: string): PendingOperation => {
    if (!OPERATION_ID_RE.test(operationId)) throw new OrkError('not an operation ID', 'ORK_VALIDATION');
    const read = store().readRecord(OPERATION_KIND, operationId, operationReader);
    if (read.state === 'refused') unreadable('operation', read);
    if (read.state === 'absent') {
      throw new OrkError(`no operation ${operationId} is recorded on this device`, 'ORK_OPERATION_NOT_FOUND');
    }
    return read.value;
  };
  const sessionFor = (rec: PendingOperation): RemoteSession => {
    const s = store();
    const p = readProfileRecord(s, rec.profileId);
    if (p === null || p.serviceId !== rec.serviceId) {
      throw new OrkError(`profile '${rec.profileId}' no longer names service ${rec.serviceId}; nothing was sent`, 'ORK_SERVICE_MISMATCH');
    }
    return openRemote({ kind: 'remote', via: 'graph', profile: p, selection: { profileId: rec.profileId, serviceId: rec.serviceId, graphId: rec.graphId } }, { ...deps(), store: s });
  };

  op
    .command('status <operationId>')
    .description("ask the service for a recorded write's durable receipt")
    .option('--json', 'machine-readable output')
    .action(async (operationId: string, opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        const rec = recorded(operationId);
        const session = sessionFor(rec);
        let result: { receipt: Receipt };
        try {
          ({ result } = await session.client.operationStatus(rec.graphId, operationId));
        } catch (err) {
          // No receipt is never proof nothing ran. On a restored graph the service says so machine-readably: the
          // operation is unknown (it may have been accepted after the restored checkpoint), and the record stays open.
          if (err instanceof RemoteError && err.code === 'ORK_OPERATION_NOT_FOUND' && (err.details as { outcome?: unknown }).outcome === 'unknown') {
            const restored = (err.details as { restored?: unknown }).restored;
            if (json) printJson({ operationId, operation: rec.operation, graphId: rec.graphId, serviceId: rec.serviceId, receipt: null, outcome: 'unknown', restored });
            else process.stdout.write(`${operationId}  ${rec.operation}  unknown (no receipt after a restore; not proof it never ran — reconcile explicitly)\n`);
            process.exit(EXIT_UNKNOWN);
          }
          throw err;
        }
        const receipt = result.receipt;
        if (receipt.state === 'committed' || receipt.state === 'rejected') settle(session, operationId, receipt.state, receipt);
        if (json) printJson({ operationId, operation: rec.operation, graphId: rec.graphId, serviceId: rec.serviceId, receipt });
        else process.stdout.write(`${operationId}  ${rec.operation}  ${receipt.state}${receipt.errorCode ? ` (${receipt.errorCode})` : ''}${receipt.revision ? ` @ ${receipt.revision.slice(0, 12)}` : ''}\n`);
        if (receipt.state === 'pending' || receipt.state === 'unknown') process.exit(EXIT_UNKNOWN);
      } catch (err) {
        failRemote(err, json);
      }
    });

  op
    .command('retry <operationId>')
    .description('resend a recorded write identically, under the same operation ID')
    .option('--json', 'machine-readable output')
    .action(async (operationId: string, opts: { json?: boolean }) => {
      const json = !!opts.json;
      try {
        const rec = recorded(operationId);
        if (rec.args === null) {
          throw new OrkError(`operation ${operationId} is already ${rec.state}; there is nothing to resend — ask for its receipt`, 'ORK_VALIDATION');
        }
        const session = sessionFor(rec);
        const answer = await sendRecorded(session, rec.operation, rec.args, 'retry');
        if (json) printJson({ operationId, operation: rec.operation, receipt: answer.receipt, result: answer.result });
        else process.stdout.write(`${operationId}  ${rec.operation}  committed @ ${String(answer.receipt.revision).slice(0, 12)}\n`);
      } catch (err) {
        failRemote(err, json);
      }
    });
}

export { ORK_UNKNOWN_OUTCOME_REMOTE };
