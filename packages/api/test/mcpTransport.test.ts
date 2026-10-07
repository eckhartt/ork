import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION, McpError, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { bodyVersion, serviceHostPath, type OrkNode, type ServerMutationOutcome } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { ENVELOPE_FIELDS, OPERATIONS, RECEIPT_FIELDS, mcpToolFields, mcpToolName, parseEnvelope, requestDigest, type OperationName } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  ENVELOPE_SCHEMA,
  GraphRefusal,
  RECEIPT_SCHEMA,
  MCP_PATH,
  NONBLANK_PATTERN,
  SERVED_OPERATIONS,
  namedKeyCarrier,
  objectSchemaOf,
  startApiService,
  startMcpIngress,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
  type AuthorityFaults,
  type GraphService,
  type IngressLogRecord,
  type IssuedKey,
  type McpIngress,
  type McpIngressOptions,
  type McpLogRecord,
  type PrincipalCarrier,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Expose shared graph reads and edits through protocol-correct MCP (ticket
 * `01M44WQWSW`, specification `01M44SZ5ZZ` §4, §6, §12).
 *
 * Real things throughout, as in the HTTP edits suite: managed homes with
 * protected SQLite metadata and witness, the native supervised runner and
 * Git, a registered and activated disposable graph (the GitHub App is the
 * in-memory `FakeGitHub`), real named keys issued over the private socket,
 * and two real loopback listeners over the same GraphService — the
 * service's own HTTP ingress and a disposable MCP ingress with the
 * named-key carrier. The MCP side is spoken to by the pinned SDK's own
 * client, and by raw JSON-RPC where the test needs to send what a correct
 * client would not. Orderings are staged by explicit holds, never sleeps.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };
const ACCEPT = 'application/json, text/event-stream';

let box: string;
let n = 0;
const running: ApiService[] = [];
const ingresses: McpIngress[] = [];
const clients: Client[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-mcp-'));
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
});

