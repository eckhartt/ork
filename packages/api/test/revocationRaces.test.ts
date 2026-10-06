import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { bodyVersion, serviceHostPath } from '@ork/core';
import { initializeManagedService, initializeOAuthState } from '@ork/core/managed-state';
import { parseEnvelope, type Receipt } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  ENVELOPE_SCHEMA,
  GateControl,
  MCP_PATH,
  namedKeyCarrier,
  startApiService,
  startMcpIngress,
  type AdministratorIdentity,
  type ApiService,
  type GateEvent,
  type IssuedKey,
  type McpIngress,
  type RespondPoint,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Release acceptance: the revocation cutoff (ticket `01M44WRZK792PZW02G1S56G72V`,
 * spec row 5 "Revocation cutoff": "Gate one write before committing and one
 * after final checked transition; revoke/rotate. Only the latter may finish,
 * audit exists, former rejects; buffered reads/events and receipt lookup deny
 * until new auth. OAuth grant revocation cuts off unexpired carriers.").
 *
 * This file closes the gaps the static race map at a927bc9 found
 * (`REVOCATION-RACE.md`): same-tier rotation raced before the transition,
 * rotation of either kind raced after it, receipt lookup by the revoked or
 * rotated-away carrier itself on HTTP, named-key MCP and OAuth MCP, a buffered
 * read over the OAuth MCP carrier revoked at delivery, and a gate-staged race
 * on the named-key MCP carrier.
 *
 * Real things throughout, all disposable and on loopback: managed homes with
 * protected SQLite metadata, the separately protected OAuth state and their
 * witnesses, the native supervised runner and Git, a registered and activated
 * fixture graph (the GitHub App is the in-memory `FakeGitHub`), named keys and
 * an OAuth client administered over the real private socket, the service's
 * own HTTP ingress, its OAuth connector (the production MCP carrier) and a
 * disposable MCP ingress with the named-key test carrier over the same
 * GraphService. Races are staged by order with explicit holds — `GateControl`
 * at the final authorization gate and the ingresses' `beforeRespond` delivery
 * seams — never by sleeping; the only waits are for a condition (a single
 * `setImmediate` tick for a released revocation to join the gate queue, and
 * polling the journal for a reservation).
 *
 * Set `ORK_REVOCATION_TRACE_DIR` to keep one JSON transcript per race
 * scenario: the ordered gate log, every delivered status and code by
 * credential ID, receipt states, HEAD before and after, the journal rows and
 * the audit rows. Transcripts carry credential IDs only; each test asserts
 * its transcript holds none of the tokens or secrets it issued.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };
const REDIRECT = 'https://client.invalid/oauth/callback';
const TRACE_DIR = process.env.ORK_REVOCATION_TRACE_DIR ?? null;
const TICKET = '01M44WRZK792PZW02G1S56G72V';
const SPEC_ROW = 'Revocation cutoff (row 5)';

let box: string;
let n = 0;
const running: ApiService[] = [];
const ingresses: McpIngress[] = [];
const transcripts: Transcript[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-revocation-races-'));
});

