import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { bodyVersion, serviceHostPath, STRUCTURAL_OPERATIONS } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import {
  ABSENT_OBJECT_VERSION,
  archivedVersion,
  bindingKeyVersion,
  edgeMembershipVersion,
  frontmatterVersion,
  mcpToolName,
  metaKeyVersion,
  nodeVersions,
  objectVersion,
  parentVersion,
  parseEnvelope,
  present,
  statusTypeVersion,
  titleVersion,
  type OperationName,
} from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  ENVELOPE_SCHEMA,
  SERVED_OPERATIONS,
  namedKeyCarrier,
  startApiService,
  startMcpIngress,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
  type AuthorityFaults,
  type IssuedKey,
  type McpIngress,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Edit structure with field-specific conflict checks (ticket `01M44WR5F2`,
 * specification `01M44SZ5ZZ` §4, §5, §6), through both real transports.
 *
 * Real managed homes, protected SQLite and witness, the native supervised
 * runner and Git; two registered disposable graphs (the GitHub App is the
 * in-memory `FakeGitHub`); real named keys over the private socket; the
 * service's own HTTP ingress and an MCP ingress with the named-key carrier
 * over the same GraphService. Outcomes are read off the data branch and the
 * protected metadata from outside the service. Orderings are staged by
 * explicit holds in the lane, never sleeps.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };

let box: string;
let n = 0;
const running: ApiService[] = [];
const ingresses: McpIngress[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-structural-'));
});

