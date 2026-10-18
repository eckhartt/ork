import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import {
  DirectClient,
  SERVER_MANIFEST_FORMAT,
  newUlid,
  parseNodeHistory,
  serializeNodeFile,
  serviceHostPath,
  type GraphSnapshot,
  type NodeFrontmatter,
  type OrkNode,
  type ServerMutationOutcome,
} from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import {
  ABSENT,
  ASSET_ID_RE,
  HISTORY_PAGE_DEFAULT,
  artifactVersion,
  backlinksOf,
  backlinksResult,
  evaluateList,
  listJson,
  normalizeListQuery,
  evaluateSearch,
  exportResult,
  frontierOf,
  frontierResult,
  mcpToolFields,
  normalizeSearchQuery,
  parseCapabilities,
  parseEnvelope,
  parseGraphList,
  present,
  searchResult,
  snapshotResult,
} from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  ENVELOPE_SCHEMA,
  namedKeyCarrier,
  objectSchemaOf,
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
 * Complete revision-consistent graph queries, history and artifacts (ticket
 * `01M44WR3DT`, specification `01M44SZ5ZZ` §4, §5).
 *
 * Real things throughout: managed homes with protected metadata, the native
 * supervised runner and Git, two registered and activated disposable graphs
 * (the GitHub App is the in-memory `FakeGitHub`), real named keys over the
 * private socket, the service's own HTTP ingress and a disposable MCP ingress
 * over the same GraphService.
 *
 * The graphs are seeded the way imported history arrives: committed files on
 * the data branch and the accepted head moved to them before anything reads
 * the graph — archived, frozen and app-authored records, a file the loader
 * refuses, a hand-named node, prompts, layouts and assets, and in both graphs
 * a node with the very same ID.
 *
 * The local reference is the local client: a `DirectClient` over the same
 * graph's store — the snapshot, history, activity, prompt and layout reads the
 * CLI and daemon answer from — with the shared adapter and result builders the
 * CLI prints with. Orderings are staged by explicit holds, never sleeps.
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
  box = await mkdtemp(join(tmpdir(), 'ork-reads-'));
});

afterAll(async () => {
  for (const m of ingresses) await m.stop().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

// ── seeded content ────────────────────────────────────────────────────

/** IDs shared by both graphs' seeds: the same node ID lives in each. */
const SHARED = newUlid();

interface Seeded {
  shared: string;
  group: string;
  takeable: string;
  blocked: string;
  blocker: string;
  archived: string;
  /** A planned doc under the archived node: a named root that fails the archived gate still anchors. */
  underArchived: string;
  ruled: string;
  session: string;
  hand: string;
}

const node = (fm: Partial<NodeFrontmatter> & { id: string; type: string; title: string; status: string }, body: string): string =>
  serializeNodeFile(fm as NodeFrontmatter, body);

/** A binary asset: every byte value, so a text round trip would show. */
const LOGO = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
const PROMPT = 'Custom prompt — ünïcödé\n\nwith {{title}}\n';

function seedFiles(label: string): { files: Record<string, string | Buffer>; ids: Seeded } {
  const ids: Seeded = {
    shared: SHARED,
    group: newUlid(),
    takeable: newUlid(),
    blocked: newUlid(),
    blocker: newUlid(),
    archived: newUlid(),
    underArchived: newUlid(),
    ruled: newUlid(),
    session: newUlid(),
    hand: newUlid(),
  };
  const files: Record<string, string | Buffer> = {
    [`nodes/${ids.shared}-shared.md`]: node({ id: ids.shared, type: 'feature', title: `Shared ID in ${label}`, status: 'todo' }, `the ${label} needle body`),
    [`nodes/${ids.group}-the-map.md`]: node({ id: ids.group, type: 'group', title: 'The map', status: 'active' }, 'map body'),
    [`nodes/${ids.takeable}-takeable.md`]: node({ id: ids.takeable, type: 'feature', title: 'Takeable', status: 'todo', parent: ids.group }, 'ready'),
    [`nodes/${ids.blocked}-blocked.md`]: node({ id: ids.blocked, type: 'feature', title: 'Blocked', status: 'todo', parent: ids.group }, 'waiting'),
    [`nodes/${ids.blocker}-blocker.md`]: node(
      { id: ids.blocker, type: 'feature', title: 'Blocker', status: 'active', parent: ids.group, edges: [{ type: 'blocks', to: ids.blocked }] },
      'in play, mentions the needle',
    ),
    [`nodes/${ids.archived}-archived.md`]: node(
      { id: ids.archived, type: 'feature', title: 'Archived needle', status: 'todo', parent: ids.group, archived: true, edges: [{ type: 'relates', to: ids.takeable }] },
      'archived',
    ),
    [`nodes/${ids.underArchived}-under-archived.md`]: node({ id: ids.underArchived, type: 'doc', title: 'Under the archive', status: 'planned', parent: ids.archived }, 'kept'),
    [`nodes/${ids.ruled}-ruled.md`]: node({ id: ids.ruled, type: 'decision', title: 'Ruled decision', status: 'ruled', parent: ids.group }, 'frozen ruling'),
    [`nodes/${ids.session}-closeout.md`]: node(
      { id: ids.session, type: 'session', title: 'Closeout', status: 'closed', parent: ids.takeable, edges: [{ type: 'relates', to: ids.takeable }] },
      'session record with the needle',
    ),
    [`nodes/hand-named-note.md`]: node({ id: ids.hand, type: 'doc', title: 'Hand named', status: 'living' }, 'hand'),
    'nodes/broken-file.md': '---\nid: not-a-ulid\ntitle: [unclosed\n---\nbroken\n',
    'prompts/custom.md': PROMPT,
    'layout/main.json': `${JSON.stringify({ nodes: { [ids.group]: { x: 1, y: 2 } } }, null, 2)}\n`,
    'layout/bad.json': '{ not json',
    'assets/logo': LOGO,
    'assets/logo.png': Buffer.from('png-ish'),
    'assets/sub/deep': 'nested',
  };
  return { files, ids };
}

/** Plain Git in the graph's worktree, as an importer's history would arrive — test fixture only. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync(GIT!, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Importer', '-c', 'user.email=importer@ork.invalid', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

/**
 * Commit `files` on the graph's data branch and record the commit as the
 * accepted head — before any authority has loaded the graph.
 */
function seed(service: ApiService, graphId: string, files: Record<string, string | Buffer>, symlinks: Record<string, string> = {}): string {
  const graph = service.managed.graph(graphId);
  const before = git(graph.worktree, 'rev-parse', 'HEAD');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(graph.worktree, path)), { recursive: true });
    writeFileSync(join(graph.worktree, path), content);
  }
  for (const [path, target] of Object.entries(symlinks)) symlinkSync(target, join(graph.worktree, path));
  git(graph.worktree, 'add', '-A');
  git(graph.worktree, 'commit', '-q', '--no-verify', '-m', 'import: seeded history');
  const after = git(graph.worktree, 'rev-parse', 'HEAD');
  service.managed.recordAcceptedHead(graphId, before, after);
  return after;
}

