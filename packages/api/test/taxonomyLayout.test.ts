import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { openClientPersistence } from '@ork/core/client-persistence';
import { SNAPSHOT_VERSION, parseOperationMarker, seedTypeNames, serviceHostPath, type TabSnapshot } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import {
  ABSENT_OBJECT_VERSION,
  OPERATION_NAMES,
  RemoteClient,
  RemoteError,
  layoutVersionOf,
  negotiate,
  parseCapabilities,
  parseEnvelope,
  type RemoteFetch,
} from '@ork/core/remote';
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
 * Mutate taxonomy and graph-owned layout through shared authority (ticket
 * `01M44WR8TY`, specification `01M44SZ5ZZ` §4–§6): `addTypes`,
 * `adoptSeedTypes` and `writeLayout` through both transports.
 *
 * Real things throughout, as in the claims and HTTP suites: managed homes
 * with protected SQLite metadata and witness, the native supervised runner
 * and Git, a registered and activated disposable graph (the GitHub App is the
 * in-memory `FakeGitHub`), real named keys issued over the private socket, the
 * service's own loopback HTTP ingress and a disposable MCP ingress over the
 * same GraphService. A write through one transport is read back through the
 * other. Every graph, key and home is a fixture.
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
  box = await mkdtemp(join(tmpdir(), 'ork-taxonomy-layout-'));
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
  return { home: roots.home, options, service: service!, mcp: mcpOver(service!), graphId: reg.registration.graphId, generation: act.generation, writer, reader, admin };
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