afterAll(async () => {
  for (const m of ingresses) await m.stop().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  if (TRACE_DIR !== null) {
    mkdirSync(TRACE_DIR, { recursive: true });
    for (const t of transcripts) writeFileSync(join(TRACE_DIR, `${t.record.scenario}.json`), `${JSON.stringify(t.record, null, 2)}\n`);
  }
  await rm(box, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

type Seam = 'http' | 'mcp' | 'oauth';

interface Fixture {
  roots: { home: string; hostState: string };
  service: ApiService;
  /** The disposable MCP ingress with the named-key test carrier. */
  mcp: McpIngress;
  /** The connector's issuer; its MCP endpoint is the production OAuth carrier. */
  issuer: string;
  control: GateControl;
  graphId: string;
  generation: string;
  writer: IssuedKey;
  reader: IssuedKey;
  other: IssuedKey;
  client: { clientId: string; actorId: string };
  /** One-shot delivery holds, per ingress. */
  seams: Record<Seam, ((point: RespondPoint) => Promise<void>) | null>;
  /** Every token and secret this fixture issued, for the transcript redaction check. */
  secrets: string[];
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<any>;
}

/**
 * A fresh service with one registered, activated graph; three named keys; an
 * OAuth client; the service's own HTTP ingress and OAuth connector; and a
 * named-key MCP ingress over the same GraphService. Every ingress's delivery
 * seam and the gate are under the test's hand.
 */
async function fixture(): Promise<Fixture> {
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  initializeOAuthState(roots);
  const port = await freePort();
  const issuer = `http://127.0.0.1:${port}`;
  const control = new GateControl();
  const seams: Fixture['seams'] = { http: null, mcp: null, oauth: null };
  const { service, diagnosis } = await startApiService({
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    github: gh,
    reconcileIntervalMs: 0,
    gateHooks: control.hooks,
    http: { beforeRespond: async (p) => seams.http?.(p) },
    connector: {
      issuer,
      port,
      rateLimits: { token: { max: 10_000, windowMs: 60_000 }, browser: { max: 10_000, windowMs: 60_000 } },
      // The cutoff must not depend on provider token cleanup: the carriers stay unexpired and present.
      skipTokenCleanup: true,
      beforeRespond: async (p) => seams.oauth?.(p),
    },
  });
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  const reg = await service!.registry.register(ADMIN, { repository: 'acme/plans' });
  const act = await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args) as Promise<any>;
  const writer = (await admin('keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin('keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const other = (await admin('keys.issue', { name: 'other-writer', tier: 'read-write' })) as IssuedKey;
  const client = await admin('oauth.clients.register', { name: 'xoji', redirectUris: [REDIRECT] });
  const mcp = startMcpIngress({
    serviceId: service!.managed.serviceId,
    authorizer: service!.authorizer,
    directory: service!.directory,
    capabilities: service!.capabilities,
    graphs: service!.graphs,
    carrier: namedKeyCarrier(service!.authorizer),
    beforeRespond: async (p) => seams.mcp?.(p),
  });
  ingresses.push(mcp);
  const f: Fixture = {
    roots, service: service!, mcp, issuer, control, graphId: reg.registration.graphId, generation: act.generation,
    writer, reader, other, client, seams, secrets: [], admin,
  };
  for (const k of [writer, reader, other]) keep(f, k);
  return f;
}

/** Remember a key's token and secret so no transcript may carry them. */
function keep(f: Fixture, key: IssuedKey): IssuedKey {
  f.secrets.push(key.token, key.token.split('.')[2]!);
  return key;
}

/**
 * Hold the next answer an ingress prepares for one credential, after it is
 * prepared and before its final recheck. One-shot.
 */
function holdDelivery(f: Fixture, seam: Seam, credentialId: string): { reached: Promise<void>; release: () => void } {
  let reached!: () => void;
  let release!: () => void;
  const at = new Promise<void>((r) => (reached = r));
  const gate = new Promise<void>((r) => (release = r));
  f.seams[seam] = async (point) => {
    if (point.principal.credentialId !== credentialId) return;
    f.seams[seam] = null;
    reached();
    await gate;
  };
  return { reached: at, release };
}

// ── speaking HTTP and MCP ────────────────────────────────────────────

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

async function send(url: string, init: RequestInit = {}): Promise<Reply> {
  const res = await fetch(url, { redirect: 'manual', ...init });
  const text = await res.text();
  let json: any = null;
  try {
    json = text === '' ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

/** One graph operation over the service's HTTP ingress; every envelope must parse strictly. */
async function viaHttp(f: Fixture, token: string, name: string, body: Record<string, unknown>): Promise<Reply> {
  const reply = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  parseEnvelope(reply.json, 'strict');
  return reply;
}

/** `GET /v1/graphs/{graph}/operations/{operationId}`: the HTTP receipt lookup. */
async function receiptViaHttp(f: Fixture, token: string, operationId: string): Promise<Reply> {
  const reply = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${operationId}`, { headers: { authorization: `Bearer ${token}` } });
  parseEnvelope(reply.json, 'strict');
  return reply;
}

const mcpHeaders = (bearer: string): Record<string, string> => ({
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
  'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
  authorization: `Bearer ${bearer}`,
});

const validateEnvelope = new AjvJsonSchemaValidator().getValidator(ENVELOPE_SCHEMA as never);

interface Call {
  status: number;
  text: string;
  /** The tool's envelope, or null when the request was refused at the protocol level. */
  env: any;
  rpcError?: any;
}

let rpcId = 0;
/** A raw JSON-RPC `tools/call`. A tool envelope must parse strictly and satisfy the advertised output schema. */
async function mcpCall(url: string, bearer: string, name: string, args: Record<string, unknown>): Promise<Call> {
  const reply = await send(url, {
    method: 'POST',
    headers: mcpHeaders(bearer),
    body: JSON.stringify({ jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/call', params: { name, arguments: args } }),
  });
  if (reply.json?.error !== undefined) return { status: reply.status, text: reply.text, env: null, rpcError: reply.json.error };
  const result = reply.json.result;
  const env = result.structuredContent;
  parseEnvelope(env, 'strict');
  const check = validateEnvelope(env);
  expect(check.valid, check.errorMessage).toBe(true);
  expect(JSON.parse(result.content[0].text)).toEqual(env);
  expect(result.isError === true).toBe(env.ok === false);
  return { status: reply.status, text: reply.text, env };
}

/** The named-key test carrier. */
const keyTool = (f: Fixture, token: string, name: string, args: Record<string, unknown>) => mcpCall(f.mcp.url, token, name, { graphId: f.graphId, ...args });
/** The production OAuth carrier: the connector's MCP endpoint. */
const oauthTool = (f: Fixture, access: string, name: string, args: Record<string, unknown>) => mcpCall(`${f.issuer}${MCP_PATH}`, access, name, { graphId: f.graphId, ...args });

// ── the OAuth flow (as in oauthConnector.test.ts) ─────────────────────

const b64url = (buf: Buffer): string => buf.toString('base64url');
const unescapeHtml = (text: string): string => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const form = (fields: Record<string, string>, origin?: string): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...(origin === undefined ? {} : { origin }) },
  body: new URLSearchParams(fields).toString(),
});

/** The provider's rows of one model, as documents. */
const providerRows = (f: Fixture, model: string): Array<Record<string, any>> =>
  (f.service.managed.oauth!.read((db) => db.query('select doc from provider_record where model = ?').all(model)) as Array<{ doc: string }>).map((r) => JSON.parse(r.doc));

/** The whole owner-approved flow: authorize, approve over IPC, sign in, consent read-write, exchange. */
async function authorizeAll(f: Fixture): Promise<{ access: string; refresh: string; grantId: string }> {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const url = new URL(`${f.issuer}/oauth2/authorize`);
  for (const [k, v] of Object.entries({
    client_id: f.client.clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'ork:read ork:write offline_access',
    resource: `${f.issuer}/mcp`,
    state: 'client-state-1',
  })) url.searchParams.set(k, v);
  const first = await send(url.toString());
  expect(first.status, first.text).toBe(302);
  const page = await send(first.headers.get('location')!);
  expect(page.status, page.text).toBe(200);
  const handle = unescapeHtml(/name="request" value="([^"]+)"/.exec(page.text)![1]!);
  const requestId = /req-[0-9a-f]{16}/.exec(page.text)![0];
  const approved = await f.admin('oauth.approve', { request: requestId });
  const signed = await send(`${f.issuer}/oauth/login`, form({ request: handle, approval_code: approved.approvalCode }, f.issuer));
  expect(signed.status, signed.text).toBe(200);
  const cookie = signed.headers.get('set-cookie')?.split(';')[0];
  const csrf = unescapeHtml(/name="csrf" value="([^"]+)"/.exec(signed.text)![1]!);
  const consentInit = form({ request: handle, csrf, decision: 'read-write' }, f.issuer);
  const back = await send(`${f.issuer}/oauth/consent`, {
    ...consentInit,
    headers: { ...(consentInit.headers as Record<string, string>), ...(cookie === undefined ? {} : { cookie }) },
  });
  expect(back.status).toBe(303);
  const code = new URL(back.headers.get('location')!).searchParams.get('code')!;
  const exchanged = await send(
    `${f.issuer}/oauth2/token`,
    form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: f.client.clientId, resource: `${f.issuer}/mcp` }),
  );
  expect(exchanged.status, exchanged.text).toBe(200);
  const hash = createHash('sha256').update(exchanged.json.access_token).digest('hex');
  const grantId = providerRows(f, 'oauthAccessToken').find((r) => r.token === hash)!.referenceId as string;
  f.secrets.push(exchanged.json.access_token, exchanged.json.refresh_token, code, verifier, approved.approvalCode);
  return { access: exchanged.json.access_token, refresh: exchanged.json.refresh_token, grantId };
}

// ── observation ──────────────────────────────────────────────────────

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const headOf = (f: Fixture): string => git(join(f.roots.home, 'graphs', f.graphId, 'repo'), 'rev-parse', 'refs/heads/orchestrator');
const journal = (f: Fixture, id: string): Record<string, any> | null =>
  f.service.managed.metadata.read((db) => db.query('select * from operation_journal where graph_id = ? and operation_id = ?').get(f.graphId, id)) as Record<string, any> | null;
/** The audit rows naming one operation. */
const auditOf = (f: Fixture, operationId: string) =>
  f.service.keys.audit().filter((a) => typeof a.detail === 'string' && (JSON.parse(a.detail as string) as { operationId?: string }).operationId === operationId);

/** Resolves once the operation is reserved in the journal (the same synchronous step that queues it in the lane). */
async function reserved(f: Fixture, operationId: string): Promise<void> {
  for (let turn = 0; turn < 100_000; turn += 1) {
    if (journal(f, operationId) !== null) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`operation ${operationId} was never reserved`);
}

const setBody = (f: Fixture, nodeId: string, body: string, before: string, operationId = randomUUID()) => ({
  expectGeneration: f.generation,
  operationId,
  nodeId,
  body,
  expectBodyVersion: bodyVersion(before),
});

async function createNode(f: Fixture, body: string): Promise<string> {
  const reply = await viaHttp(f, f.writer.token, 'create', { expectGeneration: f.generation, operationId: randomUUID(), type: 'feature', title: 'A plan', body });
  expect(reply.status).toBe(200);
  return reply.json.result.nodeId as string;
}

/** Plain JSON: SQLite integers arrive as bigint. */
const plain = (row: Record<string, unknown> | null): Record<string, unknown> | null =>
  row === null ? null : Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]));

const summarize = (r: Receipt | undefined | null) =>
  r == null ? null : { operationId: r.operationId, state: r.state, changed: r.changed ?? null, errorCode: r.errorCode ?? null, revision: r.revision ?? null };

/**
 * One race scenario's deterministic transcript, built as it runs. It names
 * credentials by ID only; `close` asserts it carries none of the fixture's
 * secrets. Written to `ORK_REVOCATION_TRACE_DIR` when that is set.
 */
class Transcript {
  readonly record: {
    scenario: string;
    ticket: string;
    specRow: string;
    staging: string;
    gateLog: GateEvent[];
    steps: Array<Record<string, unknown>>;
    heads: Record<string, string>;
    journal: Record<string, Record<string, unknown> | null>;
    audits: Array<Record<string, unknown>>;
  };
  private readonly mark: number;

  constructor(private readonly f: Fixture, scenario: string, staging: string) {
    this.mark = f.control.log.length;
    this.record = { scenario, ticket: TICKET, specRow: SPEC_ROW, staging, gateLog: [], steps: [], heads: {}, journal: {}, audits: [] };
    transcripts.push(this);
  }

  step(label: string, detail: Record<string, unknown> = {}): void {
    this.record.steps.push({ step: label, ...detail });
  }

  head(label: string): string {
    const h = headOf(this.f);
    this.record.heads[label] = h;
    return h;
  }

  /** A delivered HTTP answer or MCP call, by the credential that sent it. */
  delivered(label: string, transport: 'http' | 'mcp-named-key' | 'mcp-oauth', credentialId: string, reply: Reply | Call): void {
    const env = 'env' in reply ? reply.env : reply.json;
    const rpcError = 'rpcError' in reply ? reply.rpcError : undefined;
    this.step(label, {
      transport,
      credentialId,
      status: reply.status,
      level: env === null ? 'protocol' : 'envelope',
      ok: env?.ok ?? false,
      errorCode: env?.error?.code ?? rpcError?.data?.code ?? null,
      receipt: summarize(env?.receipt ?? env?.result?.receipt),
      carriesResult: env?.result !== undefined,
    });
  }

  /** The gate log since this scenario began, the journal rows and every audit row (non-secret fields only). */
  close(operationIds: string[]): void {
    this.record.gateLog = this.f.control.log.slice(this.mark).map((e) => ({ ...e }));
    for (const id of operationIds) {
      const row = plain(journal(this.f, id));
      this.record.journal[id] =
        row === null
          ? null
          : {
              operation: row.operation,
              phase: row.phase,
              actor_id: row.actor_id,
              credential_id: row.credential_id,
              committing_credential_id: row.committing_credential_id,
              starting_revision: row.starting_revision,
              terminal_revision: row.terminal_revision,
              changed: row.changed,
              error_code: row.error_code,
            };
    }
    this.record.audits = this.f.service.keys.audit().map((a) => ({
      position: a.position,
      action: a.action,
      outcome: a.outcome,
      actor_id: a.actor_id,
      credential_id: a.credential_id,
      error_code: a.error_code,
      operationId: (JSON.parse(a.detail as string) as { operationId?: string }).operationId ?? null,
    }));
    const text = JSON.stringify(this.record);
    for (const secret of this.f.secrets) expect(text.includes(secret), 'a transcript carries a secret').toBe(false);
  }
}

const enteredOf = (f: Fixture): string[] => f.control.log.filter((e) => e.point === 'entered').map((e) => `${e.kind}:${e.label}`);

// ── 1. rotation races the final gate like revocation ─────────────────

describe.skipIf(!READY)('rotation races the final authorization gate exactly like revocation', () => {
  it('a same-tier rotation that enters the gate first rejects the old key’s queued write with no graph write; the replacement writes and reads that receipt, the old key cannot', async () => {
    const f = await fixture();
    const nodeId = await createNode(f, 'first draft');
    const t = new Transcript(f, 'http-rotate-same-tier-before-transition', "hold('commit','queued',early); keys.rotate writer (same tier) completes; release");
    const head = t.head('before');

    const early = setBody(f, nodeId, 'never written', 'first draft');
    const queued = f.control.hold('commit', 'queued', early.operationId);
    const refused = viaHttp(f, f.writer.token, 'setBody', early);
    await queued.reached;
    t.step('write held at commit:queued', { operationId: early.operationId, credentialId: f.writer.credentialId });
    const rotated = keep(f, (await f.admin('keys.rotate', { key: 'writer' })) as IssuedKey);
    t.step('keys.rotate completed', { old: f.writer.credentialId, replacement: rotated.credentialId, tier: rotated.tier });
    expect([rotated.actorId, rotated.tier, rotated.replaces]).toEqual([f.writer.actorId, 'read-write', f.writer.credentialId]);
    queued.release();
    const answer = await refused;
    t.delivered('queued write delivered', 'http', f.writer.credentialId, answer);
    expect([answer.status, answer.json.error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    expect(answer.json.receipt).toBeUndefined();
    expect(t.head('after rejection')).toBe(head);
    expect(journal(f, early.operationId)).toMatchObject({ phase: 'rejected', error_code: 'ORK_UNAUTHENTICATED', committing_credential_id: null, credential_id: f.writer.credentialId });
    expect(auditOf(f, early.operationId).filter((a) => a.outcome === 'succeeded')).toEqual([]);
    const entered = enteredOf(f);
    expect(entered.indexOf('revoke:rotate')).toBeLessThan(entered.indexOf(`commit:${early.operationId}`));

    // Until new auth: the old key reads nothing; the replacement — the same actor — reads the rejected receipt on both transports.
    const oldHttp = await receiptViaHttp(f, f.writer.token, early.operationId);
    t.delivered('receipt lookup by the rotated-away key', 'http', f.writer.credentialId, oldHttp);
    expect([oldHttp.status, oldHttp.json.error.code, oldHttp.json.result, oldHttp.json.receipt]).toEqual([401, 'ORK_UNAUTHENTICATED', undefined, undefined]);
    const oldMcp = await keyTool(f, f.writer.token, 'ork_operation_status', { operationId: early.operationId });
    t.delivered('receipt lookup by the rotated-away key', 'mcp-named-key', f.writer.credentialId, oldMcp);
    expect([oldMcp.status, oldMcp.rpcError?.data.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    expect(oldMcp.text).not.toContain(early.operationId);
    const newHttp = await receiptViaHttp(f, rotated.token, early.operationId);
    t.delivered('receipt lookup by the replacement key', 'http', rotated.credentialId, newHttp);
    const newMcp = await keyTool(f, rotated.token, 'ork_operation_status', { operationId: early.operationId });
    t.delivered('receipt lookup by the replacement key', 'mcp-named-key', rotated.credentialId, newMcp);
    for (const receipt of [newHttp.json.result.receipt, newMcp.env.result.receipt]) {
      expect(receipt).toMatchObject({ operationId: early.operationId, state: 'rejected', changed: false, errorCode: 'ORK_UNAUTHENTICATED' });
    }

    // The replacement writes; the old key's next write is refused at the door.
    const next = setBody(f, nodeId, 'written by the replacement', 'first draft');
    const written = await viaHttp(f, rotated.token, 'setBody', next);
    t.delivered('write by the replacement key', 'http', rotated.credentialId, written);
    expect(written.json.receipt).toMatchObject({ state: 'committed', changed: true, revision: t.head('after replacement write') });
    expect(auditOf(f, next.operationId)).toEqual([
      expect.objectContaining({ action: 'graph.setBody', outcome: 'succeeded', actor_id: f.writer.actorId, credential_id: rotated.credentialId }),
    ]);
    const again = await viaHttp(f, f.writer.token, 'setBody', setBody(f, nodeId, 'old key again', 'written by the replacement'));
    t.delivered('write by the rotated-away key', 'http', f.writer.credentialId, again);
    expect([again.status, again.json.error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    t.close([early.operationId, next.operationId]);
  });

  it('a rotation queued behind a checked transition, same tier or narrowed, lets that write finish audited under the old credential, withholds its answer, and the replacement reads the receipt', async () => {
    const f = await fixture();
    const nodeId = await createNode(f, 'first draft');
    let current = 'first draft';

    for (const [scenario, key, tier] of [
      ['http-rotate-same-tier-after-transition', f.writer, undefined],
      ['http-rotate-narrowing-after-transition', f.other, 'read'],
    ] as const) {
      const t = new Transcript(
        f,
        scenario,
        `hold('commit','transitioned',late); hold('revoke','queued'); keys.rotate ${key.name}${tier === undefined ? '' : ` tier=${tier}`}; release revoke; setImmediate; queue a write behind it; release transition`,
      );
      const head = t.head('before');
      const body = `checked in time by ${key.name}`;
      const late = setBody(f, nodeId, body, current);
      const transitioned = f.control.hold('commit', 'transitioned', late.operationId);
      const committing = viaHttp(f, key.token, 'setBody', late);
      await transitioned.reached;
      t.step('write held at commit:transitioned', { operationId: late.operationId, credentialId: key.credentialId });
      expect(journal(f, late.operationId)).toMatchObject({ phase: 'committing', starting_revision: head, committing_credential_id: key.credentialId });
      const rotateQueued = f.control.hold('revoke', 'queued', 'rotate');
      const rotation = f.admin('keys.rotate', { key: key.credentialId, ...(tier === undefined ? {} : { tier }) });
      await rotateQueued.reached;
      rotateQueued.release();
      await new Promise((r) => setImmediate(r));
      t.step('rotation queued behind the held transition');
      // The old key's next write was admitted before the rotation applied; it queues in the lane, then meets the gate after the rotation.
      const behind = setBody(f, nodeId, 'queued behind the rotation', body);
      const behindReply = viaHttp(f, key.token, 'setBody', behind);
      await reserved(f, behind.operationId);
      t.step('a second write by the old key reserved behind the rotation', { operationId: behind.operationId });
      expect(revocationEnteredSinceLastCommit(f)).toBe(false);
      transitioned.release();

      const delivered = await committing;
      t.delivered('committing write delivered', 'http', key.credentialId, delivered);
      expect([delivered.status, delivered.json.error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
      expect(delivered.json.receipt).toBeUndefined();
      expect(delivered.text).not.toContain(body);
      const rotated = keep(f, (await rotation) as IssuedKey);
      t.step('keys.rotate completed', { old: key.credentialId, replacement: rotated.credentialId, tier: rotated.tier });
      expect([rotated.actorId, rotated.tier, rotated.replaces]).toEqual([key.actorId, tier ?? 'read-write', key.credentialId]);
      const behindAnswer = await behindReply;
      t.delivered('write queued behind the rotation delivered', 'http', key.credentialId, behindAnswer);
      expect([behindAnswer.status, behindAnswer.json.error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
      expect(journal(f, behind.operationId)).toMatchObject({ phase: 'rejected', error_code: 'ORK_UNAUTHENTICATED', committing_credential_id: null });

      // Gate order: the checked transition, then the rotation, then the write behind it.
      const entered = enteredOf(f);
      const at = (label: string) => entered.indexOf(label);
      expect(at(`commit:${late.operationId}`)).toBeLessThan(entered.lastIndexOf('revoke:rotate'));
      expect(entered.lastIndexOf('revoke:rotate')).toBeLessThan(at(`commit:${behind.operationId}`));

      // Only the checked write finished: committed, one audit row under the credential that crossed the cutoff.
      const after = t.head('after');
      expect(after).not.toBe(head);
      expect(journal(f, late.operationId)).toMatchObject({ phase: 'committed', changed: 1n, terminal_revision: after, committing_credential_id: key.credentialId });
      expect(auditOf(f, late.operationId)).toEqual([
        expect.objectContaining({ action: 'graph.setBody', outcome: 'succeeded', actor_id: key.actorId, credential_id: key.credentialId }),
      ]);
      expect(git(join(f.roots.home, 'graphs', f.graphId, 'repo'), 'rev-parse', `${after}^`)).toBe(head);

      // Receipt lookup: refused to the rotated-away key on both transports; the replacement and a current reader see it.
      const oldHttp = await receiptViaHttp(f, key.token, late.operationId);
      t.delivered('receipt lookup by the rotated-away key', 'http', key.credentialId, oldHttp);
      expect([oldHttp.status, oldHttp.json.error.code, oldHttp.json.result]).toEqual([401, 'ORK_UNAUTHENTICATED', undefined]);
      const oldMcp = await keyTool(f, key.token, 'ork_operation_status', { operationId: late.operationId });
      t.delivered('receipt lookup by the rotated-away key', 'mcp-named-key', key.credentialId, oldMcp);
      expect([oldMcp.status, oldMcp.rpcError?.data.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
      for (const reader of [rotated, f.reader]) {
        const lookup = await receiptViaHttp(f, reader.token, late.operationId);
        t.delivered(`receipt lookup by ${reader === rotated ? 'the replacement key' : 'a current reader'}`, 'http', reader.credentialId, lookup);
        expect(lookup.json.result.receipt).toMatchObject({ operationId: late.operationId, state: 'committed', changed: true, revision: after });
      }
      const body2 = await viaHttp(f, f.reader.token, 'body', { nodeId });
      expect(body2.json.result.body).toBe(body);
      if (tier === 'read') {
        // Narrowing never broadens: the replacement reads but cannot write.
        const denied = await viaHttp(f, rotated.token, 'setBody', setBody(f, nodeId, 'narrowed write', body));
        t.delivered('write by the narrowed replacement', 'http', rotated.credentialId, denied);
        expect([denied.status, denied.json.error.code]).toEqual([403, 'ORK_SCOPE_DENIED']);
        expect(headOf(f)).toBe(after);
      }
      current = body;
      t.close([late.operationId, behind.operationId]);
    }
  });
});

/** Whether a revocation has entered the gate since the last commit entered — read from the gate log. */
function revocationEnteredSinceLastCommit(f: Fixture): boolean {
  const entered = enteredOf(f);
  const lastCommit = entered.map((e) => e.startsWith('commit:')).lastIndexOf(true);
  return entered.slice(lastCommit + 1).some((e) => e.startsWith('revoke:'));
}

// ── 2. receipt lookup by the revoked or rotated-away carrier ─────────

describe.skipIf(!READY)('receipt lookup denies a revoked or rotated-away carrier until new auth', () => {
  it('over HTTP and the named-key MCP carrier, a revoked or rotated-away key gets 401 with no receipt, also when the cutoff lands while its lookup is buffered; a current reader and new auth get the receipt', async () => {
    const f = await fixture();
    const nodeId = await createNode(f, 'first draft');
    const t = new Transcript(f, 'receipt-lookup-revoked-and-rotated-named-key', 'beforeRespond holds on the HTTP and named-key MCP ingresses; keys.revoke / keys.rotate while held');
    // The carriers' own receipts: one write by each.
    const mine = setBody(f, nodeId, 'by the writer', 'first draft');
    const theirs = setBody(f, nodeId, 'by the other writer', 'by the writer');
    for (const [key, w] of [[f.writer, mine], [f.other, theirs]] as const) {
      const r = await viaHttp(f, key.token, 'setBody', w);
      t.delivered('write', 'http', key.credentialId, r);
      expect(r.json.receipt.state).toBe('committed');
    }
    t.head('after setup writes');

    // A lookup buffered at HTTP delivery, then the key revoked: the receipt is withheld.
    let held = holdDelivery(f, 'http', f.other.credentialId);
    const bufferedHttp = receiptViaHttp(f, f.other.token, theirs.operationId);
    await held.reached;
    await f.admin('keys.revoke', { key: 'other-writer' });
    t.step('keys.revoke other-writer while its HTTP receipt lookup was held at delivery');
    held.release();
    const httpWithheld = await bufferedHttp;
    t.delivered('buffered receipt lookup delivered', 'http', f.other.credentialId, httpWithheld);
    expect([httpWithheld.status, httpWithheld.json.error.code, httpWithheld.json.result, httpWithheld.json.receipt]).toEqual([401, 'ORK_UNAUTHENTICATED', undefined, undefined]);
    expect(httpWithheld.text).not.toContain('committed');

    // Afterwards the revoked key is refused at the door on both transports, its own receipt included.
    for (const id of [theirs.operationId, mine.operationId]) {
      const h = await receiptViaHttp(f, f.other.token, id);
      t.delivered('receipt lookup by the revoked key', 'http', f.other.credentialId, h);
      expect([h.status, h.json.error.code, h.json.result]).toEqual([401, 'ORK_UNAUTHENTICATED', undefined]);
      const m = await keyTool(f, f.other.token, 'ork_operation_status', { operationId: id });
      t.delivered('receipt lookup by the revoked key', 'mcp-named-key', f.other.credentialId, m);
      expect([m.status, m.rpcError?.data.code, m.env]).toEqual([401, 'ORK_UNAUTHENTICATED', null]);
      expect(m.text).not.toContain(id);
    }

    // A lookup buffered at named-key MCP delivery, then the key rotated: withheld; the replacement reads it.
    held = holdDelivery(f, 'mcp', f.writer.credentialId);
    const bufferedMcp = keyTool(f, f.writer.token, 'ork_operation_status', { operationId: mine.operationId });
    await held.reached;
    const rotated = keep(f, (await f.admin('keys.rotate', { key: 'writer' })) as IssuedKey);
    t.step('keys.rotate writer while its MCP receipt lookup was held at delivery', { old: f.writer.credentialId, replacement: rotated.credentialId });
    held.release();
    const mcpWithheld = await bufferedMcp;
    t.delivered('buffered receipt lookup delivered', 'mcp-named-key', f.writer.credentialId, mcpWithheld);
    expect([mcpWithheld.env.ok, mcpWithheld.env.error.code, mcpWithheld.env.receipt, mcpWithheld.env.result]).toEqual([false, 'ORK_UNAUTHENTICATED', undefined, undefined]);
    expect(mcpWithheld.text).not.toContain('"state"');

    // A rotated-away key's lookup buffered at HTTP delivery — rotated again while held.
    held = holdDelivery(f, 'http', rotated.credentialId);
    const bufferedAgain = receiptViaHttp(f, rotated.token, mine.operationId);
    await held.reached;
    const rotated2 = keep(f, (await f.admin('keys.rotate', { key: rotated.credentialId })) as IssuedKey);
    t.step('keys.rotate the replacement while its HTTP receipt lookup was held at delivery', { old: rotated.credentialId, replacement: rotated2.credentialId });
    held.release();
    const againWithheld = await bufferedAgain;
    t.delivered('buffered receipt lookup delivered', 'http', rotated.credentialId, againWithheld);
    expect([againWithheld.status, againWithheld.json.error.code, againWithheld.json.result]).toEqual([401, 'ORK_UNAUTHENTICATED', undefined]);

    // Until new auth: the current replacement, a current reader and a newly issued key read both receipts on both transports.
    const fresh = keep(f, (await f.admin('keys.issue', { name: 'newcomer', tier: 'read' })) as IssuedKey);
    for (const key of [rotated2, f.reader, fresh]) {
      for (const [id, revision] of [[mine.operationId, null], [theirs.operationId, headOf(f)]] as const) {
        const h = await receiptViaHttp(f, key.token, id);
        t.delivered('receipt lookup under current auth', 'http', key.credentialId, h);
        const m = await keyTool(f, key.token, 'ork_operation_status', { operationId: id });
        t.delivered('receipt lookup under current auth', 'mcp-named-key', key.credentialId, m);
        for (const receipt of [h.json.result.receipt, m.env.result.receipt]) {
          expect(receipt).toMatchObject({ operationId: id, state: 'committed', changed: true, ...(revision === null ? {} : { revision }) });
        }
      }
    }
    // The rotated-away keys stay refused.
    for (const key of [f.writer, rotated]) {
      expect((await receiptViaHttp(f, key.token, mine.operationId)).status).toBe(401);
      expect((await keyTool(f, key.token, 'ork_operation_status', { operationId: mine.operationId })).status).toBe(401);
    }
    t.close([mine.operationId, theirs.operationId]);
  });
});

// ── 3. the named-key MCP carrier at the gate ─────────────────────────

describe.skipIf(!READY)('the named-key MCP carrier is cut off at the same final gate', () => {
  it('an MCP write queued before the revocation is rejected with no commit; one held after its checked transition commits, is audited, and is not delivered', async () => {
    const f = await fixture();
    const nodeId = await createNode(f, 'first draft');
    const t1 = new Transcript(f, 'mcp-named-key-revoke-before-transition', "hold('commit','queued',early); keys.revoke writer completes; release");
    const head = t1.head('before');

    // Revocation enters the gate first: the write's final recheck refuses it.
    const early = setBody(f, nodeId, 'too late', 'first draft');
    const queued = f.control.hold('commit', 'queued', early.operationId);
    const refused = keyTool(f, f.writer.token, 'ork_set_body', early);
    await queued.reached;
    t1.step('write held at commit:queued', { operationId: early.operationId, credentialId: f.writer.credentialId });
    await f.admin('keys.revoke', { key: 'writer' });
    t1.step('keys.revoke writer completed');
    queued.release();
    const answer = await refused;
    t1.delivered('queued write delivered', 'mcp-named-key', f.writer.credentialId, answer);
    // Admitted before the revocation: a tool error, not a protocol 401 — and no receipt to the revoked key.
    expect([answer.env.ok, answer.env.error.code, answer.env.receipt]).toEqual([false, 'ORK_UNAUTHENTICATED', undefined]);
    expect(t1.head('after')).toBe(head);
    expect(journal(f, early.operationId)).toMatchObject({ phase: 'rejected', error_code: 'ORK_UNAUTHENTICATED', committing_credential_id: null });
    expect(auditOf(f, early.operationId).filter((a) => a.outcome === 'succeeded')).toEqual([]);
    let entered = enteredOf(f);
    expect(entered.lastIndexOf('revoke:revoke')).toBeLessThan(entered.indexOf(`commit:${early.operationId}`));
    const rejected = await keyTool(f, f.reader.token, 'ork_operation_status', { operationId: early.operationId });
    t1.delivered('receipt lookup by a current reader', 'mcp-named-key', f.reader.credentialId, rejected);
    expect(rejected.env.result.receipt).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_UNAUTHENTICATED' });
    const own = await keyTool(f, f.writer.token, 'ork_operation_status', { operationId: early.operationId });
    t1.delivered('receipt lookup by the revoked key', 'mcp-named-key', f.writer.credentialId, own);
    expect([own.status, own.rpcError?.data.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    t1.close([early.operationId]);

    // The transition enters first: the revocation waits for the gate, the write commits and is audited,
    // a write queued behind the revocation is rejected, and the committed answer is withheld.
    const t2 = new Transcript(
      f,
      'mcp-named-key-revoke-after-transition',
      "hold('commit','transitioned',late); hold('revoke','queued'); keys.revoke other-writer; release revoke; setImmediate; reserve a write behind it; release transition",
    );
    t2.head('before');
    const late = setBody(f, nodeId, 'checked in time', 'first draft');
    const transitioned = f.control.hold('commit', 'transitioned', late.operationId);
    const committing = keyTool(f, f.other.token, 'ork_set_body', late);
    await transitioned.reached;
    t2.step('write held at commit:transitioned', { operationId: late.operationId, credentialId: f.other.credentialId });
    expect(journal(f, late.operationId)).toMatchObject({ phase: 'committing', starting_revision: head, committing_credential_id: f.other.credentialId });
    const revokeQueued = f.control.hold('revoke', 'queued');
    const revocation = f.admin('keys.revoke', { key: 'other-writer' });
    await revokeQueued.reached;
    revokeQueued.release();
    await new Promise((r) => setImmediate(r));
    t2.step('revocation queued behind the held transition');
    const behind = setBody(f, nodeId, 'queued behind the revocation', 'checked in time');
    const behindCall = keyTool(f, f.other.token, 'ork_set_body', behind);
    await reserved(f, behind.operationId);
    t2.step('a second write by the same key reserved behind the revocation', { operationId: behind.operationId });
    expect(revocationEnteredSinceLastCommit(f)).toBe(false);
    transitioned.release();
    const delivered = await committing;
    t2.delivered('committing write delivered', 'mcp-named-key', f.other.credentialId, delivered);
    expect([delivered.env.ok, delivered.env.error.code, delivered.env.receipt]).toEqual([false, 'ORK_UNAUTHENTICATED', undefined]);
    expect(delivered.text).not.toContain('checked in time');
    await revocation;
    const behindAnswer = await behindCall;
    t2.delivered('write queued behind the revocation delivered', 'mcp-named-key', f.other.credentialId, behindAnswer);
    expect([behindAnswer.env.ok, behindAnswer.env.error.code, behindAnswer.env.receipt]).toEqual([false, 'ORK_UNAUTHENTICATED', undefined]);
    expect(journal(f, behind.operationId)).toMatchObject({ phase: 'rejected', error_code: 'ORK_UNAUTHENTICATED', committing_credential_id: null });
    entered = enteredOf(f);
    expect(entered.indexOf(`commit:${late.operationId}`)).toBeLessThan(entered.lastIndexOf('revoke:revoke'));
    expect(entered.lastIndexOf('revoke:revoke')).toBeLessThan(entered.indexOf(`commit:${behind.operationId}`));
    const after = t2.head('after');
    expect(journal(f, late.operationId)).toMatchObject({ phase: 'committed', changed: 1n, terminal_revision: after, committing_credential_id: f.other.credentialId });
    expect(auditOf(f, late.operationId)).toEqual([
      expect.objectContaining({ action: 'graph.setBody', outcome: 'succeeded', actor_id: f.other.actorId, credential_id: f.other.credentialId }),
    ]);
    const receipt = await keyTool(f, f.reader.token, 'ork_operation_status', { operationId: late.operationId });
    t2.delivered('receipt lookup by a current reader', 'mcp-named-key', f.reader.credentialId, receipt);
    expect(receipt.env.result.receipt).toMatchObject({ state: 'committed', changed: true, revision: after });
    expect((await keyTool(f, f.reader.token, 'ork_body', { nodeId })).env.result.body).toBe('checked in time');
    const own2 = await keyTool(f, f.other.token, 'ork_operation_status', { operationId: late.operationId });
    t2.delivered('receipt lookup by the revoked key', 'mcp-named-key', f.other.credentialId, own2);
    expect([own2.status, own2.rpcError?.data.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    t2.close([late.operationId, behind.operationId]);
  });
});

// ── 4. OAuth grant revocation and buffered answers ───────────────────

describe.skipIf(!READY)('OAuth grant revocation withholds buffered reads and receipts and cuts off the unexpired carrier', () => {
  it('a body read or receipt lookup prepared over the OAuth MCP carrier before its grant is revoked is withheld at delivery; the unexpired carrier is then refused at the door; a new grant reads again', async () => {
    const f = await fixture();
    const t = new Transcript(f, 'oauth-mcp-buffered-read-and-receipt-revoked', 'connector beforeRespond hold for the grant; oauth.grants.revoke while held; release (provider token cleanup skipped)');
    const SECRET_BODY = 'oauth-buffered-body-text';
    const first = await authorizeAll(f);
    // The OAuth carrier's own write, so its receipt is its own.
    const created = await oauthTool(f, first.access, 'ork_create', { expectGeneration: f.generation, operationId: randomUUID(), type: 'feature', title: 'A plan', body: SECRET_BODY });
    t.delivered('create by the OAuth carrier', 'mcp-oauth', first.grantId, created);
    expect(created.env.receipt.state).toBe('committed');
    const nodeId = created.env.result.nodeId as string;
    const ownOp = created.env.receipt.operationId as string;
    t.head('after setup');

    // A body read prepared, then the grant revoked before delivery.
    let held = holdDelivery(f, 'oauth', first.grantId);
    const read = oauthTool(f, first.access, 'ork_body', { nodeId });
    await held.reached;
    const revoked = await f.admin('oauth.grants.revoke', { grant: first.grantId });
    expect(revoked.grant).toMatchObject({ grantId: first.grantId, revokedReason: 'revoked' });
    t.step('oauth.grants.revoke while the OAuth body read was held at delivery', { grantId: first.grantId });
    held.release();
    const withheld = await read;
    t.delivered('buffered body read delivered', 'mcp-oauth', first.grantId, withheld);
    // Admitted before the cutoff: a tool error, with no body.
    expect([withheld.env.ok, withheld.env.error.code, withheld.env.result]).toEqual([false, 'ORK_UNAUTHENTICATED', undefined]);
    expect(withheld.text).not.toContain(SECRET_BODY);

    // A receipt lookup prepared under a second grant, then that grant revoked before delivery.
    const second = await authorizeAll(f);
    held = holdDelivery(f, 'oauth', second.grantId);
    const lookup = oauthTool(f, second.access, 'ork_operation_status', { operationId: ownOp });
    await held.reached;
    await f.admin('oauth.grants.revoke', { grant: second.grantId });
    t.step('oauth.grants.revoke while the OAuth receipt lookup was held at delivery', { grantId: second.grantId });
    held.release();
    const lookupWithheld = await lookup;
    t.delivered('buffered receipt lookup delivered', 'mcp-oauth', second.grantId, lookupWithheld);
    expect([lookupWithheld.env.ok, lookupWithheld.env.error.code, lookupWithheld.env.receipt, lookupWithheld.env.result]).toEqual([false, 'ORK_UNAUTHENTICATED', undefined, undefined]);
    expect(lookupWithheld.text).not.toContain('"state"');

    // Cleanup never ran: the provider's access tokens are still present. The cutoff did not need them gone.
    expect(providerRows(f, 'oauthAccessToken').map((r) => r.referenceId).sort()).toEqual([first.grantId, second.grantId].sort());
    // The unexpired carriers are refused at the door: no read, no receipt — their own included.
    for (const grant of [first, second]) {
      for (const [name, args] of [['ork_body', { nodeId }], ['ork_operation_status', { operationId: ownOp }]] as const) {
        const denied = await oauthTool(f, grant.access, name, args);
        t.delivered(`${name} by a revoked grant`, 'mcp-oauth', grant.grantId, denied);
        expect([denied.status, denied.rpcError?.data.code, denied.env]).toEqual([401, 'ORK_UNAUTHENTICATED', null]);
        expect(denied.text).not.toContain(SECRET_BODY);
        expect(denied.text).not.toContain(ownOp);
      }
    }
    expect(f.service.keys.audit().filter((a) => a.action === 'oauth.grant.revoke').map((a) => [a.credential_id, a.outcome])).toEqual([
      [first.grantId, 'succeeded'],
      [second.grantId, 'succeeded'],
    ]);

    // A currently authorized reader, and new auth for the same client actor, read the receipt and the body.
    const reader = await receiptViaHttp(f, f.reader.token, ownOp);
    t.delivered('receipt lookup by a current reader', 'http', f.reader.credentialId, reader);
    expect(reader.json.result.receipt).toMatchObject({ operationId: ownOp, state: 'committed', changed: true });
    const third = await authorizeAll(f);
    const status = await oauthTool(f, third.access, 'ork_operation_status', { operationId: ownOp });
    t.delivered('receipt lookup under a new grant', 'mcp-oauth', third.grantId, status);
    expect(status.env.result.receipt).toMatchObject({ operationId: ownOp, state: 'committed', changed: true });
    const body = await oauthTool(f, third.access, 'ork_body', { nodeId });
    t.delivered('body read under a new grant', 'mcp-oauth', third.grantId, body);
    expect(body.env.result.body).toBe(SECRET_BODY);
    t.close([ownOp]);
  });
});