afterAll(async () => {
  for (const m of ingresses) await m.stop().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

interface Switches {
  beforeMutation: ((operationId: string) => void | Promise<void>) | null;
  outcome: ((operationId: string, o: ServerMutationOutcome<OrkNode>) => ServerMutationOutcome<OrkNode>) | null;
  beforeRespond: (() => void | Promise<void>) | null;
  /** Fires once an MCP call's dispatch into GraphService has run up to its first await: reserved, queued or joined. */
  dispatched: ((operationId: unknown) => void) | null;
}

interface Fixture {
  home: string;
  service: ApiService;
  mcp: McpIngress;
  graphId: string;
  generation: string;
  writer: IssuedKey;
  reader: IssuedKey;
  other: IssuedKey;
  switches: Switches;
  mcpLog: McpLogRecord[];
  httpLog: IngressLogRecord[];
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<unknown>;
  /** Stop the service and its MCP ingress, then start both again over the same homes. */
  restart: () => Promise<Fixture>;
}

/** A fresh service with one registered, activated disposable graph, three keys, and an MCP ingress over its GraphService. */
async function fixture(mcpExtra: Partial<McpIngressOptions> = {}): Promise<Fixture> {
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  const switches: Switches = { beforeMutation: null, outcome: null, beforeRespond: null, dispatched: null };
  const authorityFaults: AuthorityFaults = {
    beforeMutation: async (id) => switches.beforeMutation?.(id),
    outcome: (id, o) => (switches.outcome === null ? o : switches.outcome(id, o)),
  };
  const httpLog: IngressLogRecord[] = [];
  const options: ApiServiceOptions = {
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    github: gh,
    reconcileIntervalMs: 0,
    authorityFaults,
    http: { beforeRespond: async () => switches.beforeRespond?.() },
    httpLog: (r) => httpLog.push(r),
  };
  const { service, diagnosis } = await startApiService(options);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  const reg = await service!.registry.register(ADMIN, { repository: 'acme/plans' });
  const act = await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);
  const writer = (await admin('keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin('keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const other = (await admin('keys.issue', { name: 'other-writer', tier: 'read-write' })) as IssuedKey;
  const mcpLog: McpLogRecord[] = [];
  const mcp = startMcpIngress({
    serviceId: service!.managed.serviceId,
    authorizer: service!.authorizer,
    directory: service!.directory,
    capabilities: service!.capabilities,
    // The service's own GraphService, observed: the MCP side reaches exactly what HTTP reaches.
    graphs: observed(service!.graphs, switches),
    carrier: namedKeyCarrier(service!.authorizer),
    log: (r) => mcpLog.push(r),
    beforeRespond: async () => switches.beforeRespond?.(),
    ...mcpExtra,
  });
  ingresses.push(mcp);
  const f: Fixture = { home: roots.home, service: service!, mcp, graphId: reg.registration.graphId, generation: act.generation, writer, reader, other, switches, mcpLog, httpLog, admin, restart: async () => f };
  const restartFrom = (current: Fixture): (() => Promise<Fixture>) => async () => {
    await current.mcp.stop();
    await current.service.stop();
    const again = await startApiService(options);
    expect(again.service, JSON.stringify(again.diagnosis.reasons)).not.toBeNull();
    running.push(again.service!);
    const mcpAgain = startMcpIngress({
      serviceId: again.service!.managed.serviceId,
      authorizer: again.service!.authorizer,
      directory: again.service!.directory,
      capabilities: again.service!.capabilities,
      graphs: observed(again.service!.graphs, switches),
      carrier: namedKeyCarrier(again.service!.authorizer),
      log: (r) => mcpLog.push(r),
      beforeRespond: async () => switches.beforeRespond?.(),
      ...mcpExtra,
    });
    ingresses.push(mcpAgain);
    const next: Fixture = { ...current, service: again.service!, mcp: mcpAgain, restart: async () => next };
    next.restart = restartFrom(next);
    return next;
  };
  f.restart = restartFrom(f);
  return f;
}

/**
 * The same GraphService, reporting when a dispatch has been made. A write's
 * reservation, enqueueing or joining of an in-flight duplicate happens
 * synchronously inside `invoke` before its first await, so the signal is an
 * ordering fact, not a guess.
 */
function observed(graphs: GraphService, switches: Switches): GraphService {
  return new Proxy(graphs, {
    get(target, key) {
      if (key === 'invoke') {
        return (...args: Parameters<GraphService['invoke']>) => {
          const answer = target.invoke(...args);
          switches.dispatched?.((args[3] as Record<string, unknown> | null)?.operationId);
          return answer;
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Resolves when an MCP call for this operation ID has been dispatched. */
function dispatchedFor(f: Fixture, operationId: string): Promise<void> {
  return new Promise((done) => {
    f.switches.dispatched = (id) => {
      if (id !== operationId) return;
      f.switches.dispatched = null;
      done();
    };
  });
}

/**
 * Resolves once the operation is reserved in the journal — which, for a
 * fresh ID, happens in the same synchronous step that queues it in the
 * graph's lane. Polls the durable row on each turn of the event loop; a
 * bound turns a missing reservation into a failure, not a hang.
 */
async function reserved(f: Fixture, operationId: string): Promise<void> {
  for (let turn = 0; turn < 100_000; turn += 1) {
    if (journal(f, operationId) !== null) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`operation ${operationId} was never reserved`);
}

// ── speaking to both transports ──────────────────────────────────────

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

async function send(url: string, init: RequestInit): Promise<Reply> {
  const res = await fetch(url, init);
  const text = await res.text();
  let json: any = null;
  try {
    json = text === '' ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

const mcpHeaders = (token: string | null, extra: Record<string, string> = {}): Record<string, string> => ({
  accept: ACCEPT,
  'content-type': 'application/json',
  'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
  ...(token === null ? {} : { authorization: `Bearer ${token}` }),
  ...extra,
});

let rpcId = 0;
/** One raw JSON-RPC message (or anything else) POSTed to the MCP endpoint. */
function rpc(f: Fixture, message: unknown, token: string | null = f.writer.token, extra: Record<string, string> = {}): Promise<Reply> {
  return send(f.mcp.url, { method: 'POST', headers: mcpHeaders(token, extra), body: typeof message === 'string' ? message : JSON.stringify(message) });
}

const validateEnvelope = new AjvJsonSchemaValidator().getValidator(ENVELOPE_SCHEMA as never);

/** A `tools/call` over raw JSON-RPC. Every envelope must parse strictly and satisfy the advertised output schema. */
async function tool(f: Fixture, name: string, args: Record<string, unknown>, token = f.writer.token): Promise<{ status: number; isError: boolean; env: any; rpcError?: any }> {
  const reply = await rpc(f, { jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/call', params: { name, arguments: args } }, token);
  if (reply.json?.error !== undefined) return { status: reply.status, isError: true, env: null, rpcError: reply.json.error };
  const result = reply.json.result;
  const env = result.structuredContent;
  parseEnvelope(env, 'strict');
  const check = validateEnvelope(env);
  expect(check.valid, check.errorMessage).toBe(true);
  expect(JSON.parse(result.content[0].text)).toEqual(env);
  expect(result.isError === true).toBe(env.ok === false);
  return { status: reply.status, isError: result.isError === true, env };
}

/** The HTTP adapter's answer for the same operation. */
async function viaHttp(f: Fixture, name: string, body: Record<string, unknown>, token = f.writer.token): Promise<{ status: number; env: any }> {
  const reply = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  parseEnvelope(reply.json, 'strict');
  return { status: reply.status, env: reply.json };
}

async function receiptViaHttp(f: Fixture, operationId: string, token = f.reader.token): Promise<any> {
  const reply = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${operationId}`, { headers: { authorization: `Bearer ${token}` } });
  parseEnvelope(reply.json, 'strict');
  return reply.json;
}

/** The SDK's own client: initialization, negotiation, tools/list, tools/call and output-schema validation are its. */
async function sdkClient(f: Fixture, token = f.writer.token): Promise<Client> {
  const client = new Client({ name: 'ork-fixture', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(f.mcp.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  clients.push(client);
  return client;
}

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const repoOf = (f: Fixture): string => join(f.home, 'graphs', f.graphId, 'repo');
const headOf = (f: Fixture): string => git(repoOf(f), 'rev-parse', 'refs/heads/orchestrator');
const commitCount = (f: Fixture): number => Number(git(repoOf(f), 'rev-list', '--count', 'refs/heads/orchestrator'));
const journal = (f: Fixture, id: string): Record<string, any> | null =>
  f.service.managed.metadata.read((db) => db.query('select * from operation_journal where graph_id = ? and operation_id = ?').get(f.graphId, id)) as Record<string, any> | null;
const journalCount = (f: Fixture): number =>
  Number((f.service.managed.metadata.read((db) => db.query('select count(*) as c from operation_journal where graph_id = ?').get(f.graphId)) as { c: number | bigint }).c);

const createArgs = (f: Fixture, extra: Record<string, unknown> = {}) => ({
  expectGeneration: f.generation,
  operationId: randomUUID(),
  type: 'feature',
  title: 'A plan',
  body: 'first draft',
  ...extra,
});
const setBodyArgs = (f: Fixture, nodeId: string, body: string, expect: string, operationId = randomUUID()) => ({
  expectGeneration: f.generation,
  operationId,
  nodeId,
  body,
  expectBodyVersion: expect,
});

/**
 * An envelope with its operation's own identities removed: two transports
 * send two operation IDs, and a create reserves a different node ID for
 * each; otherwise the answer must be the same.
 */
function comparable(env: any): any {
  const copy = structuredClone(env);
  if (copy.receipt !== undefined) {
    delete copy.receipt.operationId;
    copy.receipt.affectedIds = copy.receipt.affectedIds.length;
  }
  // Two different syncs each advance the live recovery-needed sequence: the status's shape compares, not its count.
  if (copy.result?.recovery?.recoveryNeededSequence !== undefined) copy.result.recovery.recoveryNeededSequence = 'live';
  return copy;
}

/** A hold the lane reaches for one operation ID, released by the test. */
function holdAt(f: Fixture, operationId: string): { reached: Promise<void>; release: () => void } {
  let release!: () => void;
  let reached!: () => void;
  const atMutation = new Promise<void>((r) => (reached = r));
  const gate = new Promise<void>((r) => (release = r));
  f.switches.beforeMutation = async (id) => {
    if (id !== operationId) return;
    reached();
    await gate;
  };
  return { reached: atMutation, release };
}

// ── 1. protocol ──────────────────────────────────────────────────────

describe.skipIf(!READY)('initialization, negotiation, tools/list, tools/call, notifications and errors follow the pinned SDK', () => {
  it('the SDK client initializes, negotiates the latest version, lists the served tools and calls them with schema-checked output', async () => {
    const f = await fixture();
    const client = await sdkClient(f);
    expect(client.getServerVersion()).toMatchObject({ name: 'ork' });
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: false } });
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(
      [
        'ork_activity_log', 'ork_backlinks', 'ork_body', 'ork_capabilities', 'ork_create', 'ork_export', 'ork_frontier', 'ork_info',
        'ork_list', 'ork_list_graphs', 'ork_node_history', 'ork_operation_status', 'ork_read_asset', 'ork_read_layout', 'ork_read_prompt',
        'ork_resolve', 'ork_search', 'ork_set_body', 'ork_snapshot', 'ork_sync',
        'ork_claim', 'ork_claim_info', 'ork_closeout', 'ork_force_release', 'ork_release', 'ork_publication_status',
        'ork_add_types', 'ork_adopt_seed_types', 'ork_write_layout',
        'ork_set_title', 'ork_set_status', 'ork_set_parent', 'ork_retype', 'ork_add_edge', 'ork_remove_edge',
        'ork_set_bindings', 'ork_set_meta', 'ork_archive', 'ork_restore',
      ].sort(),
    );
    // The client validates structuredContent against each tool's output schema itself.
    const caps = await client.callTool({ name: 'ork_capabilities', arguments: {} });
    expect(caps.isError).toBeFalsy();
    expect((caps.structuredContent as any).result.operations).toEqual([...SERVED_OPERATIONS].sort());
    const graphs = await client.callTool({ name: 'ork_list_graphs', arguments: {} });
    expect((graphs.structuredContent as any).result.graphs).toEqual([{ graphId: f.graphId, displayName: 'acme/plans', availability: 'available' }]);
    const created = (await client.callTool({ name: 'ork_create', arguments: { graphId: f.graphId, ...createArgs(f, { title: 'Through MCP' }) } })).structuredContent as any;
    expect(created).toMatchObject({ ok: true, graphId: f.graphId, generation: f.generation, revision: headOf(f), receipt: { state: 'committed', changed: true } });
    const nodeId = created.result.nodeId;
    const body = (await client.callTool({ name: 'ork_body', arguments: { graphId: f.graphId, nodeId } })).structuredContent as any;
    expect(body).toMatchObject({ ok: true, revision: headOf(f), result: { nodeId, body: 'first draft', bodyVersion: bodyVersion('first draft') } });
    const saved = (await client.callTool({ name: 'ork_set_body', arguments: { graphId: f.graphId, ...setBodyArgs(f, nodeId, 'second', body.result.bodyVersion) } }))
      .structuredContent as any;
    expect(saved).toMatchObject({ ok: true, receipt: { state: 'committed', changed: true }, result: { bodyVersion: bodyVersion('second') } });
    const status = (await client.callTool({ name: 'ork_operation_status', arguments: { graphId: f.graphId, operationId: saved.receipt.operationId } })).structuredContent as any;
    expect(status.result.receipt).toEqual(saved.receipt);
    const resolved = (await client.callTool({ name: 'ork_resolve', arguments: { graphId: f.graphId, ref: 'through-mcp' } })).structuredContent as any;
    expect(resolved.result.node.fm.id).toBe(nodeId);
    // A refusal is a tool error carrying the service code, not a protocol error.
    const refused = await client.callTool({ name: 'ork_body', arguments: { graphId: f.graphId, nodeId: '0'.repeat(26) } });
    expect([refused.isError, (refused.structuredContent as any).error.code]).toEqual([true, 'ORK_NOT_FOUND']);
    // No host path anywhere in what the client receives.
    for (const env of [created, body, saved, status, resolved]) {
      expect(JSON.stringify(env)).not.toContain(f.home);
    }
  });

  it('negotiates every supported version and answers an unsupported request with the latest; a bad protocol header is a transport error', async () => {
    const f = await fixture();
    for (const version of [...SUPPORTED_PROTOCOL_VERSIONS, '1999-01-01']) {
      const reply = await rpc(f, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'raw', version: '0' } } });
      expect(reply.status).toBe(200);
      expect(reply.headers.get('mcp-session-id')).toBeNull();
      expect(reply.json.result.protocolVersion).toBe(SUPPORTED_PROTOCOL_VERSIONS.includes(version) ? version : LATEST_PROTOCOL_VERSION);
      expect(reply.json.result.capabilities).toEqual({ tools: { listChanged: false } });
    }
    const bad = await rpc(f, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, f.writer.token, { 'mcp-protocol-version': '1999-01-01' });
    expect([bad.status, bad.json.error.code]).toEqual([400, -32000]);
    // Content negotiation and media type are the SDK's.
    const accept = await send(f.mcp.url, { method: 'POST', headers: { ...mcpHeaders(f.writer.token), accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) });
    expect(accept.status).toBe(406);
    const media = await send(f.mcp.url, { method: 'POST', headers: { ...mcpHeaders(f.writer.token), 'content-type': 'text/plain' }, body: '{}' });
    expect(media.status).toBe(415);
    expect((await rpc(f, '{not json')).json.error.code).toBe(-32700);
    expect((await rpc(f, { jsonrpc: '2.0', id: 4, method: 'resources/list' })).json.error.code).toBe(-32601);
    expect((await rpc(f, { jsonrpc: '2.0', id: 5, method: 'ping' })).json).toEqual({ jsonrpc: '2.0', id: 5, result: {} });
    // Stateless and JSON-only: no standalone stream, no session to delete.
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const reply = await send(f.mcp.url, { method, headers: mcpHeaders(f.writer.token) });
      expect([reply.status, reply.headers.get('allow')], method).toEqual([405, 'POST']);
    }
  });

  it('a notification never executes: a tools/call without an id is accepted and ignored, and so is every batch member', async () => {
    const f = await fixture();
    const head = headOf(f);
    const journalled = journalCount(f);
    const args = createArgs(f, { title: 'Sneaked in' });
    // A JSON-RPC notification shaped as a write.
    const note = await rpc(f, { jsonrpc: '2.0', method: 'tools/call', params: { name: 'ork_create', arguments: { graphId: f.graphId, ...args } } });
    expect([note.status, note.text]).toEqual([202, '']);
    expect((await rpc(f, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await rpc(f, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })).status).toBe(202);
    // A stray response from the client is not a request either.
    expect((await rpc(f, { jsonrpc: '2.0', id: 77, result: {} })).status).toBe(202);
    // Batches are refused whole, before the SDK sees any member.
    const batch = await rpc(f, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ork_create', arguments: { graphId: f.graphId, ...createArgs(f) } } },
      { jsonrpc: '2.0', method: 'tools/call', params: { name: 'ork_create', arguments: { graphId: f.graphId, ...createArgs(f) } } },
    ]);
    expect([batch.status, batch.json.error.code]).toEqual([400, -32600]);
    expect([headOf(f), journalCount(f), journal(f, args.operationId)]).toEqual([head, journalled, null]);
    const missing = await tool(f, 'ork_operation_status', { graphId: f.graphId, operationId: args.operationId }, f.reader.token);
    expect(missing.env.error.code).toBe('ORK_OPERATION_NOT_FOUND');
    // The same request with an id runs, once.
    const real = await rpc(f, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'ork_create', arguments: { graphId: f.graphId, ...args } } });
    expect(real.json.result.structuredContent.receipt.state).toBe('committed');
    expect(commitCount(f)).toBe(Number(git(repoOf(f), 'rev-list', '--count', head)) + 1);
  });

  it('a task-augmented tools/call (params.task) is refused before the handler runs: no reservation, no commit', async () => {
    // Permanent regression (review L3/P1): no `tasks` capability is declared,
    // so the pinned SDK refuses a task-augmented call before any handler. If
    // that ever changed, a write would commit and then fail as a
    // CreateTaskResult — a protocol error for a committed write.
    const f = await fixture();
    const head = headOf(f);
    const journalled = journalCount(f);
    const args = createArgs(f, { title: 'As a background task' });
    const reply = await rpc(f, {
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'ork_create', arguments: { graphId: f.graphId, ...args }, task: { ttl: 60_000 } },
    });
    expect(reply.json.result).toBeUndefined();
    expect(reply.json.error.code).toBe(-32603);
    expect(reply.json.error.message).toMatch(/task/i);
    expect([headOf(f), journalCount(f), journal(f, args.operationId)]).toEqual([head, journalled, null]);
    // The same call without `task` runs once.
    const real = await rpc(f, { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'ork_create', arguments: { graphId: f.graphId, ...args } } });
    expect(real.json.result.structuredContent.receipt.state).toBe('committed');
  });

  it('authentication and admission failures are protocol-correct HTTP errors carrying the service code', async () => {
    const f = await fixture({ limits: { requestBytes: 4096 } });
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'raw', version: '0' } } };
    for (const [label, reply] of [
      ['no credential', await rpc(f, init, null)],
      // Looking like MCP is not a credential.
      ['MCP-shaped', await rpc(f, init, null, { 'mcp-session-id': randomUUID(), 'mcp-protocol-version': LATEST_PROTOCOL_VERSION })],
      ['malformed', await rpc(f, init, 'not-a-key')],
      ['wrong scheme', await rpc(f, init, null, { authorization: `Basic ${f.writer.token}` })],
    ] as const) {
      expect([reply.status, reply.json.error.data.code, reply.headers.get('www-authenticate')], label).toEqual([401, 'ORK_UNAUTHENTICATED', 'Bearer realm="ork"']);
      expect(reply.json.id, label).toBeNull();
    }
    await f.admin('keys.revoke', { key: f.other.credentialId });
    expect((await rpc(f, init, f.other.token)).status).toBe(401);
    // Host and Origin, a query string, an unknown path, an oversized body.
    expect((await rpc(f, init, f.writer.token, { origin: 'null' })).json.error.data.code).toBe('ORK_SCOPE_DENIED');
    expect((await rpc(f, init, f.writer.token, { origin: 'https://evil.example' })).status).toBe(403);
    const query = await send(`${f.mcp.url}?token=${f.writer.token}`, { method: 'POST', headers: mcpHeaders(f.writer.token), body: JSON.stringify(init) });
    expect([query.status, query.json.error.data.code]).toEqual([400, 'ORK_BAD_REQUEST']);
    const elsewhere = await send(f.mcp.url.replace(MCP_PATH, '/v1/capabilities'), { headers: mcpHeaders(f.writer.token) });
    expect([elsewhere.status, elsewhere.json.error.data.code]).toEqual([404, 'ORK_NOT_FOUND']);
    const big = await rpc(f, { ...init, params: { ...init.params, padding: 'x'.repeat(5000) } });
    expect([big.status, big.json.error.data.code]).toEqual([413, 'ORK_LIMIT']);
    const ws = await send(f.mcp.url, { method: 'POST', headers: { ...mcpHeaders(f.writer.token), host: 'evil.example' }, body: JSON.stringify(init) });
    expect(ws.status).toBe(400);
  });
});

// ── 2. schemas and the tool catalogue ────────────────────────────────

describe.skipIf(!READY)('tool schemas derive from RemoteContract; only enabled operations are tools', () => {
  it('each tool is a served catalogue operation with the contract fields as its input and the envelope as its output', async () => {
    const f = await fixture();
    const client = await sdkClient(f);
    const { tools } = await client.listTools();
    const ajv = new AjvJsonSchemaValidator();
    for (const t of tools) {
      const name = SERVED_OPERATIONS.find((op) => mcpToolName(op) === t.name) as OperationName;
      expect(name, t.name).toBeDefined();
      expect(f.service.capabilities.operations).toContain(name);
      expect(t.description).toBe(OPERATIONS[name].doc);
      expect(t.inputSchema).toEqual(objectSchemaOf(mcpToolFields(name)));
      expect(t.outputSchema).toEqual(ENVELOPE_SCHEMA);
      expect(t.annotations?.readOnlyHint).toBe(OPERATIONS[name].tier === 'read');
      // Graph tools (and receipt lookup) take an explicit, required graph ID.
      const graphScoped = OPERATIONS[name].scope === 'graph' || name === 'operationStatus';
      expect((t.inputSchema.required ?? []).includes('graphId'), t.name).toBe(graphScoped);
      expect(t.inputSchema.additionalProperties, t.name).toBe(false);
      ajv.getValidator(t.inputSchema as never);
    }
    // Writes require their preconditions in the schema too.
    const setBody = tools.find((t) => t.name === 'ork_set_body')!;
    expect([...(setBody.inputSchema.required as string[])].sort()).toEqual(['body', 'expectBodyVersion', 'expectGeneration', 'graphId', 'nodeId', 'operationId']);
    const valid = ajv.getValidator(setBody.inputSchema as never);
    expect(valid({ graphId: f.graphId, ...setBodyArgs(f, '0'.repeat(26), 'x', bodyVersion('x')) }).valid).toBe(true);
    expect(valid({ graphId: f.graphId, ...setBodyArgs(f, '0'.repeat(26), 'x', bodyVersion('x')), path: '/etc/passwd' }).valid).toBe(false);
    expect(valid({ graphId: 'not-a-graph', ...setBodyArgs(f, '0'.repeat(26), 'x', bodyVersion('x')) }).valid).toBe(false);
  });

  it('unlisted names — unserved catalogue operations, administration, daemon RPC, execution, files and URLs — are protocol errors with no effect', async () => {
    const f = await fixture();
    const client = await sdkClient(f);
    const head = headOf(f);
    const journalled = journalCount(f);
    const names = [
      'ork_session_close', 'ork_tether', 'ork_context',
      'ork_keys_issue', 'ork_register', 'ork_activate', 'ork_rpc', 'daemon.request', 'ork_exec', 'ork_pty', 'ork_atc_launch',
      'ork_read_file', 'ork_fetch_url', 'create', 'setBody', 'ORK_CREATE', '../ork_create', '',
    ];
    for (const name of names) {
      await expect(client.callTool({ name, arguments: { graphId: f.graphId, ...createArgs(f) } }), name).rejects.toSatisfy(
        (err: unknown) => err instanceof McpError && err.code === -32602,
      );
    }
    expect([headOf(f), journalCount(f)]).toEqual([head, journalled]);
  });

  it('unknown fields, path and URL arguments refuse before any reservation; refs never resolve to paths', async () => {
    const f = await fixture();
    const nodeId = (await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) })).env.result.nodeId;
    const head = headOf(f);
    const journalled = journalCount(f);
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['ork_create', { graphId: f.graphId, ...createArgs(f), path: '/etc/passwd' }, 'ORK_BAD_REQUEST'],
      ['ork_create', { graphId: f.graphId, ...createArgs(f), url: 'https://example.invalid/' }, 'ORK_BAD_REQUEST'],
      ['ork_create', { graphId: f.graphId, ...createArgs(f), command: 'rm -rf /' }, 'ORK_BAD_REQUEST'],
      ['ork_set_body', { graphId: f.graphId, ...setBodyArgs(f, nodeId, 'x', bodyVersion('first draft')), file: 'nodes/x.md' }, 'ORK_BAD_REQUEST'],
      ['ork_create', { ...createArgs(f) }, 'ORK_VALIDATION'],
      ['ork_create', { graphId: `${f.graphId}/../..`, ...createArgs(f) }, 'ORK_VALIDATION'],
      ['ork_capabilities', { graphId: f.graphId }, 'ORK_BAD_REQUEST'],
      ['ork_list_graphs', { admin: true }, 'ORK_BAD_REQUEST'],
      ['ork_body', { graphId: f.graphId, nodeId: '../../etc/passwd' }, 'ORK_VALIDATION'],
      ['ork_resolve', { graphId: f.graphId, ref: '/etc/passwd' }, 'ORK_NOT_FOUND'],
      ['ork_operation_status', { graphId: f.graphId, operationId: '../../x' }, 'ORK_VALIDATION'],
    ];
    for (const [name, args, code] of cases) {
      const answer = await tool(f, name, args);
      expect([answer.isError, answer.env.error.code], `${name} ${JSON.stringify(Object.keys(args))}`).toEqual([true, code]);
      expect(JSON.stringify(answer.env)).not.toMatch(/etc\/passwd|example\.invalid|rm -rf/);
    }
    expect([headOf(f), journalCount(f)]).toEqual([head, journalled]);
  });

  it('the output schemas are derived from the contract: their property sets are exactly the contract fields', () => {
    expect(Object.keys((ENVELOPE_SCHEMA as any).properties).sort()).toEqual(Object.keys(ENVELOPE_FIELDS).sort());
    expect(Object.keys((RECEIPT_SCHEMA as any).properties).sort()).toEqual(Object.keys(RECEIPT_FIELDS).sort());
    expect((ENVELOPE_SCHEMA as any).required).toEqual(Object.entries(ENVELOPE_FIELDS).filter(([, f]) => f.required).map(([k]) => k));
    expect((RECEIPT_SCHEMA as any).required).toEqual(Object.entries(RECEIPT_FIELDS).filter(([, f]) => f.required).map(([k]) => k));
    // Narrowed only to what this service sends: its own codes, including the definitive ORK_INTERRUPTED.
    expect((ENVELOPE_SCHEMA as any).properties.error.properties.code.enum).toContain('ORK_INTERRUPTED');
    expect((ENVELOPE_SCHEMA as any).properties.receipt).toBe(RECEIPT_SCHEMA);
  });

  it('hosted MCP needs the OAuth carrier: the named-key carrier can never serve an external host', async () => {
    const f = await fixture();
    const base: McpIngressOptions = {
      serviceId: f.service.managed.serviceId,
      authorizer: f.service.authorizer,
      directory: f.service.directory,
      capabilities: f.service.capabilities,
      graphs: f.service.graphs,
      carrier: namedKeyCarrier(f.service.authorizer),
    };
    expect(() => startMcpIngress({ ...base, allowedHosts: ['ork.example.com'] })).toThrow(/OAuth/);
    expect(() => startMcpIngress({ ...base, hostname: '0.0.0.0' })).toThrow(/loopback/);
    expect(() => startMcpIngress({ ...base, allowedOrigins: ['null'] })).toThrow(/null origin/);
    // The production service serves no MCP endpoint on its HTTP ingress.
    const reply = await send(`${f.service.http.url}${MCP_PATH}`, { method: 'POST', headers: mcpHeaders(f.writer.token), body: '{}' });
    expect([reply.status, reply.json.error.code]).toEqual([404, 'ORK_NOT_FOUND']);
  });
});

// ── 3. one graph, two writers ────────────────────────────────────────

describe.skipIf(!READY)('HTTP and MCP writers share one lane, one journal and one outcome per operation ID', () => {
  it('writers on both transports racing from one body version: one winner, equivalent conflicts either way round', async () => {
    const f = await fixture();
    const nodeId = (await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) })).env.result.nodeId;
    const losers: any[] = [];
    for (const [first, second] of [['http', 'mcp'], ['mcp', 'http']] as const) {
      const base = (await tool(f, 'ork_body', { graphId: f.graphId, nodeId }, f.reader.token)).env.result.bodyVersion as string;
      const count = commitCount(f);
      const a = setBodyArgs(f, nodeId, `${first} wins`, base);
      const b = setBodyArgs(f, nodeId, `${second} loses`, base);
      const hold = holdAt(f, a.operationId);
      const run = (via: 'http' | 'mcp', args: ReturnType<typeof setBodyArgs>) =>
        via === 'http' ? viaHttp(f, 'setBody', args).then((r) => r.env) : tool(f, 'ork_set_body', { graphId: f.graphId, ...args }).then((r) => r.env);
      const winning = run(first, a);
      await hold.reached;
      // The second writer is reserved and queued behind the first, which is mid-lane, from the same version.
      const losing = run(second, b);
      await reserved(f, b.operationId);
      expect(journal(f, b.operationId)!.phase).toBe('reserved');
      hold.release();
      const [won, lost] = await Promise.all([winning, losing]);
      f.switches.beforeMutation = null;
      expect(won).toMatchObject({ ok: true, receipt: { state: 'committed', changed: true } });
      expect(lost).toMatchObject({
        ok: false,
        // The current text and version go to a currently authorized writer, so it can reconcile.
        error: { code: 'ORK_BODY_CONFLICT', details: { nodeId, body: `${first} wins`, bodyVersion: bodyVersion(`${first} wins`), expectBodyVersion: base } },
        receipt: { state: 'rejected', changed: false, errorCode: 'ORK_BODY_CONFLICT' },
      });
      expect(lost.revision).toBe(won.revision);
      expect(commitCount(f)).toBe(count + 1);
      losers.push(lost);
    }
    // The conflict an MCP writer gets is the one an HTTP writer gets, field for field.
    const [httpLost, mcpLost] = [comparable(losers[1]), comparable(losers[0])];
    expect(Object.keys(httpLost.error.details).sort()).toEqual(Object.keys(mcpLost.error.details).sort());
    expect([httpLost.error.code, httpLost.error.message, httpLost.receipt.state]).toEqual([mcpLost.error.code, mcpLost.error.message, mcpLost.receipt.state]);
  });

  it('sync is served on both transports alike: same tier, same refusals, same receipt and digest, no commit', async () => {
    const f = await fixture();
    await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) });
    const head = headOf(f);
    const count = commitCount(f);
    const syncArgs = (extra: Record<string, unknown> = {}) => ({ expectGeneration: f.generation, operationId: randomUUID(), ...extra });

    // The tool is a write: read-only keys are refused on both transports alike, before anything is reserved.
    const listed = (await (await sdkClient(f)).listTools()).tools.find((t) => t.name === 'ork_sync')!;
    expect(listed.annotations?.readOnlyHint).toBe(false);
    const journalled = journalCount(f);
    const readerHttp = (await viaHttp(f, 'sync', syncArgs(), f.reader.token)).env;
    const readerMcp = (await tool(f, 'ork_sync', { graphId: f.graphId, ...syncArgs() }, f.reader.token)).env;
    expect([readerHttp.error.code, readerHttp.receipt]).toEqual(['ORK_SCOPE_DENIED', undefined]);
    expect(readerMcp).toEqual(readerHttp);
    expect(journalCount(f)).toBe(journalled);

    // Neither transport lets a caller name a remote, ref, branch or force.
    for (const extra of [{ remote: 'file:///elsewhere' }, { ref: 'refs/heads/main' }, { branch: 'main' }, { force: true }]) {
      const viaH = (await viaHttp(f, 'sync', syncArgs(extra))).env;
      const viaM = (await tool(f, 'ork_sync', { graphId: f.graphId, ...syncArgs(extra) })).env;
      expect(['ORK_BAD_REQUEST', 'ORK_VALIDATION']).toContain(viaH.error.code);
      expect([viaM.error, viaH.receipt, viaM.receipt]).toEqual([viaH.error, undefined, undefined]);
    }

    // A writer's sync answers the same envelope either way: committed, unchanged, at the accepted head, obligations not upload.
    const h = (await viaHttp(f, 'sync', syncArgs())).env;
    const args = syncArgs({ revision: head });
    const m = (await tool(f, 'ork_sync', { graphId: f.graphId, ...args })).env;
    expect(m.receipt).toMatchObject({ state: 'committed', changed: false, revision: head, affectedIds: [] });
    expect(m.result).toMatchObject({ acceptedRevision: head, scheduledTarget: head, publication: { state: 'not-configured', upToDate: false } });
    expect(comparable(m)).toEqual(comparable(h));
    expect(journal(f, args.operationId)!.request_digest).toBe(requestDigest(f.graphId, 'sync', args));

    // One operation ID across transports: the HTTP retry returns the MCP receipt; a changed payload under it refuses on both.
    expect((await viaHttp(f, 'sync', args)).env.receipt).toEqual(m.receipt);
    const changedHttp = (await viaHttp(f, 'sync', { ...args, revision: undefined })).env;
    const changedMcp = (await tool(f, 'ork_sync', { graphId: f.graphId, expectGeneration: args.expectGeneration, operationId: args.operationId })).env;
    expect([changedHttp.error.code, changedMcp.error.code]).toEqual(['ORK_OPERATION_ID_REUSED', 'ORK_OPERATION_ID_REUSED']);
    expect((await tool(f, 'ork_operation_status', { graphId: f.graphId, operationId: args.operationId }, f.reader.token)).env.result.receipt).toEqual(m.receipt);
    expect([headOf(f), commitCount(f)]).toEqual([head, count]);
  });

  it('publicationStatus is a read on both transports alike: read-only keys see it, and it records nothing (owner ruling D3)', async () => {
    const f = await fixture();
    await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) });
    const head = headOf(f);
    const count = commitCount(f);
    const journalled = journalCount(f);
    const listed = (await (await sdkClient(f)).listTools()).tools.find((t) => t.name === 'ork_publication_status')!;
    expect(listed.annotations?.readOnlyHint).toBe(true);
    const h = (await viaHttp(f, 'publicationStatus', {}, f.reader.token)).env;
    const m = (await tool(f, 'ork_publication_status', { graphId: f.graphId }, f.reader.token)).env;
    expect(h).toMatchObject({ ok: true, graphId: f.graphId, revision: head });
    expect(h.receipt).toBeUndefined();
    expect(h.result).toMatchObject({ acceptedRevision: head, publication: { state: 'not-configured', upToDate: false } });
    expect(Object.keys(h.result).sort()).toEqual(['acceptedRevision', 'publication', 'recovery']);
    // The recovery half is health only, on both transports: no private target, checkpoint ID or commit.
    for (const env of [h, m]) {
      expect(Object.keys(env.result.recovery).every((k: string) => ['state', 'upToDate', 'failures', 'reason', 'retryAt', 'lastAttemptAt', 'lastRecoverable'].includes(k))).toBe(true);
      expect(env.result.recovery).not.toHaveProperty('target');
      expect(env.result.recovery).not.toHaveProperty('inFlight');
    }
    expect(m).toEqual(h);
    // Nothing reserved, nothing committed, no catch-up requested: it is not `sync`.
    expect([journalCount(f), headOf(f), commitCount(f)]).toEqual([journalled, head, count]);
    // Strict like every read: unknown arguments refuse; a stale expected generation refreshes.
    // A key the contract does not know refuses; a write's field it does know is not accepted on a read.
    expect((await viaHttp(f, 'publicationStatus', { force: true }, f.reader.token)).env.error.code).toBe('ORK_BAD_REQUEST');
    expect((await viaHttp(f, 'publicationStatus', { operationId: randomUUID() }, f.reader.token)).env.error.code).toBe('ORK_VALIDATION');
    expect((await viaHttp(f, 'publicationStatus', { expectGeneration: 'not-the-generation' }, f.reader.token)).env.error.code).toBe('ORK_STALE_GENERATION');
  });

  it('one operation ID crosses adapters: a retry on the other transport returns the outcome, never a second mutation', async () => {
    const f = await fixture();
    // Created over HTTP, retried over MCP — graphId is the route on one and an argument on the other, never part of the digest.
    const args = createArgs(f, { title: 'Cross transport' });
    const first = (await viaHttp(f, 'create', args)).env;
    const count = commitCount(f);
    const again = (await tool(f, 'ork_create', { graphId: f.graphId, ...args })).env;
    expect(again.receipt).toEqual(first.receipt);
    expect(again.result.nodeId).toBe(first.result.nodeId);
    expect(commitCount(f)).toBe(count);
    expect(journal(f, args.operationId)!.request_digest).toBe(requestDigest(f.graphId, 'create', args));

    // Saved over MCP, retried over HTTP.
    const save = setBodyArgs(f, first.result.nodeId, 'saved once', bodyVersion('first draft'));
    const saved = (await tool(f, 'ork_set_body', { graphId: f.graphId, ...save })).env;
    const replay = (await viaHttp(f, 'setBody', save)).env;
    expect(replay.receipt).toEqual(saved.receipt);
    expect(commitCount(f)).toBe(count + 1);

    // A changed payload, or another actor, under the same ID refuses on both transports alike.
    const changedHttp = (await viaHttp(f, 'setBody', { ...save, body: 'different' })).env;
    const changedMcp = (await tool(f, 'ork_set_body', { graphId: f.graphId, ...save, body: 'different' })).env;
    const actorHttp = (await viaHttp(f, 'setBody', save, f.other.token)).env;
    const actorMcp = (await tool(f, 'ork_set_body', { graphId: f.graphId, ...save }, f.other.token)).env;
    for (const env of [changedHttp, changedMcp, actorHttp, actorMcp]) expect(env.error.code).toBe('ORK_OPERATION_ID_REUSED');
    expect(changedMcp).toEqual(changedHttp);
    expect(actorMcp).toEqual(actorHttp);
    expect(commitCount(f)).toBe(count + 1);

    // The same ID in flight on both transports at once: one reservation, one commit, one answer.
    const both = setBodyArgs(f, first.result.nodeId, 'raced by id', bodyVersion('saved once'));
    const hold = holdAt(f, both.operationId);
    const viaH = viaHttp(f, 'setBody', both);
    await hold.reached;
    // The MCP duplicate joins the HTTP write while it is still held mid-lane.
    const joined = dispatchedFor(f, both.operationId);
    const viaM = tool(f, 'ork_set_body', { graphId: f.graphId, ...both });
    await joined;
    hold.release();
    const [h, m] = await Promise.all([viaH, viaM]);
    f.switches.beforeMutation = null;
    expect(m.env.receipt).toEqual(h.env.receipt);
    expect(h.env.receipt.state).toBe('committed');
    expect(commitCount(f)).toBe(count + 2);
    // Any currently authorized reader sees the receipt on either transport, and it is one receipt.
    const readM = (await tool(f, 'ork_operation_status', { graphId: f.graphId, operationId: both.operationId }, f.reader.token)).env;
    expect(readM.result).toEqual((await receiptViaHttp(f, both.operationId)).result);
  });
});

// ── 4. the same service errors ───────────────────────────────────────

describe.skipIf(!READY)('service errors are equivalent on both transports', () => {
  it('stale generation, wrong tier, frozen record, invalid arguments, preconditions, limits and app-authored create', async () => {
    const f = await fixture();
    const nodeId = (await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) })).env.result.nodeId;
    const ruled = (await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f, { type: 'decision', title: 'Settled', status: 'ruled' }) })).env.result.nodeId;
    const v1 = bodyVersion('first draft');
    const head = headOf(f);
    const count = commitCount(f);
    const scenarios: Array<{ label: string; name: OperationName; args: () => Record<string, unknown>; token?: string; code: string; status: number }> = [
      { label: 'stale generation (write)', name: 'setBody', args: () => ({ ...setBodyArgs(f, nodeId, 'x', v1), expectGeneration: 'f'.repeat(64) }), code: 'ORK_STALE_GENERATION', status: 409 },
      { label: 'stale generation (read)', name: 'body', args: () => ({ nodeId, expectGeneration: 'f'.repeat(64) }), code: 'ORK_STALE_GENERATION', status: 409 },
      { label: 'stale body version', name: 'setBody', args: () => setBodyArgs(f, nodeId, 'x', bodyVersion('old')), code: 'ORK_BODY_CONFLICT', status: 409 },
      { label: 'wrong tier', name: 'create', args: () => createArgs(f), token: f.reader.token, code: 'ORK_SCOPE_DENIED', status: 403 },
      { label: 'wrong tier, bad args', name: 'setBody', args: () => ({ nonsense: true }), token: f.reader.token, code: 'ORK_SCOPE_DENIED', status: 403 },
      { label: 'frozen record', name: 'setBody', args: () => setBodyArgs(f, ruled, 'rewrite history', bodyVersion('first draft')), code: 'ORK_FROZEN', status: 409 },
      { label: 'missing precondition', name: 'setBody', args: () => { const { expectBodyVersion: _v, ...rest } = setBodyArgs(f, nodeId, 'x', v1); return rest; }, code: 'ORK_PRECONDITION_REQUIRED', status: 428 },
      { label: 'missing generation', name: 'create', args: () => { const { expectGeneration: _g, ...rest } = createArgs(f); return rest; }, code: 'ORK_PRECONDITION_REQUIRED', status: 428 },
      { label: 'invalid argument', name: 'setBody', args: () => ({ ...setBodyArgs(f, nodeId, 'x', v1), body: 42 }), code: 'ORK_VALIDATION', status: 400 },
      { label: 'invalid operation ID', name: 'create', args: () => ({ ...createArgs(f), operationId: 'short' }), code: 'ORK_VALIDATION', status: 400 },
      { label: 'unknown field', name: 'create', args: () => ({ ...createArgs(f), sneaky: 1 }), code: 'ORK_BAD_REQUEST', status: 400 },
      { label: 'app-authored create', name: 'create', args: () => createArgs(f, { type: 'session', title: 'A forged closeout' }), code: 'ORK_VALIDATION', status: 400 },
      { label: 'no such node', name: 'body', args: () => ({ nodeId: '0'.repeat(26) }), code: 'ORK_NOT_FOUND', status: 404 },
      { label: 'ambiguous ref', name: 'resolve', args: () => ({ ref: '0' }), code: 'ORK_AMBIGUOUS', status: 400 },
    ];
    for (const s of scenarios) {
      const h = await viaHttp(f, s.name, s.args(), s.token);
      const m = await tool(f, mcpToolName(s.name), { graphId: f.graphId, ...s.args() }, s.token);
      expect([h.status, h.env.error?.code], s.label).toEqual([s.status, s.code]);
      expect(m.isError, s.label).toBe(true);
      expect(comparable(m.env), s.label).toEqual(comparable(h.env));
    }
    expect([headOf(f), commitCount(f)]).toEqual([head, count]);

    // Size limits refuse before anything is read: HTTP's envelope, MCP's protocol error, the same code.
    const big = { ...createArgs(f), body: 'x'.repeat(1024 * 1024 + 1) };
    const hBig = await viaHttp(f, 'create', big);
    const mBig = await rpc(f, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ork_create', arguments: { graphId: f.graphId, ...big } } });
    expect([hBig.status, hBig.env.error.code]).toEqual([413, 'ORK_LIMIT']);
    expect([mBig.status, mBig.json.error.data.code]).toEqual([413, 'ORK_LIMIT']);
    expect(journal(f, big.operationId)).toBeNull();
  });

  it('admission limits and a suspended graph answer the same codes, and suspended content is never delivered', async () => {
    const f = await fixture({ limits: { maxInFlightPerPrincipal: 1 } });
    const nodeId = (await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) })).env.result.nodeId;
    // One write held mid-lane holds the writer's single MCP admission.
    const held = setBodyArgs(f, nodeId, 'held', bodyVersion('first draft'));
    const hold = holdAt(f, held.operationId);
    const pending = tool(f, 'ork_set_body', { graphId: f.graphId, ...held });
    await hold.reached;
    const busy = await rpc(f, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ork_body', arguments: { graphId: f.graphId, nodeId } } });
    expect([busy.status, busy.json.error.data.code]).toEqual([429, 'ORK_LIMIT']);
    hold.release();
    expect((await pending).env.receipt.state).toBe('committed');
    f.switches.beforeMutation = null;

    await f.service.suspendGraph(f.graphId);
    for (const [name, args] of [
      ['body', { nodeId }],
      ['setBody', setBodyArgs(f, nodeId, 'y', bodyVersion('held'))],
    ] as const) {
      const h = await viaHttp(f, name, args);
      const m = await tool(f, mcpToolName(name), { graphId: f.graphId, ...args });
      expect([h.status, h.env.error.code]).toEqual([423, 'ORK_GRAPH_SUSPENDED']);
      expect(comparable(m.env)).toEqual(comparable(h.env));
      expect(JSON.stringify(m.env)).not.toContain('held');
    }
    const receipt = await tool(f, 'ork_operation_status', { graphId: f.graphId, operationId: held.operationId }, f.reader.token);
    expect(receipt.env).toEqual(await receiptViaHttp(f, held.operationId));
    expect(receipt.env.error.code).toBe('ORK_GRAPH_SUSPENDED');
    // Discovery still lists it, with a safe reason only.
    expect((await tool(f, 'ork_list_graphs', {}, f.reader.token)).env.result.graphs).toEqual([
      { graphId: f.graphId, displayName: 'acme/plans', availability: 'unavailable', reason: 'suspended' },
    ]);
  });

  it('receipt outcomes — committed, rejected, missing and a live held unknown — read the same on both transports', async () => {
    const f = await fixture();
    const created = await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) });
    const nodeId = created.env.result.nodeId;
    const rejected = setBodyArgs(f, nodeId, 'x', bodyVersion('stale'));
    await viaHttp(f, 'setBody', rejected);
    for (const id of [created.env.receipt.operationId, rejected.operationId, randomUUID()]) {
      const m = await tool(f, 'ork_operation_status', { graphId: f.graphId, operationId: id }, f.reader.token);
      expect(m.env).toEqual(await receiptViaHttp(f, id));
    }
    // An uncertain commit over MCP is held unknown with its stable ID, while the service runs; reconciliation belongs to recovery.
    const uncertain = setBodyArgs(f, nodeId, 'did it land?', bodyVersion('first draft'));
    f.switches.outcome = (_id, o) =>
      o.outcome === 'committed' ? { outcome: 'uncertain', error: new GraphRefusal('fixture', 'ORK_RECOVERY_REQUIRED'), parentRevision: o.parentRevision, observedRevision: null } : o;
    const held = await tool(f, 'ork_set_body', { graphId: f.graphId, ...uncertain });
    f.switches.outcome = null;
    expect(held.env).toMatchObject({
      ok: false,
      error: { code: 'ORK_RECOVERY_REQUIRED' },
      receipt: { operationId: uncertain.operationId, state: 'unknown', errorCode: 'ORK_RECOVERY_REQUIRED' },
    });
    expect(held.env.receipt.changed).toBeUndefined();
    const count = commitCount(f);
    // The same ID on either transport returns the held outcome; it is never retried as a new mutation.
    const replayHttp = (await viaHttp(f, 'setBody', uncertain)).env;
    const replayMcp = (await tool(f, 'ork_set_body', { graphId: f.graphId, ...uncertain })).env;
    expect(replayMcp).toEqual(replayHttp);
    expect(replayMcp.receipt.state).toBe('unknown');
    const statusM = await tool(f, 'ork_operation_status', { graphId: f.graphId, operationId: uncertain.operationId }, f.other.token);
    expect(statusM.env).toEqual(await receiptViaHttp(f, uncertain.operationId, f.other.token));
    expect(statusM.env.result.receipt.state).toBe('unknown');
    // Writes stay closed on both transports; reads continue.
    const h = await viaHttp(f, 'create', createArgs(f));
    const m = await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) });
    expect([h.status, h.env.error.code]).toEqual([503, 'ORK_RECOVERY_REQUIRED']);
    expect(comparable(m.env)).toEqual(comparable(h.env));
    expect((await tool(f, 'ork_body', { graphId: f.graphId, nodeId }, f.reader.token)).env.ok).toBe(true);
    expect(commitCount(f)).toBe(count);
  });
});

// ── 5–6. the carrier boundary and what is logged ─────────────────────

describe.skipIf(!READY)('a definitive interrupted outcome is ORK_INTERRUPTED (409) on both transports', () => {
  it('an identical retry after restart proved interrupted-before-commit answers 409 with the unchanged rejected receipt and no mutation', async () => {
    const f = await fixture();
    const nodeId = (await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f) })).env.result.nodeId;
    const head = headOf(f);
    // A no-op the store could not confirm: nothing committed, nothing known durably — held unknown until restart.
    f.switches.outcome = (_id, o) =>
      o.outcome === 'noop' ? { outcome: 'uncertain', error: new GraphRefusal('fixture', 'ORK_RECOVERY_REQUIRED'), parentRevision: head, observedRevision: head } : o;
    const request = setBodyArgs(f, nodeId, 'first draft', bodyVersion('first draft'));
    expect((await tool(f, 'ork_set_body', { graphId: f.graphId, ...request })).env.receipt.state).toBe('unknown');
    f.switches.outcome = null;
    const g = await f.restart();
    const receiptBefore = journal(g, request.operationId);
    expect(receiptBefore).toMatchObject({ phase: 'rejected', error_code: 'ORK_INTERRUPTED' });
    const count = commitCount(g);
    const journalled = journalCount(g);

    const h = await viaHttp(g, 'setBody', request);
    const m = await tool(g, 'ork_set_body', { graphId: g.graphId, ...request });
    expect([h.status, h.env.error.code]).toEqual([409, 'ORK_INTERRUPTED']);
    expect(h.env.error.message).toBe('the operation was interrupted before it committed; nothing was written');
    expect(h.env.error.details).toEqual({ reason: 'interrupted-before-commit' });
    expect(h.env.receipt).toEqual({ operationId: request.operationId, graphId: g.graphId, generation: g.generation, state: 'rejected', changed: false, affectedIds: [], revision: head, errorCode: 'ORK_INTERRUPTED' });
    expect(m.isError).toBe(true);
    expect(m.env).toEqual(h.env);
    // Receipt lookup agrees, and nothing moved: same receipt row, no commit, no new journal row.
    const looked = await tool(g, 'ork_operation_status', { graphId: g.graphId, operationId: request.operationId }, g.reader.token);
    expect(looked.env).toEqual(await receiptViaHttp(g, request.operationId));
    expect(looked.env.result.receipt).toEqual(h.env.receipt);
    expect([commitCount(g), journalCount(g), headOf(g)]).toEqual([count, journalled, head]);
    expect(journal(g, request.operationId)).toEqual(receiptBefore);
  });
});

describe.skipIf(!READY)('a validated principal from its carrier, and nothing sensitive in logs', () => {
  it('a carrier cannot mint access: a forged, revoked or narrowed principal is refused by the shared authorizer', async () => {
    const f = await fixture();
    const real = f.service.authorizer.authenticate(f.reader.token);
    const forged: PrincipalCarrier = { kind: 'forged', hosted: false, authenticate: () => ({ ...real, tier: 'read-write' }) };
    const invented: PrincipalCarrier = { kind: 'forged', hosted: false, authenticate: () => ({ actorId: 'nobody', credentialId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', name: 'x', tier: 'read-write' }) };
    for (const carrier of [forged, invented]) {
      const m = startMcpIngress({
        serviceId: f.service.managed.serviceId,
        authorizer: f.service.authorizer,
        directory: f.service.directory,
        capabilities: f.service.capabilities,
        graphs: f.service.graphs,
        carrier,
      });
      ingresses.push(m);
      const reply = await send(m.url, {
        method: 'POST',
        headers: mcpHeaders(null),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ork_create', arguments: { graphId: f.graphId, ...createArgs(f) } } }),
      });
      expect([reply.status, reply.json.error.data.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
      await m.stop();
    }
    expect(journalCount(f)).toBe(0);
  });

  it('access is rechecked before delivery: a key revoked while its answer was prepared gets a refusal, not the data', async () => {
    const f = await fixture();
    const nodeId = (await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f, { body: 'secret plan text' }) })).env.result.nodeId;
    const victim = (await f.admin('keys.issue', { name: 'leaving', tier: 'read-write' })) as IssuedKey;
    f.switches.beforeRespond = async () => {
      f.switches.beforeRespond = null;
      await f.admin('keys.revoke', { key: victim.credentialId });
    };
    const read = await tool(f, 'ork_body', { graphId: f.graphId, nodeId }, victim.token);
    expect([read.isError, read.env.error.code]).toEqual([true, 'ORK_UNAUTHENTICATED']);
    expect(JSON.stringify(read.env)).not.toContain('secret plan text');
    // A write that crossed its cutoff stays committed; only its delivery is refused.
    const victim2 = (await f.admin('keys.issue', { name: 'leaving-too', tier: 'read-write' })) as IssuedKey;
    const save = setBodyArgs(f, nodeId, 'last words', bodyVersion('secret plan text'));
    f.switches.beforeRespond = async () => {
      f.switches.beforeRespond = null;
      await f.admin('keys.revoke', { key: victim2.credentialId });
    };
    const write = await tool(f, 'ork_set_body', { graphId: f.graphId, ...save }, victim2.token);
    expect(write.env.error.code).toBe('ORK_UNAUTHENTICATED');
    expect(write.env.receipt).toBeUndefined();
    expect((await tool(f, 'ork_operation_status', { graphId: f.graphId, operationId: save.operationId }, f.reader.token)).env.result.receipt.state).toBe('committed');
  });

  it('logs carry route, method labels, listed tool names, codes and credential IDs — never a body, argument, token or untrusted text', async () => {
    const f = await fixture();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => {
      const original = console[level];
      const seen: string[] = [];
      console[level] = (...args: unknown[]) => {
        seen.push(args.map(String).join(' '));
      };
      return { level, original, seen };
    });
    try {
      const SECRET_BODY = 'BODY-MARKER-7f3a';
      const created = await tool(f, 'ork_create', { graphId: f.graphId, ...createArgs(f, { body: SECRET_BODY, title: 'TITLE-MARKER-9c1d' }) });
      await tool(f, 'ork_set_body', { graphId: f.graphId, ...setBodyArgs(f, created.env.result.nodeId, `${SECRET_BODY}-2`, bodyVersion('stale')) });
      await rpc(f, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'EVIL-TOOL-MARKER', arguments: { x: SECRET_BODY } } });
      await rpc(f, { jsonrpc: '2.0', id: 2, method: 'EVIL-METHOD-MARKER', params: {} });
      await rpc(f, { jsonrpc: '2.0', method: 'tools/call', params: { name: 'ork_create', arguments: { body: SECRET_BODY } } });
      await rpc(f, '{"EVIL-JSON-MARKER', f.writer.token);
      await rpc(f, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, `${f.writer.token}x`);
      await rpc(f, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, f.writer.token, { origin: 'https://EVIL-ORIGIN-MARKER.example' });
      await rpc(f, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, f.writer.token, { 'mcp-protocol-version': 'EVIL-VERSION-MARKER' });
      await viaHttp(f, 'create', createArgs(f, { body: SECRET_BODY }));
      const text = JSON.stringify([f.mcpLog, f.httpLog]) + spies.flatMap((s) => s.seen).join('\n');
      for (const marker of [SECRET_BODY, 'TITLE-MARKER', 'EVIL-', f.writer.token, f.writer.token.split('.')[2]!, f.home, 'Bearer']) {
        expect(text, marker).not.toContain(marker);
      }
      // An unauthenticated or refused request's body is never read, so it has no method label.
      expect(f.mcpLog.map((r) => r.rpc)).toEqual(['tools/call', 'tools/call', 'tools/call', 'other', 'notification', undefined, undefined, undefined, 'tools/list']);
      expect(f.mcpLog.map((r) => r.tool)).toEqual(['ork_create', 'ork_set_body', undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
      expect(f.mcpLog.map((r) => r.code)).toEqual([undefined, 'ORK_BODY_CONFLICT', undefined, undefined, undefined, undefined, 'ORK_UNAUTHENTICATED', 'ORK_SCOPE_DENIED', undefined]);
      // A refusal before the path is matched (here, the origin) logs `unmatched`, never the path it named.
      expect(f.mcpLog.map((r) => r.route)).toEqual([MCP_PATH, MCP_PATH, MCP_PATH, MCP_PATH, MCP_PATH, MCP_PATH, MCP_PATH, 'unmatched', MCP_PATH]);
      expect(f.mcpLog[0]!.credentialId).toBe(f.writer.credentialId);
    } finally {
      for (const s of spies) console[s.level] = s.original;
    }
  });
});

describe('served string patterns mean the same to a searching and a whole-string client', () => {
  /** Every `pattern` in every served tool's input schema. */
  const patternsOf = (schema: unknown, out: string[] = []): string[] => {
    if (Array.isArray(schema)) for (const s of schema) patternsOf(s, out);
    else if (schema !== null && typeof schema === 'object') {
      for (const [k, v] of Object.entries(schema)) {
        if (k === 'pattern' && typeof v === 'string') out.push(v);
        else patternsOf(v, out);
      }
    }
    return out;
  };
  const served = [...new Set(SERVED_OPERATIONS.flatMap((op) => patternsOf(objectSchemaOf(mcpToolFields(op)))))];

  it('every served pattern is anchored, the non-blank one included', () => {
    expect(served).toContain(NONBLANK_PATTERN);
    for (const p of served) expect(p.startsWith('^') && p.endsWith('$'), p).toBe(true);
  });

  it('non-blank accepts exactly what the contract accepts, under both interpretations', () => {
    const search = new RegExp(NONBLANK_PATTERN);
    const whole = new RegExp(`^(?:${NONBLANK_PATTERN})$`);
    const samples = ['', ' ', '\t', ' \n\t \r\n', 'x', 'draft', 'Disposable MCP acceptance test', '  leading and trailing  ', 'multi\nline\nbody\n', '\n\nx', 'x\n\n'];
    for (const s of samples) {
      const nonblank = s.trim() !== '';
      expect(search.test(s), JSON.stringify(s)).toBe(nonblank);
      expect(whole.test(s), JSON.stringify(s)).toBe(nonblank);
    }
  });

  it('a create with a real title and status validates against the served schema', () => {
    const create = SERVED_OPERATIONS.find((op) => mcpToolName(op) === 'ork_create')!;
    const validate = new AjvJsonSchemaValidator().getValidator(objectSchemaOf(mcpToolFields(create)) as never);
    const base = {
      graphId: '01M4AD8CBWEK3XARFTZ76F23XM',
      expectGeneration: '75e3b7764326ad073a1a3384fca977bc2a608e81cd3d87fe1334e22d3a946bf9',
      operationId: '0644e6bb-43db-4a36-9117-8c654da3c681',
      type: 'doc',
    };
    expect(validate({ ...base, title: 'Disposable MCP acceptance test', status: 'draft' }).valid).toBe(true);
    expect(validate({ ...base, title: '   ', status: 'draft' }).valid).toBe(false);
  });
});