async function receipt(f: Fixture, operationId: string, token = f.reader.token): Promise<{ status: number; json: any }> {
  return send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${operationId}`, { headers: { authorization: `Bearer ${token}` } });
}

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const repoOf = (f: Fixture): string => join(f.home, 'graphs', f.graphId, 'repo');
const worktreeOf = (f: Fixture): string => f.service.managed.graph(f.graphId).worktree;
const headOf = (f: Fixture): string => git(repoOf(f), 'rev-parse', 'refs/heads/orchestrator');
const commitCount = (f: Fixture): number => Number(git(repoOf(f), 'rev-list', '--count', 'refs/heads/orchestrator'));
const metadata = <T>(f: Fixture, sql: string, ...params: string[]): T =>
  f.service.managed.metadata.read((db) => db.query(sql).get(...params)) as T;
const audits = (f: Fixture, operationId: string): Array<Record<string, any>> =>
  f.service.managed.metadata.read((db) =>
    db.query('select action, outcome, actor_id, error_code, detail from audit_event where detail like ? order by position').all(`%${operationId}%`),
  ) as Array<Record<string, any>>;
const obligations = (f: Fixture) => ({
  accepted: metadata<{ h: string }>(f, 'select accepted_head as h from graph_enrollment where graph_id = ?', f.graphId).h,
  target: metadata<{ t: string } | null>(f, 'select target_revision as t from graph_publication where graph_id = ?', f.graphId)?.t ?? null,
  needed: Number(metadata<{ n: number }>(f, 'select needed as n from recovery_sequence where scope = ?', `graph:${f.graphId}`).n),
  operations: Number(metadata<{ c: number }>(f, 'select count(*) as c from operation_journal where graph_id = ?', f.graphId).c),
});

const ORIGIN = 'https://ork.fixture.invalid';
function remoteClient(f: Fixture, token = f.writer.token): RemoteClient {
  const toLoopback: RemoteFetch = async (url, init) => {
    if (!url.startsWith(`${ORIGIN}/`)) throw new Error(`the fixture only carries ${ORIGIN}`);
    return fetch(`${f.service.http.url}${url.slice(ORIGIN.length)}`, init);
  };
  return new RemoteClient({ origin: ORIGIN, serviceId: f.service.managed.serviceId, credential: async () => token, fetch: toLoopback });
}

async function configVersion(f: Fixture): Promise<string> {
  return (await http(f, 'info', {}, f.reader.token)).env.result.configVersion;
}

const LAYOUT = { nodes: { root: { x: 10, y: 20 } }, viewMode: 'nested' };
const layoutBytes = (layout: unknown): string => `${JSON.stringify(layout, null, 2)}\n`;

// ── the suite ─────────────────────────────────────────────────────────

describe.skipIf(!READY)('taxonomy and graph-owned layout over HTTP and MCP', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  });

  it('serves and advertises the three artifact writes, as MCP tools too — and nothing that replaces config or uploads files', async () => {
    for (const name of ['writeLayout', 'addTypes', 'adoptSeedTypes']) expect(SERVED_OPERATIONS).toContain(name);
    const caps = parseCapabilities((await send(`${f.service.http.url}/v1/capabilities`, { headers: { authorization: `Bearer ${f.reader.token}` } })).json.result);
    expect(caps.operations).toEqual(expect.arrayContaining(['writeLayout', 'addTypes', 'adoptSeedTypes', 'readLayout', 'info']));
    expect(caps.preconditions).toEqual(['body-v1', 'object-v1']);
    for (const name of ['writeLayout', 'addTypes', 'adoptSeedTypes'] as const) expect(negotiate(caps, { operations: [name] }), name).toMatchObject({ ok: true });
    // Context stays deferred; no catalogue operation replaces configuration or uploads prompts, assets or files.
    expect(caps.operations).not.toContain('context');
    expect(OPERATION_NAMES.filter((name) => /config|prompt|asset|upload|file/i.test(name) && !/^read/.test(name))).toEqual([]);
    const listed = await send(f.mcp.url, {
      method: 'POST',
      headers: { accept: ACCEPT, 'content-type': 'application/json', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION, authorization: `Bearer ${f.reader.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const tools = (listed.json.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['ork_write_layout', 'ork_add_types', 'ork_adopt_seed_types']));
    expect(tools).not.toContain('ork_context');
  });

  it('addTypes commits one marked config change atomically, visible through MCP reads and usable at once', async () => {
    const before = await configVersion(f);
    const head = headOf(f);
    const was = obligations(f);
    const added = await http(f, 'addTypes', { ...writeArgs(f), names: ['widget', 'gadget'], expectConfigVersion: before });
    expect(added.status, JSON.stringify(added.env)).toBe(200);
    expect(added.env.receipt).toMatchObject({ state: 'committed', changed: true, affectedIds: [] });
    expect(added.env.result.added).toEqual(['gadget', 'widget']);
    expect(added.env.result.configVersion).not.toBe(before);
    // One commit, one file, its marker inside it, on the starting revision.
    expect(commitCount(f)).toBe(Number(git(repoOf(f), 'rev-list', '--count', head)) + 1);
    const revision = headOf(f);
    expect(added.env.revision).toBe(revision);
    expect(git(repoOf(f), 'show', '--name-only', '--format=%s', revision).split('\n')).toEqual(['config: add types gadget, widget', '', 'config.yml']);
    expect(parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', revision))).toMatchObject({
      operation: 'addTypes',
      operationId: added.env.receipt.operationId,
      parentRevision: head,
      affectedIds: [],
      reservedIds: [],
    });
    // Receipt, audit, accepted head, publication target and recovery-needed sequence, finalized together.
    const now = obligations(f);
    expect(now).toMatchObject({ accepted: revision, target: revision });
    expect(now.needed).toBeGreaterThan(was.needed);
    expect(audits(f, added.env.receipt.operationId)).toEqual([expect.objectContaining({ action: 'graph.addTypes', outcome: 'succeeded' })]);
    // The other transport reads the new taxonomy at the new revision, with the version the write answered.
    const info = await mcp(f, 'ork_info', {}, f.reader.token);
    expect(info.env.revision).toBe(revision);
    expect(info.env.result.configVersion).toBe(added.env.result.configVersion);
    expect(Object.keys(info.env.result.config.types)).toEqual(expect.arrayContaining(['widget', 'gadget']));
    // And the type is live taxonomy for the next write, through MCP.
    const made = await mcp(f, 'ork_create', { ...writeArgs(f), type: 'widget', title: 'A widget' });
    expect(made.isError, JSON.stringify(made.env)).toBe(false);
    expect(made.env.result.type).toBe('widget');
  });

  it('already-present additions and an adopt with nothing missing are durable no-op receipts with no commit', async () => {
    const version = await configVersion(f);
    const head = headOf(f);
    const count = commitCount(f);
    const was = obligations(f);
    const present = await mcp(f, 'ork_add_types', { ...writeArgs(f), names: ['feature', 'widget'], expectConfigVersion: version });
    expect(present.isError, JSON.stringify(present.env)).toBe(false);
    expect(present.env.receipt).toMatchObject({ state: 'committed', changed: false, revision: head, affectedIds: [] });
    expect(present.env.result).toEqual({ added: [], configVersion: version });
    const adopt = await http(f, 'adoptSeedTypes', { ...writeArgs(f), expectConfigVersion: version });
    expect(adopt.env.receipt).toMatchObject({ state: 'committed', changed: false, revision: head });
    expect(adopt.env.result).toEqual({ added: [], configVersion: version });
    expect(commitCount(f)).toBe(count);
    // Each no-op is durable: receipt lookup on the other transport, audit, and its recovery-needed sequence — but no publication target move.
    expect((await receipt(f, present.env.receipt.operationId)).json.result.receipt).toEqual(present.env.receipt);
    expect(audits(f, adopt.env.receipt.operationId)).toEqual([expect.objectContaining({ action: 'graph.adoptSeedTypes', outcome: 'succeeded' })]);
    const now = obligations(f);
    expect(now.needed).toBe(was.needed + 2);
    expect(now.target).toBe(was.target);
    expect(now.operations).toBe(was.operations + 2);
    // A fresh graph already holds every seed type.
    const info = await http(f, 'info', {}, f.reader.token);
    expect(Object.keys(info.env.result.config.types)).toEqual(expect.arrayContaining(seedTypeNames()));
  });

  it('ork_add_types adds a type with its declared statuses, advertised as typeStatuses; a declaration for an existing type refuses', async () => {
    const caps = parseCapabilities((await send(`${f.service.http.url}/v1/capabilities`, { headers: { authorization: `Bearer ${f.reader.token}` } })).json.result);
    expect(caps.features).toContain('typeStatuses');
    expect(negotiate(caps, { operations: ['addTypes'], features: ['typeStatuses'] })).toMatchObject({ ok: true });
    const memory = [
      { name: 'active', category: 'active' },
      { name: 'superseded', category: 'done' },
      { name: 'retired', category: 'dropped' },
    ];
    const before = await configVersion(f);
    const added = await mcp(f, 'ork_add_types', { ...writeArgs(f), names: ['memory'], statuses: { memory }, expectConfigVersion: before });
    expect(added.isError, JSON.stringify(added.env)).toBe(false);
    expect(added.env.receipt).toMatchObject({ state: 'committed', changed: true });
    expect(added.env.result.added).toEqual(['memory']);
    const info = await mcp(f, 'ork_info', {}, f.reader.token);
    expect(info.env.result.config.types.memory.statuses).toEqual(memory);
    expect(info.env.result.config.types.memory.actionable).toBeUndefined();
    const made = await mcp(f, 'ork_create', { ...writeArgs(f), type: 'memory', title: 'A memory', meta: { scope: 'global', provenance: 'explicit', confirmedAt: '2026-10-18T00:00:00.000Z' } });
    expect(made.isError, JSON.stringify(made.env)).toBe(false);
    expect(made.env.result.type).toBe('memory');
    const born = await mcp(f, 'ork_resolve', { ref: made.env.result.nodeId }, f.reader.token);
    expect(born.env.result.node.fm).toMatchObject({ type: 'memory', status: 'active', meta: { scope: 'global', provenance: 'explicit' } });

    // No later edits: a declaration naming a type that exists refuses with the taxonomy-addition error, through either transport.
    const count = commitCount(f);
    const version = await configVersion(f);
    for (const name of ['memory', 'feature']) {
      const refused = await mcp(f, 'ork_add_types', { ...writeArgs(f), names: [name], statuses: { [name]: memory }, expectConfigVersion: version });
      expect(refused.isError, name).toBe(true);
      // The service's fixed message for every validation refusal, an existing type's rule change included.
      expect(refused.env.error, name).toMatchObject({ code: 'ORK_VALIDATION', message: 'the request is invalid' });
      expect(refused.env.receipt, name).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_VALIDATION' });
    }
    const viaHttp = await http(f, 'addTypes', { ...writeArgs(f), names: ['memory'], statuses: { memory }, expectConfigVersion: version });
    expect(viaHttp.env.error.code).toBe('ORK_VALIDATION');
    // A declaration for a type not being added never reaches the store.
    const stray = await mcp(f, 'ork_add_types', { ...writeArgs(f), names: ['gizmo'], statuses: { memory }, expectConfigVersion: version });
    expect(stray.env.error).toMatchObject({ code: 'ORK_VALIDATION', details: { field: 'statuses' } });
    expect(commitCount(f)).toBe(count);
    expect(await configVersion(f)).toBe(version);
  });

  it('a stale configuration version conflicts with the current version, even for a would-be no-op, and writes nothing', async () => {
    const current = await configVersion(f);
    const stale = ABSENT_OBJECT_VERSION;
    const count = commitCount(f);
    const refused = await http(f, 'addTypes', { ...writeArgs(f), names: ['sprocket'], expectConfigVersion: stale });
    expect(refused.status).toBe(409);
    expect(refused.env.error).toMatchObject({ code: 'ORK_OBJECT_CONFLICT', details: { currentConfigVersion: current } });
    expect(refused.env.receipt).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_OBJECT_CONFLICT' });
    const noop = await mcp(f, 'ork_adopt_seed_types', { ...writeArgs(f), expectConfigVersion: stale });
    expect(noop.isError).toBe(true);
    expect(noop.env.error).toMatchObject({ code: 'ORK_OBJECT_CONFLICT', details: { currentConfigVersion: current } });
    expect(commitCount(f)).toBe(count);
    expect((await configVersion(f))).toBe(current);
  });

  it('missing preconditions, unknown fields and bad names refuse before anything is reserved', async () => {
    const was = obligations(f);
    const missing = await http(f, 'addTypes', { ...writeArgs(f), names: ['sprocket'] });
    expect(missing.status).toBe(428);
    expect(missing.env.error.code).toBe('ORK_PRECONDITION_REQUIRED');
    const noLayoutVersion = await http(f, 'writeLayout', { ...writeArgs(f), canvasId: 'main', layout: LAYOUT });
    expect(noLayoutVersion.env.error.code).toBe('ORK_PRECONDITION_REQUIRED');
    // Configuration is never replaced wholesale, and no write takes a path, prompt or asset.
    const version = await configVersion(f);
    for (const [name, extra] of [
      ['addTypes', { config: 'types: {}\n' }],
      ['adoptSeedTypes', { seed: 'types: {}\n' }],
      ['writeLayout', { path: '../config.yml' }],
      ['writeLayout', { prompt: 'x' }],
    ] as const) {
      const base =
        name === 'writeLayout'
          ? { canvasId: 'main', layout: LAYOUT, expectVersion: ABSENT_OBJECT_VERSION }
          : name === 'addTypes'
            ? { names: ['sprocket'], expectConfigVersion: version }
            : { expectConfigVersion: version };
      const reply = await http(f, name, { ...writeArgs(f), ...base, ...extra });
      expect(reply.status, `${name} ${JSON.stringify(extra)}`).toBe(400);
      expect(reply.env.error.code).toBe('ORK_BAD_REQUEST');
    }
    // A field another operation takes is still not this one's: adopt names no types.
    expect((await http(f, 'adoptSeedTypes', { ...writeArgs(f), names: ['sprocket'], expectConfigVersion: version })).env.error.code).toBe('ORK_VALIDATION');
    for (const canvasId of ['../config', '.hidden', 'a/b', '']) {
      const reply = await http(f, 'writeLayout', { ...writeArgs(f), canvasId, layout: LAYOUT, expectVersion: ABSENT_OBJECT_VERSION });
      expect(reply.env.error.code, canvasId).toBe('ORK_VALIDATION');
    }
    for (const names of [['Not-A-Type'], ['../x'], []]) {
      const reply = await http(f, 'addTypes', { ...writeArgs(f), names, expectConfigVersion: version });
      expect(reply.env.error.code, JSON.stringify(names)).toBe('ORK_VALIDATION');
    }
    const id = randomUUID();
    await http(f, 'addTypes', { ...writeArgs(f, id), names: ['sprocket'] });
    expect((await receipt(f, id)).json.error.code).toBe('ORK_OPERATION_NOT_FOUND');
    expect(obligations(f).operations).toBe(was.operations);
  });

  it('a read-only key cannot write taxonomy or layout', async () => {
    const version = await configVersion(f);
    const types = await http(f, 'addTypes', { ...writeArgs(f), names: ['sprocket'], expectConfigVersion: version }, f.reader.token);
    expect(types.status).toBe(403);
    expect(types.env.error.code).toBe('ORK_SCOPE_DENIED');
    const layout = await mcp(f, 'ork_write_layout', { ...writeArgs(f), canvasId: 'main', layout: LAYOUT, expectVersion: ABSENT_OBJECT_VERSION }, f.reader.token);
    expect(layout.isError).toBe(true);
    expect(layout.env.error.code).toBe('ORK_SCOPE_DENIED');
  });

  it('writeLayout compares the addressed canvas version, writes only that canvas, and reads back through the other transport', async () => {
    const absent = await mcp(f, 'ork_read_layout', { canvasId: 'main' }, f.reader.token);
    expect(absent.env.result).toEqual({ canvasId: 'main', layout: null, version: ABSENT_OBJECT_VERSION });
    const count = commitCount(f);
    const wrote = await http(f, 'writeLayout', { ...writeArgs(f), canvasId: 'main', layout: LAYOUT, expectVersion: ABSENT_OBJECT_VERSION });
    expect(wrote.status, JSON.stringify(wrote.env)).toBe(200);
    const version = layoutVersionOf(layoutBytes(LAYOUT));
    expect(wrote.env.result).toEqual({ canvasId: 'main', version });
    expect(wrote.env.receipt).toMatchObject({ state: 'committed', changed: true, affectedIds: [] });
    expect(commitCount(f)).toBe(count + 1);
    expect(git(repoOf(f), 'show', '--name-only', '--format=%s', 'refs/heads/orchestrator').split('\n')).toEqual(['layout: main', '', 'layout/main.json']);
    // The legacy file bytes, exactly as the local store has always written them.
    expect(git(repoOf(f), 'show', 'refs/heads/orchestrator:layout/main.json') + '\n').toBe(layoutBytes(LAYOUT));
    const read = await mcp(f, 'ork_read_layout', { canvasId: 'main' }, f.reader.token);
    expect(read.env.result).toEqual({ canvasId: 'main', layout: LAYOUT, version });
    expect(read.env.revision).toBe(wrote.env.revision);
    expect((await http(f, 'info', {}, f.reader.token)).env.result.artifacts.layouts).toEqual(expect.arrayContaining([{ canvasId: 'main' }]));

    // Another canvas is independent: its write neither needs nor moves main's version.
    const side = await mcp(f, 'ork_write_layout', { ...writeArgs(f), canvasId: 'side.v2', layout: { nodes: {} }, expectVersion: ABSENT_OBJECT_VERSION });
    expect(side.isError, JSON.stringify(side.env)).toBe(false);
    expect((await http(f, 'readLayout', { canvasId: 'main' }, f.reader.token)).env.result.version).toBe(version);

    // The stale version conflicts and reports the current one; nothing is written.
    const after = commitCount(f);
    const stale = await mcp(f, 'ork_write_layout', { ...writeArgs(f), canvasId: 'main', layout: { nodes: {} }, expectVersion: ABSENT_OBJECT_VERSION });
    expect(stale.isError).toBe(true);
    expect(stale.env.error).toMatchObject({ code: 'ORK_OBJECT_CONFLICT', details: { canvasId: 'main', currentVersion: version } });
    expect(stale.env.receipt).toMatchObject({ state: 'rejected', errorCode: 'ORK_OBJECT_CONFLICT' });
    // The same document again is a no-op: durable receipt, no commit.
    const same = await http(f, 'writeLayout', { ...writeArgs(f), canvasId: 'main', layout: { viewMode: 'nested', nodes: { root: { y: 20, x: 10 } } }, expectVersion: version });
    expect(same.env.receipt).toMatchObject({ state: 'committed', changed: false });
    expect(commitCount(f)).toBe(after);
    // A real change through the current version.
    const moved = await http(f, 'writeLayout', { ...writeArgs(f), canvasId: 'main', layout: { nodes: { root: { x: 1, y: 1 } } }, expectVersion: version });
    expect(moved.env.receipt).toMatchObject({ state: 'committed', changed: true });
    expect(commitCount(f)).toBe(after + 1);
  });

  it('a layout value is a JSON object, and a canvas differing only by case cannot alias another', async () => {
    const count = commitCount(f);
    for (const layout of [null, [1, 2], 'text', 3]) {
      const reply = await http(f, 'writeLayout', { ...writeArgs(f), canvasId: 'odd', layout, expectVersion: ABSENT_OBJECT_VERSION });
      expect(reply.status, JSON.stringify(layout)).toBe(400);
      expect(reply.env.error.code).toBe('ORK_VALIDATION');
      expect(reply.env.receipt).toMatchObject({ state: 'rejected', errorCode: 'ORK_VALIDATION' });
    }
    const main = (await http(f, 'readLayout', { canvasId: 'main' }, f.reader.token)).env.result;
    // Whatever version the alias names — none, or main's own, which is what a case-insensitive filesystem would
    // read through it — and on either transport, the alias is invalid rather than a conflict or a write to main.
    for (const expectVersion of [ABSENT_OBJECT_VERSION, main.version]) {
      const alias = await http(f, 'writeLayout', { ...writeArgs(f), canvasId: 'MAIN', layout: { nodes: {} }, expectVersion });
      expect(alias.env.error.code, expectVersion).toBe('ORK_VALIDATION');
      expect(alias.env.receipt).toMatchObject({ state: 'rejected', errorCode: 'ORK_VALIDATION' });
      const viaMcp = await mcp(f, 'ork_write_layout', { ...writeArgs(f), canvasId: 'Main', layout: { nodes: {} }, expectVersion });
      expect(viaMcp.env.error.code, expectVersion).toBe('ORK_VALIDATION');
      expect(viaMcp.env.receipt).toMatchObject({ state: 'rejected', errorCode: 'ORK_VALIDATION' });
    }
    expect((await http(f, 'readLayout', { canvasId: 'main' }, f.reader.token)).env.result).toEqual(main);
    expect(commitCount(f)).toBe(count);
    expect(readdirSync(join(worktreeOf(f), 'layout')).filter((name) => name.toLowerCase() === 'main.json')).toEqual(['main.json']);
  });

  it('RemoteClient negotiates and round-trips both kinds of artifact write; a conflict is a definite rejection', async () => {
    const client = remoteClient(f);
    const version = (await client.read<{ configVersion: string }>(f.graphId, 'info', {})).result.configVersion;
    const added = await client.write<{ added: string[]; configVersion: string }>(f.graphId, 'addTypes', { ...writeArgs(f), names: ['remote-type'], expectConfigVersion: version });
    expect(added.result.added).toEqual(['remote-type']);
    const conflict = await client.write(f.graphId, 'adoptSeedTypes', { ...writeArgs(f), expectConfigVersion: version }).catch((err) => err);
    expect(conflict).toBeInstanceOf(RemoteError);
    expect(conflict).toMatchObject({ code: 'ORK_OBJECT_CONFLICT', outcome: 'rejected' });
    const layout = await client.read<{ version: string }>(f.graphId, 'readLayout', { canvasId: 'remote' });
    const wrote = await client.write<{ version: string }>(f.graphId, 'writeLayout', { ...writeArgs(f), canvasId: 'remote', layout: { nodes: {} }, expectVersion: layout.result.version });
    expect(wrote.receipt).toMatchObject({ state: 'committed', changed: true });
  });

  it('a lost reply is answered by the identical retry and the receipt, before and after restart; a changed payload under the ID refuses', async () => {
    const version = await configVersion(f);
    const typesId = randomUUID();
    const typesArgs = { ...writeArgs(f, typesId), names: ['retried'], expectConfigVersion: version };
    const first = await http(f, 'addTypes', typesArgs);
    const count = commitCount(f);
    const layoutId = randomUUID();
    const layoutArgs = { ...writeArgs(f, layoutId), canvasId: 'retried', layout: LAYOUT, expectVersion: ABSENT_OBJECT_VERSION };
    const layout = await mcp(f, 'ork_write_layout', layoutArgs);
    const noopId = randomUUID();
    const noop = await http(f, 'adoptSeedTypes', { ...writeArgs(f, noopId), expectConfigVersion: first.env.result.configVersion });
    expect(noop.env.receipt).toMatchObject({ state: 'committed', changed: false });
    const committed = commitCount(f);
    expect(committed).toBe(count + 1);
    // Uncertain delivery: the same request again, across transports, is the same operation.
    expect((await mcp(f, 'ork_add_types', typesArgs)).env.receipt).toEqual(first.env.receipt);
    expect((await http(f, 'writeLayout', layoutArgs)).env.receipt).toEqual(layout.env.receipt);
    expect(commitCount(f)).toBe(committed);
    expect((await http(f, 'addTypes', { ...typesArgs, names: ['other'] })).env.error.code).toBe('ORK_OPERATION_ID_REUSED');

    f = await restart(f);
    for (const [id, env] of [
      [typesId, first.env],
      [layoutId, layout.env],
      [noopId, noop.env],
    ] as const) {
      expect((await receipt(f, id)).json.result.receipt).toEqual(env.receipt);
    }
    const again = await http(f, 'addTypes', typesArgs);
    expect(again.env.receipt).toEqual(first.env.receipt);
    expect(again.env.result).toEqual(first.env.result);
    expect((await mcp(f, 'ork_adopt_seed_types', { ...writeArgs(f, noopId), expectConfigVersion: first.env.result.configVersion })).env.receipt).toEqual(noop.env.receipt);
    expect(commitCount(f)).toBe(committed);
    // The new taxonomy and layout were loaded from the branch, not remembered.
    expect((await mcp(f, 'ork_read_layout', { canvasId: 'retried' }, f.reader.token)).env.result.layout).toEqual(LAYOUT);
    expect(Object.keys((await http(f, 'info', {}, f.reader.token)).env.result.config.types)).toContain('retried');
  });

  it('ordinary device tabs, camera and preferences are device state: no graph operation, receipt or commit', async () => {
    const head = headOf(f);
    const count = commitCount(f);
    const was = obligations(f);
    const layouts = readdirSync(join(worktreeOf(f), 'layout')).sort();
    const deviceRoot = join(box, `device-${(n += 1)}`);
    const device = openClientPersistence(deviceRoot);
    const ref = { serviceId: f.service.managed.serviceId, graphId: f.graphId };
    const tabs: TabSnapshot = {
      v: SNAPSHOT_VERSION,
      tabs: [
        {
          id: 't1',
          focus: '01M44WR8TYBBKERQKYC7F2YY97',
          sel: null,
          mode: null,
          viewport: { x: 120, y: -40, zoom: 0.75 },
          filter: { statuses: [], types: [], needsMe: false, frontier: false, touchedWithin: null, text: '', neighbourhood: null },
        },
      ],
      activeId: 't1',
      mru: [],
    };
    device.patchState({ open: [ref], selected: ref, preferences: { terminalWidth: 640 } });
    device.writeView(ref, { tabs, presentation: { viewMode: 'tree', showArchived: true } });
    expect(device.readView(ref)).toMatchObject({ view: { tabs, presentation: { viewMode: 'tree', showArchived: true } } });
    // The graph saw nothing: same head, commits, journal, obligations and layout artifacts.
    expect(headOf(f)).toBe(head);
    expect(commitCount(f)).toBe(count);
    expect(obligations(f)).toEqual(was);
    expect(readdirSync(join(worktreeOf(f), 'layout')).sort()).toEqual(layouts);
    // And ClientPersistence has no route to these graph operations at all.
    const dir = join(__dirname, '..', '..', 'core', 'src', 'clientPersistence');
    for (const file of readdirSync(dir)) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect(source, file).not.toMatch(/writeLayout|addTypes|adoptSeedTypes|serverWrite/);
    }
    // The state went where device state goes: the device's own private files.
    expect(existsSync(deviceRoot)).toBe(true);
  });
});
