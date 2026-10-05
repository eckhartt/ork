import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { CLOSEOUT_MIN_CHARS, parseNodeFile, parseOperationMarker, serviceHostPath } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { ABSENT_OBJECT_VERSION, RemoteClient, RemoteError, negotiate, parseCapabilities, parseEnvelope, type RemoteFetch } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  SERVED_OPERATIONS,
  namedKeyCarrier,
  startApiService,
  startMcpIngress,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
  type IssuedKey,
  type McpIngress,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Coordinate claims and create immutable closeouts remotely (ticket
 * `01M44WR77D`, specification `01M44SZ5ZZ` §4–§6, §12): claim inspection,
 * acquisition, conditional release, force-release of the inspected claim and
 * the sanctioned session close-out, through both transports.
 *
 * Real things throughout, as in the HTTP and MCP suites: managed homes with
 * protected SQLite metadata and witness, the native supervised runner and
 * Git, a registered and activated disposable graph (the GitHub App is the
 * in-memory `FakeGitHub`), real named keys issued over the private socket,
 * the service's own loopback HTTP ingress and a disposable MCP ingress with
 * the named-key carrier over the same GraphService. Every graph, key and home
 * is a fixture; nothing here touches a real graph, claim or session.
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

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-claims-'));
});

afterAll(async () => {
  for (const m of ingresses) await m.stop().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

interface Fixture {
  home: string;
  options: ApiServiceOptions;
  service: ApiService;
  mcp: McpIngress;
  graphId: string;
  generation: string;
  writer: IssuedKey;
  reader: IssuedKey;
  other: IssuedKey;
  /** A feature created through the service, to claim. */
  nodeId: string;
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<unknown>;
}

function mcpOver(service: ApiService): McpIngress {
  const mcp = startMcpIngress({
    serviceId: service.managed.serviceId,
    authorizer: service.authorizer,
    directory: service.directory,
    capabilities: service.capabilities,
    graphs: service.graphs,
    carrier: namedKeyCarrier(service.authorizer),
  });
  ingresses.push(mcp);
  return mcp;
}

async function fixture(): Promise<Fixture> {
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  const options: ApiServiceOptions = { ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, github: gh, reconcileIntervalMs: 0 };
  const { service, diagnosis } = await startApiService(options);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  const reg = await service!.registry.register(ADMIN, { repository: 'acme/plans' });
  const act = await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);
  const writer = (await admin('keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin('keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const other = (await admin('keys.issue', { name: 'other-writer', tier: 'read-write' })) as IssuedKey;
  const f: Fixture = {
    home: roots.home,
    options,
    service: service!,
    mcp: mcpOver(service!),
    graphId: reg.registration.graphId,
    generation: act.generation,
    writer,
    reader,
    other,
    nodeId: '',
    admin,
  };
  const made = await http(f, 'create', { ...writeArgs(f), type: 'feature', title: 'Claimable plan', body: 'the plan' });
  expect(made.env.ok, JSON.stringify(made.env)).toBe(true);
  f.nodeId = made.env.result.nodeId;
  return f;
}

/** Stop the service and its MCP ingress, then start both over the same homes. */
async function restart(f: Fixture): Promise<Fixture> {
  await f.mcp.stop();
  await f.service.stop();
  const again = await startApiService(f.options);
  expect(again.service, JSON.stringify(again.diagnosis.reasons)).not.toBeNull();
  running.push(again.service!);
  return { ...f, service: again.service!, mcp: mcpOver(again.service!) };
}

// ── speaking to both transports ──────────────────────────────────────

const writeArgs = (f: Fixture, operationId = randomUUID()) => ({ expectGeneration: f.generation, operationId });

async function send(url: string, init: RequestInit): Promise<{ status: number; json: any }> {
  const res = await fetch(url, init);
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

/** One operation through the service's HTTP ingress. Every answer is a strict envelope. */
async function http(f: Fixture, name: string, body: Record<string, unknown>, token = f.writer.token): Promise<{ status: number; env: any }> {
  const reply = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (reply.status !== 401) parseEnvelope(reply.json, 'strict');
  return { status: reply.status, env: reply.json };
}

let rpcId = 0;
/** The same operation as an MCP `tools/call`; the structured content is the same strict envelope. */
async function mcp(f: Fixture, name: string, args: Record<string, unknown>, token = f.writer.token): Promise<{ isError: boolean; env: any }> {
  const reply = await send(f.mcp.url, {
    method: 'POST',
    headers: { accept: ACCEPT, 'content-type': 'application/json', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION, authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/call', params: { name, arguments: { graphId: f.graphId, ...args } } }),
  });
  const result = reply.json.result;
  parseEnvelope(result.structuredContent, 'strict');
  return { isError: result.isError === true, env: result.structuredContent };
}

async function receipt(f: Fixture, operationId: string, token = f.reader.token): Promise<any> {
  const reply = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${operationId}`, { headers: { authorization: `Bearer ${token}` } });
  return reply.json;
}

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const repoOf = (f: Fixture): string => join(f.home, 'graphs', f.graphId, 'repo');
const headOf = (f: Fixture): string => git(repoOf(f), 'rev-parse', 'refs/heads/orchestrator');
const commitCount = (f: Fixture): number => Number(git(repoOf(f), 'rev-list', '--count', 'refs/heads/orchestrator'));
const audits = (f: Fixture, operationId: string): Array<Record<string, any>> =>
  f.service.managed.metadata.read((db) =>
    db.query("select action, outcome, actor_id, error_code, detail from audit_event where detail like ? order by position").all(`%${operationId}%`),
  ) as Array<Record<string, any>>;

/** RemoteClient over the service's real HTTP ingress: an `https://` origin carried to the loopback listener, nothing else changed. */
const ORIGIN = 'https://ork.fixture.invalid';
function remoteClient(f: Fixture, token = f.writer.token): RemoteClient {
  const toLoopback: RemoteFetch = async (url, init) => {
    if (!url.startsWith(`${ORIGIN}/`)) throw new Error(`the fixture only carries ${ORIGIN}`);
    return fetch(`${f.service.http.url}${url.slice(ORIGIN.length)}`, init);
  };
  return new RemoteClient({ origin: ORIGIN, serviceId: f.service.managed.serviceId, credential: async () => token, fetch: toLoopback });
}

const SUMMARY = '## What changed\n- Claimed, built and reviewed the fixture slice end to end.\n## Open questions\n- none';

// ── the suite ─────────────────────────────────────────────────────────

describe.skipIf(!READY)('claims and close-outs over HTTP and MCP', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  });

  it('serves and advertises exactly the claim and close-out operations, as MCP tools too', async () => {
    for (const name of ['claimInfo', 'claim', 'release', 'forceRelease', 'closeout']) expect(SERVED_OPERATIONS).toContain(name);
    const caps = await send(`${f.service.http.url}/v1/capabilities`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    expect(caps.json.result.operations).toEqual(expect.arrayContaining(['claimInfo', 'claim', 'release', 'forceRelease', 'closeout']));
    // Still not served by this slice: generic metadata writes, status moves and anything execution-shaped.
    for (const name of ['setMeta', 'setStatus', 'setTitle', 'retype']) expect(SERVED_OPERATIONS).not.toContain(name);
    const listed = await send(f.mcp.url, {
      method: 'POST',
      headers: { accept: ACCEPT, 'content-type': 'application/json', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION, authorization: `Bearer ${f.reader.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const tools = (listed.json.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['ork_claim_info', 'ork_claim', 'ork_release', 'ork_force_release', 'ork_closeout']));
    expect(tools.filter((t) => /tether|session|pty|agent|shell|atc/.test(t))).toEqual([]);
  });

  it('RemoteClient negotiates every claim and close-out operation, including force-release\'s object-v1 precondition, and round-trips them', async () => {
    const client = remoteClient(f);
    const caps = parseCapabilities(await client.capabilities(), 'strict');
    // Every precondition family a served operation names is advertised: force-release compares an object-v1 claim version.
    expect(caps.preconditions).toEqual(['body-v1', 'object-v1']);
    for (const name of ['claimInfo', 'claim', 'release', 'forceRelease', 'closeout'] as const) {
      expect(negotiate(caps, { operations: [name] }), name).toMatchObject({ ok: true });
    }
    // The regression: a service advertising body-v1 alone is refused force-release before anything is sent.
    expect(negotiate({ ...caps, preconditions: ['body-v1'] }, { operations: ['forceRelease'] })).toMatchObject({
      ok: false,
      error: { code: 'ORK_CAPABILITY_UNSUPPORTED', details: { missing: { preconditions: ['object-v1'] } } },
    });

    const node = (await client.write<{ nodeId: string }>(f.graphId, 'create', { ...writeArgs(f), type: 'feature', title: 'Remote client claim' })).result.nodeId;
    const held = await client.write<{ owner: string; token: string }>(f.graphId, 'claim', { ...writeArgs(f), nodeId: node, owner: 'remote-client' });
    expect(held.result.owner).toBe('remote-client');
    const inspected = await client.read<{ claim: { owner: string; token: string }; claimVersion: string }>(f.graphId, 'claimInfo', { nodeId: node });
    expect(inspected.result.claim).toEqual({ owner: 'remote-client', token: held.result.token });
    // A stale inspection is a definite refusal through the client, with nothing written.
    const head = headOf(f);
    const stale = await client.write(f.graphId, 'forceRelease', { ...writeArgs(f), nodeId: node, expectClaimVersion: ABSENT_OBJECT_VERSION }).catch((err) => err);
    expect(stale).toBeInstanceOf(RemoteError);
    expect(stale).toMatchObject({ code: 'ORK_OBJECT_CONFLICT', outcome: 'rejected' });
    expect(headOf(f)).toBe(head);
    const forced = await client.write<{ forced: boolean; claimVersion: string }>(f.graphId, 'forceRelease', {
      ...writeArgs(f),
      nodeId: node,
      expectClaimVersion: inspected.result.claimVersion,
    });
    expect(forced.result).toMatchObject({ forced: true, claimVersion: ABSENT_OBJECT_VERSION });
    expect(forced.receipt).toMatchObject({ state: 'committed', changed: true, affectedIds: [node] });
    expect((await client.read<{ claim: unknown }>(f.graphId, 'claimInfo', { nodeId: node })).result.claim).toBeNull();
    // Claim again, release by token, and close out — all negotiated and committed through the client.
    const again = await client.write<{ token: string }>(f.graphId, 'claim', { ...writeArgs(f), nodeId: node, owner: 'remote-client' });
    expect((await client.write(f.graphId, 'release', { ...writeArgs(f), nodeId: node, token: again.result.token })).receipt.state).toBe('committed');
    const closed = await client.write<{ nodeId: string; type: string }>(f.graphId, 'closeout', { ...writeArgs(f), parentId: node, markdown: SUMMARY });
    expect(closed.result.type).toBe('session');
    expect(closed.receipt.affectedIds).toEqual([closed.result.nodeId]);
  });

  it('two acquisitions under one equal label, one per transport, race to exactly one winner', async () => {
    const node = await http(f, 'create', { ...writeArgs(f), type: 'feature', title: 'Raced plan' });
    const nodeId = node.env.result.nodeId as string;
    const before = commitCount(f);
    const [a, b] = await Promise.all([
      http(f, 'claim', { ...writeArgs(f), nodeId, owner: 'builder' }),
      mcp(f, 'ork_claim', { ...writeArgs(f), nodeId, owner: 'builder' }, f.other.token),
    ]);
    const outcomes = [a.env, b.env];
    expect(outcomes.filter((e) => e.ok)).toHaveLength(1);
    const loser = outcomes.find((e) => !e.ok)!;
    expect(loser.error.code).toBe('ORK_CLAIM_CONFLICT');
    expect(loser.error.details).toMatchObject({ owner: 'builder' });
    expect(loser.receipt).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_CLAIM_CONFLICT' });
    expect(commitCount(f)).toBe(before + 1);
    const winner = outcomes.find((e) => e.ok)!;
    expect(winner.result).toMatchObject({ nodeId, owner: 'builder' });
    expect(winner.result.token).toMatch(/^[0-9a-f]{64}$/);
    // Inspection names the winner's own token, through either transport.
    const info = await mcp(f, 'ork_claim_info', { nodeId }, f.reader.token);
    expect(info.env.result.claim).toEqual({ owner: 'builder', token: winner.result.token });
    expect((await http(f, 'claimInfo', { nodeId }, f.reader.token)).env.result.claim).toEqual(info.env.result.claim);
  });

  it('a lost acquisition answer is recovered from its receipt and claim inspection — a new ID only conflicts with itself', async () => {
    const lost = { ...writeArgs(f), nodeId: f.nodeId, owner: 'worker' };
    const first = await http(f, 'claim', lost);
    expect(first.env.ok).toBe(true);
    const token = first.env.result.token as string;
    const head = headOf(f);
    // The client never saw that answer. The receipt is a read, to any current reader…
    const r = await receipt(f, lost.operationId);
    expect(r.result.receipt).toMatchObject({ state: 'committed', changed: true, affectedIds: [f.nodeId], revision: head });
    // …the identical request is the same operation, answered with the original token, over either transport…
    const again = await mcp(f, 'ork_claim', lost);
    expect(again.env.ok).toBe(true);
    expect(again.env.result).toMatchObject({ nodeId: f.nodeId, owner: 'worker', token });
    expect(again.env.receipt).toEqual(first.env.receipt);
    // …and inspection names the same claim.
    expect((await http(f, 'claimInfo', { nodeId: f.nodeId })).env.result.claim).toEqual({ owner: 'worker', token });
    // A fresh ID under the same label is a second acquisition: it conflicts, and changes nothing.
    const fresh = await http(f, 'claim', { ...writeArgs(f), nodeId: f.nodeId, owner: 'worker' });
    expect(fresh.env.error.code).toBe('ORK_CLAIM_CONFLICT');
    expect(headOf(f)).toBe(head);
    // The same ID with another payload, or from another actor, is not this operation.
    expect((await http(f, 'claim', { ...lost, owner: 'someone-else' })).env.error.code).toBe('ORK_OPERATION_ID_REUSED');
    expect((await http(f, 'claim', lost, f.other.token)).env.error.code).toBe('ORK_OPERATION_ID_REUSED');
    expect(headOf(f)).toBe(head);
  });

  it('normal release compares the current token; a wrong or absent claim changes nothing', async () => {
    const node = (await http(f, 'create', { ...writeArgs(f), type: 'feature', title: 'Released plan' })).env.result.nodeId as string;
    const held = await http(f, 'claim', { ...writeArgs(f), nodeId: node, owner: 'holder' });
    const token = held.env.result.token as string;
    const head = headOf(f);
    const wrong = await mcp(f, 'ork_release', { ...writeArgs(f), nodeId: node, token: 'a'.repeat(64) });
    expect(wrong.env.error.code).toBe('ORK_CLAIM_TOKEN_MISMATCH');
    expect(wrong.env.error.details).toMatchObject({ owner: 'holder' });
    expect(JSON.stringify(wrong.env)).not.toContain(token);
    expect(headOf(f)).toBe(head);
    expect((await http(f, 'claimInfo', { nodeId: node })).env.result.claim).toEqual({ owner: 'holder', token });
    // A read-only key reaches no write at all.
    expect((await http(f, 'release', { ...writeArgs(f), nodeId: node, token }, f.reader.token)).env.error.code).toBe('ORK_SCOPE_DENIED');
    const released = await http(f, 'release', { ...writeArgs(f), nodeId: node, token });
    expect(released.env.ok).toBe(true);
    expect(released.env.result).toMatchObject({ nodeId: node, forced: false, claimVersion: ABSENT_OBJECT_VERSION });
    expect(released.env.receipt).toMatchObject({ state: 'committed', changed: true });
    expect((await http(f, 'claimInfo', { nodeId: node })).env.result.claim).toBeNull();
    // Released, the same token releases nothing.
    expect((await http(f, 'release', { ...writeArgs(f), nodeId: node, token })).env.error.code).toBe('ORK_CLAIM_TOKEN_MISMATCH');
  });

  it('force-release breaks only the claim it inspected, never a later replacement claim', async () => {
    const node = (await http(f, 'create', { ...writeArgs(f), type: 'feature', title: 'Forced plan' })).env.result.nodeId as string;
    // Unclaimed and inspected as unclaimed: a committed no-op, no commit.
    const head0 = headOf(f);
    const noop = await mcp(f, 'ork_force_release', { ...writeArgs(f), nodeId: node, expectClaimVersion: ABSENT_OBJECT_VERSION });
    expect(noop.env.receipt).toMatchObject({ state: 'committed', changed: false, revision: head0 });
    expect(headOf(f)).toBe(head0);

    const first = await http(f, 'claim', { ...writeArgs(f), nodeId: node, owner: 'gone' });
    const inspected = (await http(f, 'claimInfo', { nodeId: node })).env.result.claimVersion as string;
    // The holder releases and somebody else claims before the operator's force-release arrives.
    await http(f, 'release', { ...writeArgs(f), nodeId: node, token: first.env.result.token });
    const replacement = await http(f, 'claim', { ...writeArgs(f), nodeId: node, owner: 'gone' });
    const head = headOf(f);
    const stale = await http(f, 'forceRelease', { ...writeArgs(f), nodeId: node, expectClaimVersion: inspected });
    expect(stale.env.error.code).toBe('ORK_OBJECT_CONFLICT');
    expect(stale.env.receipt).toMatchObject({ state: 'rejected', changed: false });
    expect(headOf(f)).toBe(head);
    const current = (await http(f, 'claimInfo', { nodeId: node })).env.result;
    expect(current.claim).toEqual({ owner: 'gone', token: replacement.env.result.token });
    expect(current.claimVersion).not.toBe(inspected);
    // A force-release names its precondition or is refused before anything is reserved.
    expect((await http(f, 'forceRelease', { ...writeArgs(f), nodeId: node })).env.error.code).toBe('ORK_PRECONDITION_REQUIRED');
    // Naming the claim now there breaks exactly it.
    const forced = await mcp(f, 'ork_force_release', { ...writeArgs(f), nodeId: node, expectClaimVersion: current.claimVersion });
    expect(forced.env.ok).toBe(true);
    expect(forced.env.result).toMatchObject({ forced: true, claimVersion: ABSENT_OBJECT_VERSION });
    expect(git(repoOf(f), 'log', '-1', '--format=%s', 'refs/heads/orchestrator')).toBe(`node: force-release ${node} (was gone)`);
  });

  it('claims are graph data that survive a restart, with no expiry, and release after it', async () => {
    const node = (await http(f, 'create', { ...writeArgs(f), type: 'feature', title: 'Durable claim' })).env.result.nodeId as string;
    const lost = { ...writeArgs(f), nodeId: node, owner: 'restarted' };
    const held = await http(f, 'claim', lost);
    const token = held.env.result.token as string;
    f = await restart(f);
    expect((await mcp(f, 'ork_claim_info', { nodeId: node })).env.result.claim).toEqual({ owner: 'restarted', token });
    // The identical retry after the restart still hands back the original token from the stored result.
    const again = await http(f, 'claim', lost);
    expect(again.env.result.token).toBe(token);
    expect(again.env.receipt).toEqual(held.env.receipt);
    expect((await http(f, 'release', { ...writeArgs(f), nodeId: node, token })).env.ok).toBe(true);
  });

  it('a claim token is preserved graph data in reads and history, and never a bearer credential', async () => {
    const node = (await http(f, 'create', { ...writeArgs(f), type: 'feature', title: 'Token in history' })).env.result.nodeId as string;
    const held = await http(f, 'claim', { ...writeArgs(f), nodeId: node, owner: 'reader-visible' });
    const token = held.env.result.token as string;
    const revision = held.env.receipt.revision as string;
    const resolved = await http(f, 'resolve', { ref: node }, f.reader.token);
    expect(resolved.env.result.node.fm.meta).toEqual({ claimed: 'reader-visible', claimToken: token });
    const snap = await mcp(f, 'ork_snapshot', {}, f.reader.token);
    expect(snap.env.result.nodes.find((x: any) => x.fm.id === node).fm.meta.claimToken).toBe(token);
    const history = await http(f, 'nodeHistory', { nodeId: node }, f.reader.token);
    expect(JSON.stringify(history.env.result)).toContain(revision);
    // The commit carries the token in the node file and its marker beside it, nothing else.
    const marker = parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', revision))!;
    expect(marker).toMatchObject({ operation: 'claim', operationId: held.env.receipt.operationId, affectedIds: [node], reservedIds: [] });
    // A byte-preserving copy of the history (what an import or a recovery checkpoint carries) holds the same claim.
    const copy = join(box, `copy-${(n += 1)}`);
    git(box, 'clone', '--quiet', '--no-local', '--branch', 'orchestrator', repoOf(f), copy);
    const file = git(copy, 'ls-files', `nodes/${node}*`);
    expect(parseNodeFile(git(copy, 'show', `HEAD:${file}`)).fm.meta).toEqual({ claimed: 'reader-visible', claimToken: token });
    // The token authenticates nothing.
    const asBearer = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/claimInfo`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: node }),
    });
    expect(asBearer.status).toBe(401);
    expect(asBearer.json.error.code).toBe('ORK_UNAUTHENTICATED');
  });

  it('generic create cannot seed protected claim fields', async () => {
    const before = commitCount(f);
    for (const meta of [{ claimed: 'me' }, { claimToken: 'b'.repeat(64) }]) {
      const refused = await http(f, 'create', { ...writeArgs(f), type: 'feature', title: 'Born claimed', meta });
      expect(refused.env.ok).toBe(false);
      expect(['ORK_VALIDATION', 'ORK_BAD_REQUEST']).toContain(refused.env.error.code);
      expect(refused.env.receipt).toBeUndefined();
    }
    expect(commitCount(f)).toBe(before);
  });

  it('frozen core rules hold: a frozen decision refuses a claim, and nothing is written', async () => {
    const ruled = await http(f, 'create', { ...writeArgs(f), type: 'decision', title: 'Settled question', status: 'ruled' });
    const nodeId = ruled.env.result.nodeId as string;
    const head = headOf(f);
    const refused = await mcp(f, 'ork_claim', { ...writeArgs(f), nodeId, owner: 'late' });
    expect(refused.env.error.code).toBe('ORK_FROZEN');
    expect(refused.env.receipt).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_FROZEN' });
    expect(headOf(f)).toBe(head);
  });

  it('closeout writes one reserved-ID, closed session record through the sanctioned path', async () => {
    const parent = await http(f, 'resolve', { ref: f.nodeId });
    const args = { ...writeArgs(f), parentId: f.nodeId, markdown: `${SUMMARY}\n\n` };
    const before = commitCount(f);
    const closed = await http(f, 'closeout', args);
    expect(closed.env.ok, JSON.stringify(closed.env)).toBe(true);
    const id = closed.env.result.nodeId as string;
    expect(closed.env.receipt).toMatchObject({ state: 'committed', changed: true, affectedIds: [id] });
    const journal = f.service.managed.metadata.read((db) =>
      db.query('select reserved_node_id as r from operation_journal where graph_id = ? and operation_id = ?').get(f.graphId, args.operationId),
    ) as { r: string };
    expect(journal.r).toBe(id);
    expect(closed.env.result).toMatchObject({ type: 'session', status: 'closed', parentId: f.nodeId });
    const record = (await http(f, 'resolve', { ref: id }, f.reader.token)).env.result.node;
    expect(record.fm).toMatchObject({ id, type: 'session', status: 'closed', parent: f.nodeId, title: `session: ${parent.env.result.node.fm.title}` });
    expect(record.body).toBe(SUMMARY);
    expect(commitCount(f)).toBe(before + 1);
    const marker = parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', 'refs/heads/orchestrator'))!;
    expect(marker).toMatchObject({ operation: 'closeout', affectedIds: [id], reservedIds: [id] });
    // The lost answer: the identical request is the same record, never a second one.
    const again = await mcp(f, 'ork_closeout', args);
    expect(again.env.result.nodeId).toBe(id);
    expect(again.env.receipt).toEqual(closed.env.receipt);
    expect(commitCount(f)).toBe(before + 1);
    // An explicit title is kept.
    const titled = await mcp(f, 'ork_closeout', { ...writeArgs(f), parentId: f.nodeId, markdown: SUMMARY, title: 'Review pass' });
    expect((await http(f, 'resolve', { ref: titled.env.result.nodeId })).env.result.node.fm.title).toBe('Review pass');
    // Audit names the operation, its actor and outcome, never its Markdown.
    const audit = audits(f, args.operationId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'graph.closeout', outcome: 'succeeded' });
    expect(audit[0]!.detail).not.toContain('What changed');
  });

  it('closeout refuses a blank, template, thin or orphaned summary, and writes nothing', async () => {
    const before = commitCount(f);
    const template = (await http(f, 'readPrompt', { name: 'close.md' }, f.reader.token)).env.result.body as string;
    expect(typeof template).toBe('string');
    const blank = await http(f, 'closeout', { ...writeArgs(f), parentId: f.nodeId, markdown: '   \n\t ' });
    expect(['ORK_VALIDATION', 'ORK_BAD_REQUEST']).toContain(blank.env.error.code);
    expect(blank.env.receipt).toBeUndefined();
    const untouched = await http(f, 'closeout', { ...writeArgs(f), parentId: f.nodeId, markdown: template });
    expect(untouched.env.error.code).toBe('ORK_VALIDATION');
    expect(untouched.env.receipt).toMatchObject({ state: 'rejected', changed: false });
    const thin = await mcp(f, 'ork_closeout', { ...writeArgs(f), parentId: f.nodeId, markdown: 'x'.repeat(CLOSEOUT_MIN_CHARS - 1) });
    expect(thin.env.error.code).toBe('ORK_VALIDATION');
    const orphan = await http(f, 'closeout', { ...writeArgs(f), parentId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ', markdown: SUMMARY });
    expect(orphan.env.error.code).toBe('ORK_NOT_FOUND');
    expect(commitCount(f)).toBe(before);
  });

  it('generic creation of a session record and rewriting one both refuse', async () => {
    const before = commitCount(f);
    const generic = await http(f, 'create', { ...writeArgs(f), type: 'session', title: 'Forged record', parent: f.nodeId, body: SUMMARY });
    expect(generic.env.error.code).toBe('ORK_VALIDATION');
    expect(generic.env.error.details).toMatchObject({ field: 'type', reason: 'app-authored type' });
    const record = await mcp(f, 'ork_closeout', { ...writeArgs(f), parentId: f.nodeId, markdown: SUMMARY });
    const id = record.env.result.nodeId as string;
    const rewritten = await http(f, 'setBody', { ...writeArgs(f), nodeId: id, body: 'rewritten history', expectBodyVersion: record.env.result.bodyVersion });
    expect(rewritten.env.error.code).toBe('ORK_FROZEN');
    expect(rewritten.env.receipt).toMatchObject({ state: 'rejected', changed: false });
    expect((await http(f, 'resolve', { ref: id })).env.result.node.body).toBe(SUMMARY);
    expect(commitCount(f)).toBe(before + 1);
  });

  it('revocation cuts a claimant off; its committed claim stays, and receipts and audit are shared', async () => {
    const doomed = (await f.admin('keys.issue', { name: 'doomed', tier: 'read-write' })) as IssuedKey;
    const node = (await http(f, 'create', { ...writeArgs(f), type: 'feature', title: 'Revoked claimant' })).env.result.nodeId as string;
    const held = await http(f, 'claim', { ...writeArgs(f), nodeId: node, owner: 'doomed' }, doomed.token);
    expect(held.env.ok).toBe(true);
    await f.admin('keys.revoke', { key: 'doomed' });
    const after = await http(f, 'release', { ...writeArgs(f), nodeId: node, token: held.env.result.token }, doomed.token);
    expect(after.status).toBe(401);
    // Revocation undoes no committed edit: the claim is still graph data, inspectable and releasable by its token.
    expect((await http(f, 'claimInfo', { nodeId: node })).env.result.claim).toEqual({ owner: 'doomed', token: held.env.result.token });
    expect((await receipt(f, held.env.receipt.operationId)).result.receipt.state).toBe('committed');
    const audit = audits(f, held.env.receipt.operationId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'graph.claim', outcome: 'succeeded' });
    expect(audit[0]!.detail).not.toContain(held.env.result.token);
  });
});