afterAll(async () => {
  for (const m of ingresses) await m.stop().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

interface Graph {
  graphId: string;
  generation: string;
}

interface Fixture {
  home: string;
  service: ApiService;
  mcp: McpIngress;
  /** The graph every helper addresses by default. */
  main: Graph;
  /** A second registered graph, for isolation. */
  other: Graph;
  writer: IssuedKey;
  reader: IssuedKey;
  /** Awaited inside the lane after the committing transition, before the store mutation. */
  hold: { beforeMutation: ((operationId: string) => void | Promise<void>) | null };
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<unknown>;
}

async function fixture(): Promise<Fixture> {
  const gh = new FakeGitHub()
    .install('7001')
    .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' })
    .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'other' });
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  const hold: Fixture['hold'] = { beforeMutation: null };
  const authorityFaults: AuthorityFaults = { beforeMutation: async (id) => hold.beforeMutation?.(id) };
  const options: ApiServiceOptions = { ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, github: gh, reconcileIntervalMs: 0, authorityFaults };
  const { service, diagnosis } = await startApiService(options);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  const graph = async (repository: string): Promise<Graph> => {
    const reg = await service!.registry.register(ADMIN, { repository });
    const act = await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
    return { graphId: reg.registration.graphId, generation: act.generation };
  };
  const main = await graph('acme/plans');
  const other = await graph('acme/other');
  const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);
  const writer = (await admin('keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin('keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const mcp = startMcpIngress({
    serviceId: service!.managed.serviceId,
    authorizer: service!.authorizer,
    directory: service!.directory,
    capabilities: service!.capabilities,
    graphs: service!.graphs,
    carrier: namedKeyCarrier(service!.authorizer),
  });
  ingresses.push(mcp);
  return { home: roots.home, service: service!, mcp, main, other, writer, reader, hold, admin };
}

// ── both transports ────────────────────────────────────────────────────

type Via = 'http' | 'mcp';

interface Answer {
  status: number;
  env: any;
}

const validateEnvelope = new AjvJsonSchemaValidator().getValidator(ENVELOPE_SCHEMA as never);
let rpcId = 0;

async function viaHttp(f: Fixture, g: Graph, name: OperationName, body: Record<string, unknown>, token = f.writer.token, signal?: AbortSignal): Promise<Answer> {
  const res = await fetch(`${f.service.http.url}/v1/graphs/${g.graphId}/operations/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
  const env = await res.json();
  parseEnvelope(env, 'strict');
  return { status: res.status, env };
}

/** A raw JSON-RPC `tools/call`; the envelope must parse strictly and satisfy the advertised output schema. */
async function viaMcp(f: Fixture, g: Graph, name: OperationName, args: Record<string, unknown>, token = f.writer.token): Promise<Answer> {
  const res = await fetch(f.mcp.url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/call', params: { name: mcpToolName(name), arguments: { graphId: g.graphId, ...args } } }),
  });
  const json = (await res.json()) as any;
  expect(json.error, JSON.stringify(json.error)).toBeUndefined();
  const env = json.result.structuredContent;
  parseEnvelope(env, 'strict');
  const check = validateEnvelope(env);
  expect(check.valid, check.errorMessage).toBe(true);
  expect(json.result.isError === true).toBe(env.ok === false);
  return { status: res.status, env };
}

const call = (via: Via, f: Fixture, g: Graph, name: OperationName, args: Record<string, unknown>, token?: string): Promise<Answer> =>
  via === 'http' ? viaHttp(f, g, name, args, token) : viaMcp(f, g, name, args, token);

const write = (g: Graph, extra: Record<string, unknown>) => ({ expectGeneration: g.generation, operationId: randomUUID(), ...extra });

async function create(f: Fixture, g: Graph, extra: Record<string, unknown> = {}): Promise<any> {
  const { env } = await viaHttp(f, g, 'create', write(g, { type: 'feature', title: 'A plan', body: 'the plan', ...extra }));
  expect(env.ok, JSON.stringify(env.error)).toBe(true);
  return env.result.node;
}

async function resolve(f: Fixture, g: Graph, nodeId: string): Promise<any> {
  const { env } = await viaHttp(f, g, 'resolve', { ref: nodeId }, f.reader.token);
  return env.result.node;
}

// ── observation from outside the service ──────────────────────────────

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const repoOf = (f: Fixture, g: Graph): string => join(f.home, 'graphs', g.graphId, 'repo');
const headOf = (f: Fixture, g: Graph = f.main): string => git(repoOf(f, g), 'rev-parse', 'refs/heads/orchestrator');
const commits = (f: Fixture, g: Graph = f.main): number => Number(git(repoOf(f, g), 'rev-list', '--count', 'refs/heads/orchestrator'));
const journal = (f: Fixture, g: Graph, id: string): Record<string, any> | null =>
  f.service.managed.metadata.read((db) => db.query('select * from operation_journal where graph_id = ? and operation_id = ?').get(g.graphId, id)) as Record<string, any> | null;
const journalCount = (f: Fixture): number =>
  Number((f.service.managed.metadata.read((db) => db.query('select count(*) as c from operation_journal').get()) as { c: number | bigint }).c);
const audits = (f: Fixture, id: string): Array<Record<string, any>> =>
  f.service.managed.metadata.read((db) =>
    db.query('select action, outcome, actor_id, error_code from audit_event where detail like ? order by position').all(`%${id}%`),
  ) as Array<Record<string, any>>;
const recoveryNeeded = (f: Fixture, g: Graph): number =>
  Number((f.service.managed.metadata.read((db) => db.query('select needed from recovery_sequence where scope = ?').get(`graph:${g.graphId}`)) as { needed: number }).needed);
const markerOf = (f: Fixture, g: Graph, rev: string): string => git(repoOf(f, g), 'log', '-1', '--format=%B', rev);

/** Resolves once the operation is reserved — for a fresh ID, the same synchronous step that queues it in the lane. */
async function reservedIn(f: Fixture, g: Graph, operationId: string): Promise<void> {
  for (let turn = 0; turn < 100_000; turn += 1) {
    if (journal(f, g, operationId) !== null) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`operation ${operationId} was never reserved`);
}

/** Hold the lane at the first mutation until released; resolves `held` once it is there. */
function holdNext(f: Fixture): { held: Promise<string>; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: (id: string) => void;
  const held = new Promise<string>((r) => (reached = r));
  f.hold.beforeMutation = async (id) => {
    f.hold.beforeMutation = null;
    reached(id);
    await gate;
  };
  return { held, release };
}

const describeReady = READY ? describe : describe.skip;

describeReady('structural edits through HTTP and MCP', () => {
  it('advertises every structural write with object-v1 preconditions, and MCP lists their tools', async () => {
    const f = await fixture();
    const caps = (await (await fetch(`${f.service.http.url}/v1/capabilities`, { headers: { authorization: `Bearer ${f.reader.token}` } })).json()) as any;
    expect(caps.result.preconditions).toEqual(['body-v1', 'object-v1']);
    for (const name of STRUCTURAL_OPERATIONS) {
      expect(caps.result.operations).toContain(name);
      expect(SERVED_OPERATIONS as readonly string[]).toContain(name);
    }
    // The composed graph-read ruling serves list; undefined context remains deferred.
    expect(caps.result.operations).toContain('list');
    expect(caps.result.operations).not.toContain('context');
    const listed = await fetch(f.mcp.url, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION, authorization: `Bearer ${f.reader.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const tools = ((await listed.json()) as any).result.tools.map((t: any) => t.name);
    for (const name of STRUCTURAL_OPERATIONS) expect(tools).toContain(mcpToolName(name));
  });

  it('reads expose the field, status/type, frontmatter, per-key and edge-membership versions in RemoteContract canonical form', async () => {
    const f = await fixture();
    const parent = await create(f, f.main, { type: 'group', title: 'Root' });
    const target = await create(f, f.main, { title: 'Target' });
    const node = await create(f, f.main, {
      title: 'Versioned',
      parent: parent.fm.id,
      edges: [{ type: 'blocks', to: target.fm.id }],
      meta: { ticket: 'build', nested: { b: 2, a: 1 } },
      bindings: { branch: 'feat/x' },
    });
    const fm = node.fm;
    const expected = nodeVersions(fm);
    // The canonical wrapper, by hand: present values are ["value", v] with sorted keys; absent is ["absent"].
    expect(expected.title).toBe(objectVersion(present('Versioned')));
    expect(expected.statusType).toBe(objectVersion(present({ type: 'feature', status: 'todo' })));
    expect(expected.meta.nested).toBe(objectVersion(present({ a: 1, b: 2 })));
    expect(expected.archived).toBe(ABSENT_OBJECT_VERSION);
    expect(expected.edges).toEqual([{ type: 'blocks', to: target.fm.id, version: edgeMembershipVersion(fm, 'blocks', target.fm.id) }]);
    expect(expected.frontmatter).toBe(frontmatterVersion(fm));
    for (const via of ['http', 'mcp'] as const) {
      const resolved = await call(via, f, f.main, 'resolve', { ref: fm.id }, f.reader.token);
      expect(resolved.env.result.node.versions).toEqual(expected);
      const body = await call(via, f, f.main, 'body', { nodeId: fm.id }, f.reader.token);
      expect(body.env.result.versions).toEqual(expected);
      const snapshot = await call(via, f, f.main, 'snapshot', {}, f.reader.token);
      expect(snapshot.env.result.nodes.find((x: any) => x.fm.id === fm.id).versions).toEqual(expected);
    }
  });

  it('serves every structural write through both transports with the same answer, one marked commit each and an unchanged body version', async () => {
    const f = await fixture();
    const g = await create(f, f.main, { type: 'group', title: 'Home' });
    const t = await create(f, f.main, { title: 'Blocked' });
    const answers: Record<Via, any[]> = { http: [], mcp: [] };
    for (const via of ['http', 'mcp'] as const) {
      const node = await create(f, f.main, { title: `via ${via}`, body: 'kept body' });
      const id = node.fm.id;
      const kept = bodyVersion('kept body');
      const steps: Array<[OperationName, (fm: any) => Record<string, unknown>]> = [
        ['setTitle', (fm) => ({ nodeId: id, title: 'Retitled', expectVersion: titleVersion(fm) })],
        ['setStatus', (fm) => ({ nodeId: id, status: 'active', expectVersion: statusTypeVersion(fm) })],
        ['setParent', (fm) => ({ nodeId: id, parent: g.fm.id, expectVersion: parentVersion(fm) })],
        ['addEdge', (fm) => ({ nodeId: id, edgeType: 'blocks', to: t.fm.id, expectVersion: edgeMembershipVersion(fm, 'blocks', t.fm.id) })],
        ['setMeta', (fm) => ({ nodeId: id, patch: { ticket: 'build' }, expectVersions: { ticket: metaKeyVersion(fm, 'ticket') } })],
        ['setBindings', (fm) => ({ nodeId: id, patch: { pr: 42 }, expectVersions: { pr: bindingKeyVersion(fm, 'pr') } })],
        ['archive', (fm) => ({ nodeId: id, expectVersion: archivedVersion(fm) })],
        ['restore', (fm) => ({ nodeId: id, expectVersion: archivedVersion(fm) })],
        ['removeEdge', (fm) => ({ nodeId: id, edgeType: 'blocks', to: t.fm.id, expectVersion: edgeMembershipVersion(fm, 'blocks', t.fm.id) })],
        ['retype', (fm) => ({ nodeId: id, type: 'bug', expectVersion: statusTypeVersion(fm), expectFrontmatterVersion: frontmatterVersion(fm) })],
      ];
      for (const [name, args] of steps) {
        const before = headOf(f);
        const count = commits(f);
        const fm = (await resolve(f, f.main, id)).fm;
        const request = write(f.main, args(fm));
        const { status, env } = await call(via, f, f.main, name, request);
        expect([status, env.ok], `${via} ${name}: ${JSON.stringify(env.error)}`).toEqual([200, true]);
        expect(env.receipt).toMatchObject({ operationId: request.operationId, state: 'committed', changed: true, affectedIds: [id], revision: env.revision });
        expect(env.result).toMatchObject({ nodeId: id, bodyVersion: kept });
        expect(env.result.node.bodyVersion).toBe(kept);
        expect(env.result.node.versions).toEqual(nodeVersions(env.result.node.fm));
        expect(commits(f)).toBe(count + 1);
        expect(git(repoOf(f, f.main), 'rev-parse', `${env.revision}^`)).toBe(before);
        const marker = markerOf(f, f.main, env.revision);
        expect(marker).toContain(request.operationId);
        expect(marker).toMatch(new RegExp(`operation[^\\n]*${name}`, 'i'));
        expect(git(repoOf(f, f.main), 'diff-tree', '--no-commit-id', '--name-only', '-r', env.revision).split('\n')).toEqual([node.file ?? expect.stringMatching(new RegExp(`^nodes/${id}`))]);
        answers[via].push({ name, fm: env.result.node.fm, receipt: { ...env.receipt, operationId: undefined, revision: undefined, affectedIds: undefined } });
      }
      const final = (await resolve(f, f.main, id)).fm;
      expect(final).toMatchObject({ title: 'Retitled', type: 'bug', status: 'active', parent: g.fm.id, meta: { ticket: 'build' }, bindings: { pr: 42 } });
      expect(final.archived).toBeUndefined();
    }
    // The same sequence answers the same way whichever adapter carried it.
    const shape = (xs: any[]) => xs.map(({ name, fm, receipt }) => ({ name, receipt, fm: { ...fm, id: undefined, title: undefined } }));
    expect(shape(answers.mcp)).toEqual(shape(answers.http));
  });

  it('refuses a same-field edit from one base across transports: one commit, one ORK_OBJECT_CONFLICT with a durable rejected receipt', async () => {
    const f = await fixture();
    const node = await create(f, f.main, { title: 'Contested' });
    const base = node.fm;
    const count = commits(f);
    const first = write(f.main, { nodeId: base.id, title: 'HTTP wins', expectVersion: titleVersion(base) });
    const second = write(f.main, { nodeId: base.id, title: 'MCP loses', expectVersion: titleVersion(base) });
    const { held, release } = holdNext(f);
    const winning = viaHttp(f, f.main, 'setTitle', first);
    await held;
    const losing = viaMcp(f, f.main, 'setTitle', second);
    // The loser is queued behind the winner, in the lane.
    await reservedIn(f, f.main, second.operationId as string);
    release();
    const [won, lost] = await Promise.all([winning, losing]);
    expect(won.env.receipt.state).toBe('committed');
    expect([lost.status, lost.env.error.code]).toEqual([200, 'ORK_OBJECT_CONFLICT']);
    expect(lost.env.receipt).toMatchObject({ operationId: second.operationId, state: 'rejected', errorCode: 'ORK_OBJECT_CONFLICT' });
    expect(lost.env.error.details).toMatchObject({
      nodeId: base.id,
      conflicts: [{ field: 'title', expectVersion: titleVersion(base), currentVersion: titleVersion({ ...base, title: 'HTTP wins' }) }],
    });
    // HTTP carries the same refusal as 409.
    const again = await viaHttp(f, f.main, 'setTitle', second);
    expect([again.status, again.env.error.code, again.env.receipt]).toEqual([409, 'ORK_OBJECT_CONFLICT', lost.env.receipt]);
    expect(commits(f)).toBe(count + 1);
    expect((await resolve(f, f.main, base.id)).fm.title).toBe('HTTP wins');
    expect(audits(f, second.operationId as string)).toEqual([expect.objectContaining({ action: 'graph.setTitle', outcome: 'refused', error_code: 'ORK_OBJECT_CONFLICT' })]);
  });

  it('lets disjoint metadata and binding keys from one base coexist, all-or-none for multi-key patches, null deleting only named keys', async () => {
    const f = await fixture();
    const node = await create(f, f.main, { title: 'Keys', meta: { keep: 'yes', a: 1, b: 2 }, bindings: { branch: 'one' } });
    const base = node.fm;
    const count = commits(f);
    const { held, release } = holdNext(f);
    const a = viaHttp(f, f.main, 'setMeta', write(f.main, { nodeId: base.id, patch: { a: 10 }, expectVersions: { a: metaKeyVersion(base, 'a') } }));
    await held;
    const bReq = write(f.main, { nodeId: base.id, patch: { b: null }, expectVersions: { b: metaKeyVersion(base, 'b') } });
    const prReq = write(f.main, { nodeId: base.id, patch: { pr: 5 }, expectVersions: { pr: bindingKeyVersion(base, 'pr') } });
    const b = viaMcp(f, f.main, 'setMeta', bReq);
    const pr = viaMcp(f, f.main, 'setBindings', prReq);
    // Both queued behind the held one, every one of the three prepared against the same base.
    await reservedIn(f, f.main, bReq.operationId as string);
    await reservedIn(f, f.main, prReq.operationId as string);
    release();
    for (const answer of await Promise.all([a, b, pr])) expect(answer.env.receipt?.state, JSON.stringify(answer.env.error)).toBe('committed');
    expect(commits(f)).toBe(count + 3);
    // One stale key among fresh ones: nothing of the patch lands.
    const stale = write(f.main, { nodeId: base.id, patch: { fresh: 'x', a: 11 }, expectVersions: { fresh: ABSENT_OBJECT_VERSION, a: metaKeyVersion(base, 'a') } });
    const refused = await viaMcp(f, f.main, 'setMeta', stale);
    expect(refused.env.error.code).toBe('ORK_OBJECT_CONFLICT');
    expect(refused.env.error.details.conflicts.map((c: any) => c.key)).toEqual(['a']);
    expect(commits(f)).toBe(count + 3);
    const fm = (await resolve(f, f.main, base.id)).fm;
    expect(fm.meta).toEqual({ keep: 'yes', a: 10 });
    expect(fm.bindings).toEqual({ branch: 'one', pr: 5 });
    expect([fm.title, fm.status]).toEqual(['Keys', 'todo']);
  });

  it('refuses missing or misnamed preconditions and protected claim keys before anything is reserved', async () => {
    const f = await fixture();
    const node = await create(f, f.main, { title: 'Guarded' });
    const id = node.fm.id;
    const reserved = journalCount(f);
    const count = commits(f);
    const cases: Array<[OperationName, Record<string, unknown>, string]> = [
      ['setTitle', { nodeId: id, title: 'x' }, 'ORK_PRECONDITION_REQUIRED'],
      ['retype', { nodeId: id, type: 'bug', expectVersion: statusTypeVersion(node.fm) }, 'ORK_PRECONDITION_REQUIRED'],
      ['setMeta', { nodeId: id, patch: { a: 1, b: 2 }, expectVersions: { a: ABSENT_OBJECT_VERSION } }, 'ORK_PRECONDITION_REQUIRED'],
      ['setMeta', { nodeId: id, patch: { a: 1 }, expectVersions: { a: ABSENT_OBJECT_VERSION, z: ABSENT_OBJECT_VERSION } }, 'ORK_VALIDATION'],
      ['setMeta', { nodeId: id, patch: { claimed: 'me' }, expectVersions: { claimed: ABSENT_OBJECT_VERSION } }, 'ORK_VALIDATION'],
      ['setMeta', { nodeId: id, patch: { claimToken: null }, expectVersions: { claimToken: ABSENT_OBJECT_VERSION } }, 'ORK_VALIDATION'],
      ['setBindings', { nodeId: id, patch: { worktree: 'x' }, expectVersions: { worktree: ABSENT_OBJECT_VERSION } }, 'ORK_VALIDATION'],
      ['setTitle', { nodeId: id, title: 'x', expectVersion: 'object-v1:nothex' }, 'ORK_VALIDATION'],
    ];
    for (const via of ['http', 'mcp'] as const) {
      for (const [name, args, code] of cases) {
        const { env } = await call(via, f, f.main, name, write(f.main, args));
        expect([via, name, env.ok, env.error.code]).toEqual([via, name, false, code]);
        expect(env.receipt).toBeUndefined();
      }
    }
    expect(journalCount(f)).toBe(reserved);
    expect(commits(f)).toBe(count);
  });

  it('revalidates parent and edge targets and cycles inside the lane: a parent race never forms a cycle, other graphs are never targets', async () => {
    const f = await fixture();
    const a = await create(f, f.main, { type: 'group', title: 'A' });
    const b = await create(f, f.main, { type: 'group', title: 'B' });
    const count = commits(f);
    const { held, release } = holdNext(f);
    const ab = viaHttp(f, f.main, 'setParent', write(f.main, { nodeId: a.fm.id, parent: b.fm.id, expectVersion: parentVersion(a.fm) }));
    await held;
    const reverse = write(f.main, { nodeId: b.fm.id, parent: a.fm.id, expectVersion: parentVersion(b.fm) });
    const ba = viaMcp(f, f.main, 'setParent', reverse);
    await reservedIn(f, f.main, reverse.operationId as string);
    release();
    const [first, second] = await Promise.all([ab, ba]);
    expect(first.env.receipt.state).toBe('committed');
    expect([second.env.error.code, second.env.receipt.state, second.env.receipt.errorCode]).toEqual(['ORK_CYCLE', 'rejected', 'ORK_CYCLE']);
    expect(commits(f)).toBe(count + 1);
    expect([(await resolve(f, f.main, a.fm.id)).fm.parent, (await resolve(f, f.main, b.fm.id)).fm.parent]).toEqual([b.fm.id, undefined]);

    // A node of the other graph — even one addressed by its full ID — is not a target here, and nothing moves in either graph.
    const elsewhere = await create(f, f.other, { title: 'Elsewhere' });
    const heads = [headOf(f), headOf(f, f.other)];
    const fm = (await resolve(f, f.main, b.fm.id)).fm;
    for (const via of ['http', 'mcp'] as const) {
      const edge = await call(via, f, f.main, 'addEdge', write(f.main, { nodeId: fm.id, edgeType: 'relates', to: elsewhere.fm.id, expectVersion: ABSENT_OBJECT_VERSION }));
      expect([edge.env.error.code, edge.env.receipt.state]).toEqual(['ORK_NOT_FOUND', 'rejected']);
      const parent = await call(via, f, f.main, 'setParent', write(f.main, { nodeId: fm.id, parent: elsewhere.fm.id, expectVersion: parentVersion(fm) }));
      expect([parent.env.error.code, parent.env.receipt.state]).toEqual(['ORK_NOT_FOUND', 'rejected']);
      // And the other graph's own node cannot be edited through this graph's route.
      const there = await call(via, f, f.main, 'setTitle', write(f.main, { nodeId: elsewhere.fm.id, title: 'x', expectVersion: titleVersion(elsewhere.fm) }));
      expect(there.env.error.code).toBe('ORK_NOT_FOUND');
    }
    expect([headOf(f), headOf(f, f.other)]).toEqual(heads);
  });

  it('retains the frozen-decision restrictions with the archive/unarchive exception, and refuses retyping into an app-authored record', async () => {
    const f = await fixture();
    const decision = await create(f, f.main, { type: 'decision', title: 'Ruling', body: 'question' });
    const ruled = await viaMcp(f, f.main, 'setStatus', write(f.main, { nodeId: decision.fm.id, status: 'ruled', expectVersion: statusTypeVersion(decision.fm) }));
    expect(ruled.env.receipt.state).toBe('committed');
    const fm = ruled.env.result.node.fm;
    const count = commits(f);
    for (const via of ['http', 'mcp'] as const) {
      for (const [name, args] of [
        ['setTitle', { nodeId: fm.id, title: 'reruled', expectVersion: titleVersion(fm) }],
        ['setStatus', { nodeId: fm.id, status: 'proposed', expectVersion: statusTypeVersion(fm) }],
        ['setMeta', { nodeId: fm.id, patch: { a: 1 }, expectVersions: { a: ABSENT_OBJECT_VERSION } }],
        ['retype', { nodeId: fm.id, type: 'doc', expectVersion: statusTypeVersion(fm), expectFrontmatterVersion: frontmatterVersion(fm) }],
      ] as Array<[OperationName, Record<string, unknown>]>) {
        const answer = await call(via, f, f.main, name, write(f.main, args));
        expect([via, name, answer.env.error?.code, answer.env.receipt?.state]).toEqual([via, name, 'ORK_FROZEN', 'rejected']);
      }
    }
    expect(commits(f)).toBe(count);
    const archived = await viaHttp(f, f.main, 'archive', write(f.main, { nodeId: fm.id, expectVersion: archivedVersion(fm) }));
    expect(archived.env.result.node.fm).toMatchObject({ status: 'ruled', archived: true });
    const restored = await viaMcp(f, f.main, 'restore', write(f.main, { nodeId: fm.id, expectVersion: archivedVersion(archived.env.result.node.fm) }));
    expect(restored.env.result.node.fm.status).toBe('ruled');
    expect(restored.env.result.node.fm.archived).toBeUndefined();
    // The body version never moved, yet the save is refused by the freeze its status change brought.
    const save = await viaHttp(f, f.main, 'setBody', write(f.main, { nodeId: fm.id, body: 'rewritten', expectBodyVersion: bodyVersion('question') }));
    expect([save.status, save.env.error.code]).toEqual([409, 'ORK_FROZEN']);

    // An ordinary node cannot be retyped into an app-authored record to acquire its provenance.
    const plain = await create(f, f.main, { title: 'Plain' });
    const forged = await viaMcp(f, f.main, 'retype', write(f.main, { nodeId: plain.fm.id, type: 'session', expectVersion: statusTypeVersion(plain.fm), expectFrontmatterVersion: frontmatterVersion(plain.fm) }));
    expect([forged.env.error.code, forged.env.receipt.state]).toEqual(['ORK_FROZEN', 'rejected']);
  });

  it('keeps body versions independent of metadata: a body save from before a status and metadata change still lands', async () => {
    const f = await fixture();
    const node = await create(f, f.main, { title: 'Independent', body: 'v1' });
    const v1 = bodyVersion('v1');
    await viaMcp(f, f.main, 'setStatus', write(f.main, { nodeId: node.fm.id, status: 'active', expectVersion: statusTypeVersion(node.fm) }));
    await viaHttp(f, f.main, 'setMeta', write(f.main, { nodeId: node.fm.id, patch: { k: 'v' }, expectVersions: { k: ABSENT_OBJECT_VERSION } }));
    const save = await viaMcp(f, f.main, 'setBody', write(f.main, { nodeId: node.fm.id, body: 'v2', expectBodyVersion: v1 }));
    expect(save.env.receipt.state).toBe('committed');
    // And the body save leaves every structural version where it was.
    const after = await resolve(f, f.main, node.fm.id);
    expect(after.fm).toMatchObject({ status: 'active', meta: { k: 'v' } });
    const title = await viaHttp(f, f.main, 'setTitle', write(f.main, { nodeId: node.fm.id, title: 'Still mine', expectVersion: titleVersion(node.fm) }));
    expect(title.env.receipt.state).toBe('committed');
  });

  it('gives no-ops and rejections durable receipts and audit, with no commit and no extra effect on retry from either transport', async () => {
    const f = await fixture();
    const node = await create(f, f.main, { title: 'Same' });
    const fm = node.fm;
    const head = headOf(f);
    const count = commits(f);
    const needed = recoveryNeeded(f, f.main);
    const noop = write(f.main, { nodeId: fm.id, title: 'Same', expectVersion: titleVersion(fm) });
    const answered = await viaHttp(f, f.main, 'setTitle', noop);
    expect(answered.env.receipt).toMatchObject({ state: 'committed', changed: false, affectedIds: [], revision: head });
    expect(answered.env.revision).toBe(head);
    expect([headOf(f), commits(f)]).toEqual([head, count]);
    expect(recoveryNeeded(f, f.main)).toBe(needed + 1);
    expect(audits(f, noop.operationId as string)).toEqual([expect.objectContaining({ action: 'graph.setTitle', outcome: 'succeeded', error_code: null })]);
    const again = await viaMcp(f, f.main, 'setTitle', noop);
    expect(again.env.receipt).toEqual(answered.env.receipt);

    const rejected = write(f.main, { nodeId: fm.id, status: 'nonesuch', expectVersion: statusTypeVersion(fm) });
    const refused = await viaMcp(f, f.main, 'setStatus', rejected);
    expect(refused.env.receipt).toMatchObject({ state: 'rejected', errorCode: 'ORK_VALIDATION' });
    const replay = await viaHttp(f, f.main, 'setStatus', rejected);
    expect([replay.status, replay.env.receipt]).toEqual([400, refused.env.receipt]);
    expect(audits(f, rejected.operationId as string)).toHaveLength(1);
    expect([headOf(f), commits(f)]).toEqual([head, count]);

    // The same ID with another payload, or another actor, is a different operation and refuses without effect.
    const changed = await viaMcp(f, f.main, 'setTitle', { ...noop, title: 'Other' });
    expect(changed.env.error.code).toBe('ORK_OPERATION_ID_REUSED');
    const other = (await f.admin('keys.issue', { name: 'other', tier: 'read-write' })) as IssuedKey;
    const actor = await viaHttp(f, f.main, 'setTitle', noop, other.token);
    expect(actor.env.error.code).toBe('ORK_OPERATION_ID_REUSED');
    expect(commits(f)).toBe(count);
  });

  it('recovers a lost response by receipt and identical-ID retry across transports: exactly one commit', async () => {
    const f = await fixture();
    const node = await create(f, f.main, { title: 'Lost' });
    const count = commits(f);
    const request = write(f.main, { nodeId: node.fm.id, patch: { owner: 'team' }, expectVersions: { owner: ABSENT_OBJECT_VERSION } });
    const abort = new AbortController();
    const { held, release } = holdNext(f);
    const sent = viaHttp(f, f.main, 'setMeta', request, f.writer.token, abort.signal).then(
      () => 'answered',
      () => 'lost',
    );
    await held;
    abort.abort();
    expect(await sent).toBe('lost');
    // The reply never arrived; the operation is pending in the lane, not undone.
    const pending = await viaMcp(f, f.main, 'operationStatus', { operationId: request.operationId }, f.reader.token);
    expect(pending.env.result.receipt.state).toBe('pending');
    // An identical retry joins it rather than racing it.
    const joined = viaMcp(f, f.main, 'setMeta', request);
    release();
    const retried = await joined;
    expect(retried.env.receipt).toMatchObject({ state: 'committed', changed: true });
    const receipt = (await (await fetch(`${f.service.http.url}/v1/graphs/${f.main.graphId}/operations/${request.operationId}`, { headers: { authorization: `Bearer ${f.reader.token}` } })).json()) as any;
    expect(receipt.result.receipt).toEqual(retried.env.receipt);
    const later = await viaHttp(f, f.main, 'setMeta', request);
    expect(later.env.receipt).toEqual(retried.env.receipt);
    expect(commits(f)).toBe(count + 1);
    expect((await resolve(f, f.main, node.fm.id)).fm.meta).toEqual({ owner: 'team' });
  });

  it('refuses structural writes to a read-only key and a stale generation, without reservation', async () => {
    const f = await fixture();
    const node = await create(f, f.main, { title: 'Tiered' });
    const reserved = journalCount(f);
    for (const via of ['http', 'mcp'] as const) {
      const denied = await call(via, f, f.main, 'archive', write(f.main, { nodeId: node.fm.id, expectVersion: archivedVersion(node.fm) }), f.reader.token);
      expect(denied.env.error.code).toBe('ORK_SCOPE_DENIED');
    }
    expect(journalCount(f)).toBe(reserved);
    const stale = await viaMcp(f, f.main, 'archive', { ...write(f.main, { nodeId: node.fm.id, expectVersion: archivedVersion(node.fm) }), expectGeneration: f.other.generation });
    expect([stale.env.error.code, stale.env.receipt]).toEqual(['ORK_STALE_GENERATION', undefined]);
    expect(journalCount(f)).toBe(reserved);
    expect((await resolve(f, f.main, node.fm.id)).fm.archived).toBeUndefined();
  });
});