// ── the fixture ───────────────────────────────────────────────────────

interface Holds {
  outcome: ((operationId: string, o: ServerMutationOutcome<OrkNode>) => ServerMutationOutcome<OrkNode> | Promise<ServerMutationOutcome<OrkNode>>) | null;
  beforeRespond: (() => void | Promise<void>) | null;
}

interface Fixture {
  service: ApiService;
  mcp: McpIngress;
  /** The seeded graph. */
  graphId: string;
  /** The second seeded graph, registered later, with the same shared node ID. */
  otherId: string;
  /** A third graph, registered and activated, never written. */
  emptyId: string;
  generation: string;
  otherGeneration: string;
  emptyGeneration: string;
  ids: Seeded;
  otherIds: Seeded;
  writer: IssuedKey;
  reader: IssuedKey;
  holds: Holds;
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<unknown>;
}

async function fixture(): Promise<Fixture> {
  const gh = new FakeGitHub()
    .install('7001')
    .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' })
    .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'fork' })
    .grant('7001', { repositoryId: '1003', owner: 'acme', name: 'empty' });
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  const holds: Holds = { outcome: null, beforeRespond: null };
  const authorityFaults: AuthorityFaults = { outcome: (id, o) => (holds.outcome === null ? o : holds.outcome(id, o)) };
  const options: ApiServiceOptions = {
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    github: gh,
    reconcileIntervalMs: 0,
    authorityFaults,
    http: { beforeRespond: async () => holds.beforeRespond?.() },
  };
  const { service, diagnosis } = await startApiService(options);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);
  const writer = (await admin('keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin('keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;

  const register = async (repository: string) => {
    const reg = await service!.registry.register(ADMIN, { repository });
    const act = await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
    return { graphId: reg.registration.graphId, generation: act.generation };
  };
  const a = await register('acme/plans');
  const seededA = seedFiles('A');
  seed(service!, a.graphId, seededA.files, { 'assets/link': '/etc/passwd' });
  // Registered after the keys were issued: service-wide keys reach it too.
  const b = await register('acme/fork');
  const seededB = seedFiles('B');
  seed(service!, b.graphId, seededB.files);
  const empty = await register('acme/empty');

  const mcp = startMcpIngress({
    serviceId: service!.managed.serviceId,
    authorizer: service!.authorizer,
    directory: service!.directory,
    capabilities: service!.capabilities,
    graphs: service!.graphs,
    carrier: namedKeyCarrier(service!.authorizer),
    beforeRespond: async () => holds.beforeRespond?.(),
  });
  ingresses.push(mcp);
  return {
    service: service!,
    mcp,
    graphId: a.graphId,
    otherId: b.graphId,
    emptyId: empty.graphId,
    generation: a.generation,
    otherGeneration: b.generation,
    emptyGeneration: empty.generation,
    ids: seededA.ids,
    otherIds: seededB.ids,
    writer,
    reader,
    holds,
    admin,
  };
}

// ── speaking to both transports ──────────────────────────────────────

const validateEnvelope = new AjvJsonSchemaValidator().getValidator(ENVELOPE_SCHEMA as never);

async function viaHttp(f: Fixture, graphId: string, name: string, body: Record<string, unknown>, token = f.reader.token): Promise<{ status: number; env: any }> {
  const res = await fetch(`${f.service.http.url}/v1/graphs/${graphId}/operations/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const env = JSON.parse(await res.text());
  parseEnvelope(env, 'strict');
  return { status: res.status, env };
}

let rpcId = 0;
/** A `tools/call` over raw JSON-RPC; the envelope must parse strictly and satisfy the advertised output schema. */
async function viaMcp(f: Fixture, graphId: string, name: string, args: Record<string, unknown>, token = f.reader.token): Promise<{ env: any; rpcError?: any }> {
  const tool = `ork_${name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
  const res = await fetch(f.mcp.url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/call', params: { name: tool, arguments: { graphId, ...args } } }),
  });
  const reply = JSON.parse(await res.text());
  if (reply.error !== undefined) return { env: null, rpcError: reply.error };
  const env = reply.result.structuredContent;
  parseEnvelope(env, 'strict');
  const check = validateEnvelope(env);
  expect(check.valid, check.errorMessage).toBe(true);
  expect(JSON.parse(reply.result.content[0].text)).toEqual(env);
  return { env };
}

/** The same read over both adapters: identical envelopes, returned once. */
async function both(f: Fixture, graphId: string, name: string, args: Record<string, unknown> = {}, token = f.reader.token): Promise<any> {
  const http = await viaHttp(f, graphId, name, args, token);
  const mcp = await viaMcp(f, graphId, name, args, token);
  expect(mcp.env, `${name} over MCP equals HTTP`).toEqual(http.env);
  return http.env;
}

function ok(env: any): any {
  expect(env.ok, JSON.stringify(env.error)).toBe(true);
  return env;
}

function refused(env: any, code: string): void {
  expect(env.ok).toBe(false);
  expect(env.error.code).toBe(code);
}

/** The local client over the same graph's store: what the CLI and the daemon answer from. */
async function local(f: Fixture, graphId: string): Promise<DirectClient> {
  const store = await f.service.managed
    .graph(graphId)
    .store({ serverAuthority: { serviceId: f.service.managed.serviceId, graphId } });
  return new DirectClient(store);
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const headOf = (f: Fixture, graphId: string): string => git(f.service.managed.graph(graphId).worktree, 'rev-parse', 'HEAD');

async function setBody(f: Fixture, graphId: string, generation: string, nodeId: string, body: string): Promise<any> {
  const current = ok((await viaHttp(f, graphId, 'body', { nodeId })).env).result.bodyVersion;
  return ok(
    (await viaHttp(f, graphId, 'setBody', { expectGeneration: generation, operationId: randomUUID(), nodeId, body, expectBodyVersion: current }, f.writer.token)).env,
  );
}

// ── the tests ─────────────────────────────────────────────────────────

describe.skipIf(!READY)('an empty graph is readable, and its generation lets the first root node in', () => {
  it('info and snapshot name the generation and revision of a graph with no node; a root create observing it commits', async () => {
    const f = await fixture();
    const info = ok(await both(f, f.emptyId, 'info'));
    expect(info).toMatchObject({ graphId: f.emptyId, generation: f.emptyGeneration, serviceId: f.service.managed.serviceId });
    expect(info.revision).toBe(headOf(f, f.emptyId));
    expect(Object.keys(info.result)).toEqual(['config', 'configVersion', 'artifacts']);
    expect(info.result.configVersion).toBe(artifactVersion(present(info.result.config)));
    expect(info.result.artifacts.layouts).toEqual([]);
    expect(info.result.artifacts.assets).toEqual([]);
    expect(info.result.artifacts.unaddressable).toBe(0);
    expect(JSON.stringify(info)).not.toContain(f.service.managed.graph(f.emptyId).worktree);
    const snapshot = ok(await both(f, f.emptyId, 'snapshot'));
    expect(snapshot.result).toEqual({ nodes: [], problems: [] });
    expect([snapshot.generation, snapshot.revision]).toEqual([info.generation, info.revision]);

    // No node to read, no parent to resolve: the generation comes from info alone.
    const operationId = randomUUID();
    const created = ok(
      (await viaHttp(f, f.emptyId, 'create', { expectGeneration: info.generation, operationId, type: 'group', title: 'First root' }, f.writer.token)).env,
    );
    expect(created.receipt).toMatchObject({ operationId, state: 'committed', changed: true });
    const after = ok(await both(f, f.emptyId, 'snapshot'));
    expect(after.revision).toBe(created.revision);
    expect(after.result.nodes.map((n: any) => [n.fm.title, n.fm.parent ?? null])).toEqual([['First root', null]]);

    // A stale expectation is refused on reads too, naming the current generation.
    const stale = await viaHttp(f, f.emptyId, 'info', { expectGeneration: 'not-the-generation' });
    expect(stale.status).toBe(409);
    refused(stale.env, 'ORK_STALE_GENERATION');
    expect(stale.env.error.details.currentGeneration).toBe(f.emptyGeneration);
  });
});

describe.skipIf(!READY)('the read catalogue answers from one committed revision, as the local adapter does', () => {
  it('MCP tool input schemas are the updated contract: frontier takes blocked, asset IDs take the dotted grammar', async () => {
    const f = await fixture();
    const res = await fetch(f.mcp.url, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION, authorization: `Bearer ${f.reader.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/list', params: {} }),
    });
    const tools: Array<{ name: string; inputSchema: any }> = JSON.parse(await res.text()).result.tools;
    const schemaOf = (name: string) => tools.find((t) => t.name === name)!.inputSchema;
    expect(schemaOf('ork_frontier')).toEqual(objectSchemaOf(mcpToolFields('frontier')));
    expect(schemaOf('ork_frontier').properties.blocked).toMatchObject({ type: 'boolean' });
    expect(schemaOf('ork_read_asset')).toEqual(objectSchemaOf(mcpToolFields('readAsset')));
    expect(schemaOf('ork_read_asset').properties.assetId.pattern).toBe(ASSET_ID_RE.source);
    const validate = new AjvJsonSchemaValidator().getValidator(schemaOf('ork_read_asset'));
    expect(validate({ graphId: f.graphId, assetId: 'logo.png' }).valid).toBe(true);
    for (const assetId of ['.', '..', '.gitkeep', 'a/b', '../x']) expect(validate({ graphId: f.graphId, assetId }).valid, assetId).toBe(false);
  });

  it('capabilities advertise the served catalogue and history cursors; context is deferred, not served', async () => {
    const f = await fixture();
    const caps = await fetch(`${f.service.http.url}/v1/capabilities`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    const parsed = parseCapabilities((await caps.json()).result);
    for (const name of ['info', 'snapshot', 'search', 'list', 'frontier', 'backlinks', 'export', 'nodeHistory', 'activityLog', 'readPrompt', 'readLayout', 'readAsset']) {
      expect(parsed.operations).toContain(name);
    }
    expect(parsed.operations).not.toContain('context');
    // `typeStatuses`: addTypes takes a new type's declared statuses (`01M57E7JQJ`).
    expect(parsed.features).toEqual(['historyCursor', 'typeStatuses']);
    expect(parsed.features).not.toContain('publicationStatus');
    const http = await viaHttp(f, f.graphId, 'context', { nodeId: f.ids.group });
    expect(http.status).toBe(409);
    refused(http.env, 'ORK_CAPABILITY_UNSUPPORTED');
    expect((await viaMcp(f, f.graphId, 'context', { nodeId: f.ids.group })).rpcError?.code).toBe(-32602);
  });

  it('snapshot, info, search, frontier, backlinks and export equal the local client through the shared adapter', async () => {
    const f = await fixture();
    const client = await local(f, f.graphId);
    const head = headOf(f, f.graphId);
    const localSnapshot: GraphSnapshot = json(await client.snapshot());
    const localConfig = json((await client.info()).config);

    const snapshot = ok(await both(f, f.graphId, 'snapshot'));
    expect([snapshot.graphId, snapshot.generation, snapshot.revision]).toEqual([f.graphId, f.generation, head]);
    expect(snapshot.result).toEqual(json(snapshotResult(localSnapshot)));
    // Complete and unfiltered: archived, frozen, app-authored and hand-named nodes, and the loader's problem.
    const ids = snapshot.result.nodes.map((n: any) => n.fm.id);
    for (const id of Object.values(f.ids)) expect(ids).toContain(id);
    expect(snapshot.result.problems.map((p: any) => p.file)).toEqual(['nodes/broken-file.md']);
    const archived = snapshot.result.nodes.find((n: any) => n.fm.id === f.ids.archived);
    expect(archived.derived.archived).toBe(true);
    expect(snapshot.result.nodes.find((n: any) => n.fm.id === f.ids.blocked).derived.blockers).toEqual([f.ids.blocker]);
    // Recency at this revision, for every node, as the local recency pass gives it.
    expect(snapshot.result.nodes.filter((n: any) => n.derived.lastActivity === null)).toEqual([]);

    const info = ok(await both(f, f.graphId, 'info'));
    expect(info.revision).toBe(head);
    expect(info.result.config).toEqual(localConfig);
    expect(info.result.artifacts).toEqual({
      prompts: expect.arrayContaining([{ name: 'custom.md' }, { name: 'close.md' }]),
      layouts: [{ canvasId: 'bad' }, { canvasId: 'main' }],
      assets: [{ assetId: 'logo' }, { assetId: 'logo.png' }],
      // assets/link (a symlink) and assets/sub/deep: present, counted, not nameable.
      unaddressable: 2,
    });

    // search: no hidden-type gate, its own archived axis.
    for (const input of [{ query: 'needle' }, { query: 'NEEDLE', archived: 'include' }, { query: 'needle', archived: 'only' }, { query: f.ids.shared.slice(0, 8).toLowerCase() }]) {
      const remote = ok(await both(f, f.graphId, 'search', input));
      expect(remote.result, JSON.stringify(input)).toEqual(json(searchResult(input.query, evaluateSearch(localSnapshot, normalizeSearchQuery(input)))));
      expect(remote.revision).toBe(head);
    }
    const sessionHit = ok(await both(f, f.graphId, 'search', { query: 'session record' }));
    expect(sessionHit.result.results.map((r: any) => r.id)).toEqual([f.ids.session]);
    expect(ok(await both(f, f.graphId, 'search', { query: 'Archived needle' })).result.count).toBe(0);

    // frontier: core takeability under a map, its whole subtree, and from the roots.
    const config = (await client.info()).config;
    for (const [input, root] of [[{ rootRef: f.ids.group }, f.ids.group], [{ rootRef: 'the-map', recursive: true }, f.ids.group], [{}, null]] as const) {
      const remote = ok(await both(f, f.graphId, 'frontier', input));
      const entries = frontierOf(localSnapshot, root, config, { tree: (input as any).recursive === true });
      expect(remote.result).toEqual(json(frontierResult(root, 'frontier', entries)));
    }
    expect(ok(await both(f, f.graphId, 'frontier', { rootRef: f.ids.group })).result.nodes.map((n: any) => n.id)).toEqual([f.ids.takeable]);
    // --blocked: the same evaluator's complement, as `ork frontier --blocked --json` prints it.
    for (const [input, root] of [[{ rootRef: f.ids.group, blocked: true }, f.ids.group], [{ blocked: true, recursive: true }, null]] as const) {
      const remote = ok(await both(f, f.graphId, 'frontier', input));
      const entries = frontierOf(localSnapshot, root, config, { tree: (input as any).recursive === true, blocked: true });
      expect(remote.result).toEqual(json(frontierResult(root, 'blocked', entries)));
    }
    expect(ok(await both(f, f.graphId, 'frontier', { rootRef: f.ids.group, blocked: true })).result).toMatchObject({
      mode: 'blocked',
      nodes: [expect.objectContaining({ id: f.ids.blocked, blockers: [f.ids.blocker] })],
    });

    // backlinks: every incoming edge, archived and hidden sources included.
    const links = ok(await both(f, f.graphId, 'backlinks', { nodeId: f.ids.takeable }));
    expect(links.result).toEqual(json(backlinksResult(f.ids.takeable, backlinksOf(localSnapshot, f.ids.takeable))));
    expect(links.result.backlinks.map((b: any) => b.id).sort()).toEqual([f.ids.archived, f.ids.session].sort());

    // export: complete, no paths — the local document minus the checkout's own.
    const exported = ok(await both(f, f.graphId, 'export'));
    expect(exported.result).toEqual(json(exportResult(config, localSnapshot)));
    expect(JSON.stringify(exported)).not.toContain(f.service.managed.graph(f.graphId).worktree);
    expect(exported.result.problems).toHaveLength(1);
  });

  it('list is `ork ls --json` exactly: visibility gates, explicit types, root anchoring and the ruled hidden count', async () => {
    const f = await fixture();
    const client = await local(f, f.graphId);
    const localSnapshot: GraphSnapshot = json(await client.snapshot());
    const config = (await client.info()).config;
    // `ork ls [ref] [flags] --json` is evaluateList over the local snapshot, printed by listJson (cli listing.ts).
    const cases: Array<[Record<string, unknown>, string | null]> = [
      [{}, null], // ork ls
      [{ rootRef: 'the-map' }, f.ids.group], // ork ls the-map
      [{ rootRef: 'the-map', recursive: true }, f.ids.group], // --tree
      [{ rootRef: 'the-map', recursive: true, hiddenTypes: 'include' }, f.ids.group], // --hidden
      [{ rootRef: 'the-map', recursive: true, archived: 'include', hiddenTypes: 'include' }, f.ids.group], // --all
      [{ rootRef: 'the-map', recursive: true, archived: 'only', hiddenTypes: 'include' }, f.ids.group], // --all --archived
      [{ rootRef: 'the-map', archived: 'only' }, f.ids.group], // --archived
      [{ rootRef: 'the-map', recursive: true, types: ['session'] }, f.ids.group], // --type session reveals the hidden type
      [{ rootRef: 'the-map', categories: ['todo'] }, f.ids.group], // root fails the filter, still anchors
      [{ rootRef: 'the-map', recursive: true, types: ['decision'] }, f.ids.group], // a frozen decision
      [{ rootRef: f.ids.archived }, f.ids.archived], // ork ls <archived node>: the root fails the default archived gate
      [{ rootRef: f.ids.archived, categories: ['todo'] }, f.ids.archived],
      [{ rootRef: f.ids.archived, archived: 'only' }, f.ids.archived],
      [{ rootRef: f.ids.archived, categories: ['done'], hiddenTypes: 'include' }, f.ids.archived],
      [{ statuses: ['todo'], claimed: 'unclaimed' }, null],
      [{ since: '2000-01-01T00:00:00Z', recursive: true }, null],
      [{ since: '2999-01-01T00:00:00Z' }, null],
    ];
    for (const [input, root] of cases) {
      const remote = ok(await both(f, f.graphId, 'list', input));
      expect(remote.revision).toBe(headOf(f, f.graphId));
      const expected = listJson(evaluateList(localSnapshot, config, normalizeListQuery(input), root));
      expect(remote.result, JSON.stringify(input)).toEqual(json(expected));
      expect(Object.keys(remote.result)).toEqual(['nodes', 'hidden', 'problems']);
      expect(remote.result.problems.map((p: any) => p.file)).toEqual(['nodes/broken-file.md']);
    }
    // Defaults: sessions and archived nodes are out, and counted.
    const tree = ok(await both(f, f.graphId, 'list', { rootRef: f.ids.group, recursive: true })).result;
    const shown = tree.nodes.map((n: any) => n.id);
    expect(shown).not.toContain(f.ids.session);
    expect(shown).not.toContain(f.ids.archived);
    expect(shown).toContain(f.ids.ruled);
    // The session, the archived node, and the doc under it (its parent is filtered, so it is
    // adopted onto the top level of the shown walk, but sits under the map in the open one).
    expect(tree.hidden).toBe(3);
    // G1 (owner ruling): the map is active and fails `--category todo`, yet anchors the comparison
    // walk too, so the archived todo feature under it is counted rather than reported as 0.
    const todo = ok(await both(f, f.graphId, 'list', { rootRef: f.ids.group, categories: ['todo'] })).result;
    expect(todo.nodes.map((n: any) => n.id).sort()).toEqual([f.ids.blocked, f.ids.takeable].sort());
    expect(todo.hidden).toBe(1);
    // A named root that fails the archived gate anchors both walks: its child is listed, nothing is miscounted.
    const underArchive = ok(await both(f, f.graphId, 'list', { rootRef: f.ids.archived })).result;
    expect([underArchive.nodes.map((n: any) => n.id), underArchive.hidden]).toEqual([[f.ids.underArchived], 0]);
    // The root is never a row; a missing or ambiguous root refuses as resolve does.
    expect(shown).not.toContain(f.ids.group);
    refused((await viaHttp(f, f.graphId, 'list', { rootRef: 'no-such-root' })).env, 'ORK_NOT_FOUND');
    for (const [args, field] of [[{ query: 'x' }, 'query'], [{ archived: 'yes' }, 'archived'], [{ categories: ['todoo'] }, 'categories[0]'], [{ blocked: true }, 'blocked']] as const) {
      const http = await viaHttp(f, f.graphId, 'list', args);
      refused(http.env, 'ORK_VALIDATION');
      expect(http.env.error.details.field, field).toBe(field);
      expect((await viaMcp(f, f.graphId, 'list', args)).env).toEqual(http.env);
    }
    // The other graph's list is its own.
    const other = ok(await both(f, f.otherId, 'list', {}));
    expect(other.result.nodes.find((n: any) => n.id === f.ids.shared).title).toBe('Shared ID in B');
  });

  it('resolve, search and backlinks keep their distinct rules; refs resolve as the store resolves them', async () => {
    const f = await fixture();
    const client = await local(f, f.graphId);
    for (const ref of ['hand-named', 'the-map', f.ids.shared, f.ids.archived.slice(0, 12)]) {
      const remote = ok(await both(f, f.graphId, 'resolve', { ref }));
      expect(remote.result.node.fm.id).toBe((await client.resolve(ref)).fm.id);
    }
    refused((await viaHttp(f, f.graphId, 'resolve', { ref: 'no-such-thing' })).env, 'ORK_NOT_FOUND');
    refused((await viaHttp(f, f.graphId, 'frontier', { rootRef: 'no-such-thing' })).env, 'ORK_NOT_FOUND');
    refused((await viaHttp(f, f.graphId, 'backlinks', { nodeId: newUlid() })).env, 'ORK_NOT_FOUND');
    // Filters a query operation does not take refuse rather than being ignored.
    for (const [name, args] of [
      ['backlinks', { nodeId: f.ids.takeable, archived: 'include' }],
      ['search', { query: 'x', hiddenTypes: 'include' }],
      ['frontier', { types: ['feature'] }],
      ['snapshot', { archived: 'include' }],
      ['export', { query: 'x' }],
    ] as const) {
      const http = await viaHttp(f, f.graphId, name, args);
      expect(http.status, name).toBe(400);
      refused(http.env, 'ORK_VALIDATION');
      expect((await viaMcp(f, f.graphId, name, args)).env).toEqual(http.env);
    }
  });

  it('two graphs with one node ID stay apart in every read', async () => {
    const f = await fixture();
    expect(f.otherIds.shared).toBe(f.ids.shared);
    for (const [graphId, label] of [[f.graphId, 'A'], [f.otherId, 'B']] as const) {
      const resolved = ok(await both(f, graphId, 'resolve', { ref: f.ids.shared }));
      expect([resolved.graphId, resolved.result.node.fm.title]).toEqual([graphId, `Shared ID in ${label}`]);
      const found = ok(await both(f, graphId, 'search', { query: 'needle body' }));
      expect(found.result.results.map((r: any) => [r.id, r.title])).toEqual([[f.ids.shared, `Shared ID in ${label}`]]);
      const history = ok(await both(f, graphId, 'nodeHistory', { nodeId: f.ids.shared }));
      expect(history.revision).toBe(headOf(f, graphId));
    }
    await setBody(f, f.otherId, f.otherGeneration, f.ids.shared, 'only B changed');
    expect(ok(await both(f, f.graphId, 'body', { nodeId: f.ids.shared })).result.body).toBe('the A needle body');
    const a = ok(await both(f, f.graphId, 'nodeHistory', { nodeId: f.ids.shared })).result.commits;
    const b = ok(await both(f, f.otherId, 'nodeHistory', { nodeId: f.ids.shared })).result.commits;
    expect([a.length, b.length]).toEqual([1, 2]);
    // A generation of one graph is not the other's.
    refused((await viaHttp(f, f.otherId, 'info', { expectGeneration: f.generation })).env, 'ORK_STALE_GENERATION');
  });
});

describe.skipIf(!READY)('history and activity page on one immutable revision', () => {
  it('pages match the local history, keep their revision across later commits, and cursors cannot drift or be forged', async () => {
    const f = await fixture();
    const nodeId = f.ids.takeable;
    for (let i = 0; i < 6; i += 1) await setBody(f, f.graphId, f.generation, nodeId, `edit ${i}`);
    const client = await local(f, f.graphId);
    const head = headOf(f, f.graphId);

    const whole = ok(await both(f, f.graphId, 'nodeHistory', { nodeId }));
    expect(whole.revision).toBe(head);
    expect(whole.result).not.toHaveProperty('nextCursor');
    const localHistory = parseNodeHistory(await client.nodeHistory(nodeId));
    expect(whole.result.commits).toHaveLength(7);
    expect(whole.result.commits.map((c: any) => [c.hash.startsWith(localHistory[whole.result.commits.indexOf(c)]!.sha), c.timestamp.slice(0, 10), c.subject])).toEqual(
      localHistory.map((h) => [true, h.date, h.subject]),
    );
    for (const commit of whole.result.commits) expect(Object.keys(commit)).toEqual(['hash', 'timestamp', 'subject']);

    const first = ok(await both(f, f.graphId, 'nodeHistory', { nodeId, limit: 3 }));
    expect(first.result.commits).toEqual(whole.result.commits.slice(0, 3));
    // A commit lands between pages: the next pages stay on the first page's revision.
    await setBody(f, f.graphId, f.generation, nodeId, 'between pages');
    const second = ok(await both(f, f.graphId, 'nodeHistory', { nodeId, limit: 3, cursor: first.result.nextCursor }));
    expect(second.revision).toBe(head);
    const third = ok(await both(f, f.graphId, 'nodeHistory', { nodeId, limit: 3, cursor: second.result.nextCursor }));
    expect([...first.result.commits, ...second.result.commits, ...third.result.commits]).toEqual(whole.result.commits);
    expect(third.result).not.toHaveProperty('nextCursor');
    expect(ok(await both(f, f.graphId, 'nodeHistory', { nodeId })).result.commits).toHaveLength(8);

    // Activity: the local feed exactly, paged the same way.
    const localActivity = json(await client.activityLog(500));
    const activity = ok(await both(f, f.graphId, 'activityLog', { limit: 500 }));
    expect(activity.result).toEqual({ commits: localActivity });
    const p1 = ok(await both(f, f.graphId, 'activityLog', { limit: 4 }));
    const p2 = ok(await both(f, f.graphId, 'activityLog', { limit: 4, cursor: p1.result.nextCursor }));
    expect([...p1.result.commits, ...p2.result.commits]).toEqual(localActivity.slice(0, 8));
    expect(p2.revision).toBe(p1.revision);

    // A cursor is bound to its operation, its node, its generation and the accepted history.
    const cursor: string = first.result.nextCursor;
    const forged = (at: number, value: string) => cursor.split(':').map((part, i) => (i === at ? value : part)).join(':');
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['activityLog', { cursor }, 'ORK_VALIDATION'],
      ['nodeHistory', { nodeId: f.ids.group, cursor }, 'ORK_VALIDATION'],
      ['nodeHistory', { nodeId, cursor: forged(2, '0'.repeat(16)) }, 'ORK_STALE_GENERATION'],
      ['nodeHistory', { nodeId, cursor: forged(3, 'f'.repeat(40)) }, 'ORK_VALIDATION'],
      ['nodeHistory', { nodeId, cursor: 'v2:h:junk' }, 'ORK_VALIDATION'],
      ['nodeHistory', { nodeId, limit: 501 }, 'ORK_VALIDATION'],
      ['nodeHistory', { nodeId, limit: 0 }, 'ORK_VALIDATION'],
    ];
    for (const [name, args, code] of cases) {
      const http = await viaHttp(f, f.graphId, name, args);
      refused(http.env, code);
      expect((await viaMcp(f, f.graphId, name, args)).env, `${name} ${JSON.stringify(args)}`).toEqual(http.env);
    }
    // A cursor of the other graph names a revision outside this graph's history.
    const theirs = ok(await both(f, f.otherId, 'activityLog', { limit: 1 })).result.nextCursor;
    refused((await viaHttp(f, f.graphId, 'activityLog', { cursor: theirs })).env, 'ORK_STALE_GENERATION');
  });

  it('pages default to 50 entries', async () => {
    const f = await fixture();
    for (let i = 0; i < HISTORY_PAGE_DEFAULT + 2; i += 1) await setBody(f, f.graphId, f.generation, f.ids.shared, `burst ${i}`);
    const page = ok(await both(f, f.graphId, 'nodeHistory', { nodeId: f.ids.shared }));
    expect(page.result.commits).toHaveLength(HISTORY_PAGE_DEFAULT);
    const rest = ok(await both(f, f.graphId, 'nodeHistory', { nodeId: f.ids.shared, cursor: page.result.nextCursor }));
    expect(rest.result.commits).toHaveLength(3);
    expect(ok(await both(f, f.graphId, 'activityLog')).result.commits).toHaveLength(HISTORY_PAGE_DEFAULT);
  });
});

describe.skipIf(!READY)('artifacts are committed blobs, named only through the indexed inventory', () => {
  it('prompts, layouts and assets equal the committed content and the local reads', async () => {
    const f = await fixture();
    const client = await local(f, f.graphId);
    const prompt = ok(await both(f, f.graphId, 'readPrompt', { name: 'custom.md' }));
    expect(prompt.result).toEqual({ name: 'custom.md', body: PROMPT, version: artifactVersion(present(PROMPT)) });
    expect(prompt.result.body).toBe(await client.readPrompt('custom.md'));
    const seeded = ok(await both(f, f.graphId, 'readPrompt', { name: 'close.md' }));
    expect(seeded.result.body).toBe(await client.readPrompt('close.md'));
    refused((await viaHttp(f, f.graphId, 'readPrompt', { name: 'missing.md' })).env, 'ORK_NOT_FOUND');

    const layout = ok(await both(f, f.graphId, 'readLayout', { canvasId: 'main' }));
    expect(layout.result).toEqual({ canvasId: 'main', layout: await client.readLayout('main'), version: artifactVersion(present(await client.readLayout('main'))) });
    const missing = ok(await both(f, f.graphId, 'readLayout', { canvasId: 'nowhere' }));
    expect(missing.result).toEqual({ canvasId: 'nowhere', layout: null, version: artifactVersion(ABSENT) });
    const bad = ok(await both(f, f.graphId, 'readLayout', { canvasId: 'bad' }));
    expect(bad.result).toMatchObject({ canvasId: 'bad', layout: null, version: artifactVersion(ABSENT), problem: expect.any(String) });
    expect(await client.readLayout('bad')).toBeNull();

    const asset = ok(await both(f, f.graphId, 'readAsset', { assetId: 'logo' }));
    expect(asset.result).toMatchObject({ assetId: 'logo', bytes: LOGO.length, encoding: 'base64' });
    expect(Buffer.from(asset.result.content, 'base64').equals(LOGO)).toBe(true);
    expect(asset.result.version).toBe(artifactVersion(present(asset.result.content)));
    // A dotted committed file name is an asset ID.
    const dotted = ok(await both(f, f.graphId, 'readAsset', { assetId: 'logo.png' }));
    expect(Buffer.from(dotted.result.content, 'base64').toString()).toBe('png-ish');
    // A symlink in the tree is not a regular blob: never followed, never served.
    // Nested and placeholder files are outside the inventory, so no lookup reaches them.
    refused((await viaHttp(f, f.graphId, 'readAsset', { assetId: 'deep' })).env, 'ORK_NOT_FOUND');
    refused((await viaHttp(f, f.graphId, 'readAsset', { assetId: 'link' })).env, 'ORK_NOT_FOUND');
    refused((await viaHttp(f, f.graphId, 'readAsset', { assetId: 'missing' })).env, 'ORK_NOT_FOUND');
  });

  it('traversal, URLs and host paths refuse before any read; a worktree that is not the committed blob is never served', async () => {
    const f = await fixture();
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['readPrompt', { name: '../config.yml' }],
      ['readPrompt', { name: '..' }],
      ['readPrompt', { name: 'sub/x.md' }],
      ['readPrompt', { name: '/etc/passwd' }],
      ['readLayout', { canvasId: '../nodes/x' }],
      ['readLayout', { canvasId: '.hidden' }],
      ['readAsset', { assetId: '.' }],
      ['readAsset', { assetId: '..' }],
      ['readAsset', { assetId: '.gitkeep' }],
      ['readAsset', { assetId: '..%2fmanifest.json' }],
      ['readAsset', { assetId: 'sub\\deep' }],
      ['frontier', { blocked: 'yes' }],
      ['readAsset', { assetId: '../manifest.json' }],
      ['readAsset', { assetId: 'https://example.invalid/x' }],
      ['readAsset', { assetId: '/etc/passwd' }],
      ['readAsset', { assetId: 'sub/deep' }],
      ['readAsset', { assetId: 'logo', path: '/etc/passwd' }],
      ['readPrompt', { name: 'custom.md', url: 'https://example.invalid/' }],
    ];
    for (const [name, args] of attempts) {
      const http = await viaHttp(f, f.graphId, name, args);
      expect(http.status, `${name} ${JSON.stringify(args)}`).toBe(400);
      expect(['ORK_VALIDATION', 'ORK_BAD_REQUEST']).toContain(http.env.error.code);
      expect((await viaMcp(f, f.graphId, name, args)).env).toEqual(http.env);
    }
    // Bytes in the worktree that are not the committed blob: refused, and the forged text never appears.
    const worktree = f.service.managed.graph(f.graphId).worktree;
    const file = join(worktree, 'prompts', 'custom.md');
    writeFileSync(file, 'FORGED CONTENT');
    try {
      const forged = await viaHttp(f, f.graphId, 'readPrompt', { name: 'custom.md' });
      refused(forged.env, 'ORK_UNAVAILABLE');
      expect(JSON.stringify(forged.env)).not.toContain('FORGED');
    } finally {
      writeFileSync(file, PROMPT);
    }
    expect(ok(await both(f, f.graphId, 'readPrompt', { name: 'custom.md' })).result.body).toBe(PROMPT);
  });
});

describe.skipIf(!READY)('reads never mix a write in flight into their answer', () => {
  it('while a commit has landed but not been accepted, every read answers the previous revision', async () => {
    const f = await fixture();
    const before = headOf(f, f.graphId);
    const baseline = {
      snapshot: ok(await both(f, f.graphId, 'snapshot')).result,
      history: ok(await both(f, f.graphId, 'nodeHistory', { nodeId: f.ids.shared })).result,
      activity: ok(await both(f, f.graphId, 'activityLog')).result,
      search: ok(await both(f, f.graphId, 'search', { query: 'mid-write' })).result,
      info: ok(await both(f, f.graphId, 'info')).result,
    };
    let reached!: () => void;
    let release!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    f.holds.outcome = async (_id, o) => {
      reached();
      await gate;
      return o;
    };
    const pending = setBody(f, f.graphId, f.generation, f.ids.shared, 'mid-write body');
    await at;
    // The commit is on the branch and in the worktree; the accepted head has not moved.
    expect(headOf(f, f.graphId)).not.toBe(before);
    const during = {
      snapshot: ok(await both(f, f.graphId, 'snapshot')),
      history: ok(await both(f, f.graphId, 'nodeHistory', { nodeId: f.ids.shared })),
      activity: ok(await both(f, f.graphId, 'activityLog')),
      search: ok(await both(f, f.graphId, 'search', { query: 'mid-write' })),
      info: ok(await both(f, f.graphId, 'info')),
      body: ok(await both(f, f.graphId, 'body', { nodeId: f.ids.shared })),
    };
    for (const env of Object.values(during)) expect(env.revision).toBe(before);
    expect(during.snapshot.result).toEqual(baseline.snapshot);
    expect(during.history.result).toEqual(baseline.history);
    expect(during.activity.result).toEqual(baseline.activity);
    expect(during.search.result).toEqual(baseline.search);
    expect(during.info.result).toEqual(baseline.info);
    expect(during.body.result.body).toBe('the A needle body');
    f.holds.outcome = null;
    release();
    const written = await pending;
    const after = ok(await both(f, f.graphId, 'search', { query: 'mid-write' }));
    expect(after.revision).toBe(written.revision);
    expect(after.result.results.map((r: any) => r.id)).toEqual([f.ids.shared]);
  });
});

describe.skipIf(!READY)('suspended or revoked access cannot receive delayed content', () => {
  it('history, artifacts and exports prepared before a revocation or suspension are withheld at delivery', async () => {
    const f = await fixture();
    const delayed = async (name: string, args: Record<string, unknown>, cut: () => Promise<unknown>, token: string) => {
      let reached!: () => void;
      let release!: () => void;
      const at = new Promise<void>((r) => (reached = r));
      const gate = new Promise<void>((r) => (release = r));
      f.holds.beforeRespond = async () => {
        f.holds.beforeRespond = null;
        reached();
        await gate;
      };
      const reply = viaHttp(f, f.graphId, name, args, token);
      await at;
      await cut();
      release();
      return reply;
    };
    const late = (await f.admin('keys.issue', { name: 'late-reader', tier: 'read' })) as IssuedKey;
    const revoked = await delayed('readPrompt', { name: 'custom.md' }, () => f.admin('keys.revoke', { key: 'late-reader' }), late.token);
    expect([revoked.status, revoked.env.error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    expect(JSON.stringify(revoked.env)).not.toContain('Custom prompt');

    const suspended = await delayed('export', {}, () => f.service.suspendGraph(f.graphId), f.reader.token);
    expect([suspended.status, suspended.env.error.code]).toEqual([423, 'ORK_GRAPH_SUSPENDED']);
    expect(JSON.stringify(suspended.env)).not.toContain('needle');

    // Suspended: discovery keeps the safe summary; no content, history or artifact over either transport.
    const listed = await fetch(`${f.service.http.url}/v1/graphs`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    const graphs = parseGraphList((await listed.json()).result).graphs;
    expect(graphs.find((g) => g.graphId === f.graphId)).toEqual({ graphId: f.graphId, displayName: 'acme/plans', availability: 'unavailable', reason: expect.any(String) });
    for (const [name, args] of [
      ['info', {}],
      ['snapshot', {}],
      ['nodeHistory', { nodeId: f.ids.shared }],
      ['activityLog', {}],
      ['readAsset', { assetId: 'logo' }],
      ['readLayout', { canvasId: 'main' }],
      ['search', { query: 'needle' }],
    ] as const) {
      const env = await both(f, f.graphId, name, args);
      refused(env, 'ORK_GRAPH_SUSPENDED');
      expect(env).not.toHaveProperty('revision');
    }
    // The other graph is unaffected, and the read key still covers it: no per-repository grant.
    ok(await both(f, f.otherId, 'info'));
    const write = await viaHttp(f, f.otherId, 'setBody', { expectGeneration: f.otherGeneration, operationId: randomUUID(), nodeId: f.ids.shared, body: 'x', expectBodyVersion: 'body-v1:' + '0'.repeat(64) });
    refused(write.env, 'ORK_SCOPE_DENIED');
  });
});

describe.skipIf(!READY)('oversized artifacts are refused, never truncated', () => {
  it('an asset over the response limit answers ORK_LIMIT', async () => {
    const f = await fixture();
    // A fresh graph so the seed lands before the authority loads it.
    expect(SERVER_MANIFEST_FORMAT).toBeGreaterThan(3);
    const graph = f.service.managed.graph(f.emptyId);
    const big = Buffer.alloc(16 * 1024 * 1024 + 1, 7);
    seed(f.service, f.emptyId, { 'assets/huge': big });
    const reply = await viaHttp(f, f.emptyId, 'readAsset', { assetId: 'huge' });
    expect(reply.status).toBe(413);
    refused(reply.env, 'ORK_LIMIT');
    expect(readFileSync(join(graph.worktree, 'assets', 'huge')).length).toBe(big.length);
    expect(ok(await both(f, f.emptyId, 'info')).result.artifacts.assets).toEqual([{ assetId: 'huge' }]);
  });
});
