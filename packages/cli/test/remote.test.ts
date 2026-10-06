import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { homeSocketPath } from '@ork/core';
import { openClientPersistence } from '@ork/core/client-persistence';
import {
  bodyVersion,
  buildCapabilities,
  canonicalBody,
  failureEnvelope,
  makeProfile,
  successEnvelope,
  validateArgs,
  type OperationName,
  type Receipt,
} from '@ork/core/remote';
import { REMOTE_RECORD_KINDS, selectRoute } from '../src/remote.js';

/**
 * The remote CLI path (`01M44WRE3T`): profiles, associations, routing before
 * any local election, and `show`/`body`/`create` against a migrated graph.
 *
 * The subprocess cases run the built `ork` as a separate process with no
 * daemon anywhere — `ORK_SOCKET` points at nothing, so any attempt to reach a
 * local service fails loudly and differently — and from a directory that is
 * not a checkout. The service is a real HTTPS listener with a disposable
 * self-signed certificate, trusted the ordinary way (`NODE_EXTRA_CA_CERTS`),
 * answering envelopes built by the contract's strict producers. Keys come
 * from a stand-in `secret-tool` on PATH that logs its arguments, so the test
 * can show the key never travels in an argument vector. No real credential
 * store, key or service is touched.
 */

const CLI = join(import.meta.dirname, '..', 'dist', 'main.js');
const OPENSSL = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const SERVICE = 'svc_fixture_0123456789';
const GRAPH = '01K0000000000000000000000G';
const PARENT = '01K00000000000000000000PAR';
const NODE = '01K00000000000000000000NQD';
const GEN = 'gen-fixture-000001';
const KEY = 'ork1.01K00000000000000000000KEY.' + 'k'.repeat(43);
const REV = (n: number) => n.toString(16).padStart(40, '0');

let box: string;
let bin: string;
let cert: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let port = 0;

// ── the fixture service ───────────────────────────────────────────────

interface FixtureNode {
  id: string;
  slug: string;
  type: string;
  title: string;
  status: string;
  parent?: string;
  body: string;
}

const fixture = {
  serviceId: SERVICE,
  contractVersions: [1],
  garbleNextWrite: false,
  revision: 1,
  nodes: new Map<string, FixtureNode>(),
  receipts: new Map<string, { receipt: Receipt; result: Record<string, unknown> }>(),
  requests: [] as Array<{ method: string; path: string; body?: Record<string, unknown>; authorization: string | null }>,
};

function resetFixture(): void {
  fixture.serviceId = SERVICE;
  fixture.contractVersions = [1];
  fixture.garbleNextWrite = false;
  fixture.revision = 1;
  fixture.nodes = new Map([
    [PARENT, { id: PARENT, slug: 'parent-plan', type: 'group', title: 'Parent plan', status: 'todo', body: 'parent body' }],
    [NODE, { id: NODE, slug: 'the-node', type: 'feature', title: 'The node', status: 'todo', parent: PARENT, body: 'first text' }],
  ]);
  fixture.receipts = new Map();
  fixture.requests = [];
}

const view = (n: FixtureNode) => ({
  fm: { id: n.id, type: n.type, title: n.title, status: n.status, ...(n.parent ? { parent: n.parent } : {}) },
  body: canonicalBody(n.body),
  bodyVersion: bodyVersion(n.body),
  versions: { title: 'object-v1:' + '0'.repeat(64) },
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fail = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  json(status, failureEnvelope({ serviceId: fixture.serviceId, error: { code, message: code.toLowerCase(), ...(extra.details ? { details: extra.details as Record<string, unknown> } : {}) }, ...(extra.graph as object) }));

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const text = req.method === 'POST' ? await req.text() : '';
  const body = text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>);
  fixture.requests.push({ method: req.method, path: url.pathname, ...(body ? { body } : {}), authorization: req.headers.get('authorization') });
  if (req.headers.get('authorization') !== `Bearer ${KEY}`) return fail(401, 'ORK_UNAUTHENTICATED');
  if (url.pathname === '/v1/capabilities') {
    const caps = buildCapabilities({ serviceId: fixture.serviceId, graphFormats: [4], operations: ['capabilities', 'listGraphs', 'operationStatus', 'resolve', 'body', 'create', 'setBody'], preconditions: ['body-v1'], receipts: true, snapshotStream: false });
    return json(200, successEnvelope({ serviceId: fixture.serviceId, result: { ...caps, contractVersions: fixture.contractVersions } }));
  }
  if (url.pathname === '/v1/graphs') {
    return json(200, successEnvelope({ serviceId: fixture.serviceId, result: { graphs: [{ graphId: GRAPH, displayName: 'owner/repo', availability: 'available' }] } }));
  }
  const m = /^\/v1\/graphs\/([^/]+)\/operations\/([^/]+)$/.exec(url.pathname);
  if (m === null || m[1] !== GRAPH) return fail(404, 'ORK_GRAPH_NOT_FOUND');
  const graph = { graphId: GRAPH, generation: GEN };
  const at = { ...graph, revision: REV(fixture.revision) };
  if (req.method === 'GET') {
    const held = fixture.receipts.get(m[2]!);
    if (held === undefined) return fail(404, 'ORK_OPERATION_NOT_FOUND', { graph: { graphId: GRAPH } });
    return json(200, successEnvelope({ serviceId: fixture.serviceId, graphId: GRAPH, result: { receipt: held.receipt } }));
  }
  const name = m[2] as OperationName;
  const args = validateArgs(name, body);
  if (name === 'resolve') {
    const ref = String(args.ref).toLowerCase();
    const found = [...fixture.nodes.values()].filter((n) => n.id.toLowerCase() === ref || n.id.toLowerCase().startsWith(ref) || n.slug.includes(ref));
    if (found.length !== 1) return fail(found.length === 0 ? 404 : 400, found.length === 0 ? 'ORK_NOT_FOUND' : 'ORK_AMBIGUOUS', { graph: { graphId: GRAPH } });
    return json(200, successEnvelope({ serviceId: fixture.serviceId, ...at, result: { node: view(found[0]!) } }));
  }
  const operationId = args.operationId as string;
  const prior = fixture.receipts.get(operationId);
  if (prior !== undefined) return json(200, successEnvelope({ serviceId: fixture.serviceId, ...graph, revision: prior.receipt.revision!, receipt: prior.receipt, result: prior.result }));
  if (args.expectGeneration !== GEN) {
    const receipt: Receipt = { operationId, graphId: GRAPH, generation: GEN, state: 'rejected', changed: false, affectedIds: [], revision: REV(fixture.revision), errorCode: 'ORK_STALE_GENERATION' };
    return json(409, failureEnvelope({ serviceId: fixture.serviceId, ...at, receipt, error: { code: 'ORK_STALE_GENERATION', message: 'refresh', details: { currentGeneration: GEN } } }));
  }
  let target: FixtureNode;
  if (name === 'setBody') {
    target = fixture.nodes.get(args.nodeId as string)!;
    if (args.expectBodyVersion !== bodyVersion(target.body)) {
      const receipt: Receipt = { operationId, graphId: GRAPH, generation: GEN, state: 'rejected', changed: false, affectedIds: [], revision: REV(fixture.revision), errorCode: 'ORK_BODY_CONFLICT' };
      fixture.receipts.set(operationId, { receipt, result: {} });
      return json(409, failureEnvelope({ serviceId: fixture.serviceId, ...at, receipt, error: { code: 'ORK_BODY_CONFLICT', message: 'the body has changed since it was read; nothing was written', details: { nodeId: target.id, body: canonicalBody(target.body), bodyVersion: bodyVersion(target.body), expectBodyVersion: args.expectBodyVersion } } }));
    }
    target.body = args.body as string;
  } else {
    const id = `01K0000000000000000000${String(fixture.nodes.size).padStart(4, '0')}`;
    target = { id, slug: String(args.title).toLowerCase().replace(/\W+/g, '-'), type: args.type as string, title: args.title as string, status: 'todo', ...(args.parent ? { parent: args.parent as string } : {}), body: (args.body as string) ?? '' };
    fixture.nodes.set(id, target);
  }
  fixture.revision += 1;
  const receipt: Receipt = { operationId, graphId: GRAPH, generation: GEN, state: 'committed', changed: true, affectedIds: [target.id], revision: REV(fixture.revision) };
  const descriptor = { nodeId: target.id, bodyVersion: bodyVersion(target.body) };
  fixture.receipts.set(operationId, { receipt, result: descriptor });
  if (fixture.garbleNextWrite) {
    fixture.garbleNextWrite = false;
    // Committed, and the answer never makes it back intact.
    return new Response('<html>502 bad gateway</html>', { status: 502 });
  }
  return json(200, successEnvelope({ serviceId: fixture.serviceId, ...graph, revision: receipt.revision!, receipt, result: { ...descriptor, node: view(target) } }));
}

// ── running ork ───────────────────────────────────────────────────────

interface Run {
  stdout: string;
  stderr: string;
  code: number;
}

function ork(home: string, args: string[], opts: { cwd?: string; input?: string; env?: Record<string, string> } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd: opts.cwd ?? join(box, 'nowhere'),
        env: {
          ...process.env,
          ORK_HOME: home,
          ORK_SOCKET: join(box, 'no-daemon.sock'),
          ORK_REPO: '',
          PATH: `${bin}:${process.env.PATH}`,
          NODE_EXTRA_CA_CERTS: cert,
          ...opts.env,
        },
      },
      (err, stdout, stderr) => resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
    );
    if (opts.input !== undefined) child.stdin!.end(opts.input);
    else child.stdin!.end();
  });
}

const parse = (run: Run) => JSON.parse(run.stdout) as Record<string, any>;

/** No local service was ever reached or started: no socket, nothing in the home but device state. */
function noLocalService(home: string): void {
  expect(existsSync(homeSocketPath(home))).toBe(false);
  expect(existsSync(join(box, 'no-daemon.sock'))).toBe(false);
  if (existsSync(home)) expect(readdirSync(home).filter((f) => f !== 'device')).toEqual([]);
}

function freshHome(): string {
  return mkdtempSync(join(box, 'home-'));
}

async function configured(home: string, account = 'fixture-cli', serviceId = SERVICE, origin = `https://localhost:${port}`): Promise<void> {
  const added = await ork(home, ['remote', 'profile', 'add', 'htpc', '--origin', origin, '--service-id', serviceId, '--credential', account, '--json']);
  expect(added.code, added.stdout + added.stderr).toBe(0);
}

beforeAll(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-remote-cli-'));
  mkdirSync(join(box, 'nowhere'));
  bin = join(box, 'bin');
  mkdirSync(bin);
  writeFileSync(join(box, 'key'), KEY);
  // A stand-in OS credential store: logs its argv, answers one account's key on stdout.
  writeFileSync(
    join(bin, 'secret-tool'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(box, 'secret-tool.log')}'\n` +
      `[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-cli" ] && cat '${join(box, 'key')}' && exit 0\nexit 1\n`,
  );
  chmodSync(join(bin, 'secret-tool'), 0o755);
  if (OPENSSL) {
    cert = join(box, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(box, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(box, 'key.pem'), 'utf8') }, fetch: handle });
    port = server.port!;
  }
});

afterAll(() => {
  server?.stop(true);
  rmSync(box, { recursive: true, force: true });
});

beforeEach(() => resetFixture());

// ── routing, in process ───────────────────────────────────────────────

describe('routing is decided before anything local, from explicit associations only', () => {
  const profile = makeProfile({ profileId: 'htpc', serviceId: SERVICE, origin: 'https://ork.example.test', account: 'fixture-cli' });
  const association = (checkout: string, graphId = GRAPH, serviceId = SERVICE) => ({ v: 1, profileId: 'htpc', serviceId, graphId, checkout, verifiedAt: new Date().toISOString() });
  const id = <T>(v: unknown) => ({ ok: true as const, value: v as T });

  function storeWith(entries: { profile?: boolean; associations?: string[] }) {
    const root = mkdtempSync(join(box, 'route-'));
    const store = openClientPersistence(join(root, 'device'));
    if (entries.profile !== false) store.casRecord(REMOTE_RECORD_KINDS.profile, 'htpc', 0, profile, id);
    for (const path of entries.associations ?? []) store.casRecord(REMOTE_RECORD_KINDS.association, path, 0, association(path), id);
    return { root, store };
  }

  it('is local, unchanged, for a checkout nobody associated', () => {
    const { root, store } = storeWith({});
    expect(selectRoute({ cwd: root, env: {}, store })).toEqual({ kind: 'local' });
  });

  it('keeps --repo, then ORK_REPO, then the working directory, and matches an enclosing association', () => {
    const { root, store } = storeWith({ associations: [] });
    const a = join(root, 'a');
    const b = join(root, 'b');
    mkdirSync(join(a, 'deep', 'er'), { recursive: true });
    mkdirSync(b);
    store.casRecord(REMOTE_RECORD_KINDS.association, a, 0, association(a), id);
    const remote = { kind: 'remote', via: 'association', checkout: a, selection: { profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH } };
    expect(selectRoute({ repo: a, cwd: b, env: { ORK_REPO: b }, store })).toMatchObject(remote);
    expect(selectRoute({ repo: b, cwd: a, env: { ORK_REPO: a }, store })).toEqual({ kind: 'local' });
    expect(selectRoute({ cwd: b, env: { ORK_REPO: join(a, 'deep') }, store })).toMatchObject(remote);
    expect(selectRoute({ cwd: join(a, 'deep', 'er'), env: {}, store })).toMatchObject(remote);
    expect(selectRoute({ cwd: b, env: {}, store })).toEqual({ kind: 'local' });
  });

  it('selects an explicit graph with no checkout, and refuses --graph with --repo', () => {
    const { store } = storeWith({});
    expect(selectRoute({ graph: `htpc:${GRAPH}`, env: {}, store })).toMatchObject({ kind: 'remote', via: 'graph', selection: { graphId: GRAPH, serviceId: SERVICE } });
    expect(() => selectRoute({ graph: `htpc:${GRAPH}`, repo: box, env: {}, store })).toThrow(expect.objectContaining({ code: 'ORK_REMOTE_AMBIGUOUS' }));
    expect(() => selectRoute({ graph: `other:${GRAPH}`, env: {}, store })).toThrow(expect.objectContaining({ code: 'ORK_REMOTE_NOT_CONFIGURED' }));
  });

  it('refuses two enclosing associations, a missing profile, a changed service and an unreadable record', () => {
    const { root, store } = storeWith({});
    const outer = join(root, 'outer');
    const inner = join(outer, 'inner');
    mkdirSync(inner, { recursive: true });
    store.casRecord(REMOTE_RECORD_KINDS.association, outer, 0, association(outer), id);
    store.casRecord(REMOTE_RECORD_KINDS.association, inner, 0, association(inner), id);
    expect(() => selectRoute({ cwd: inner, env: {}, store })).toThrow(expect.objectContaining({ code: 'ORK_REMOTE_AMBIGUOUS' }));

    const lonely = storeWith({ profile: false });
    const dir = join(lonely.root, 'c');
    mkdirSync(dir);
    lonely.store.casRecord(REMOTE_RECORD_KINDS.association, dir, 0, association(dir), id);
    expect(() => selectRoute({ cwd: dir, env: {}, store: lonely.store })).toThrow(expect.objectContaining({ code: 'ORK_REMOTE_NOT_CONFIGURED' }));

    const moved = storeWith({});
    const d2 = join(moved.root, 'd');
    mkdirSync(d2);
    moved.store.casRecord(REMOTE_RECORD_KINDS.association, d2, 0, association(d2, GRAPH, 'svc_previous_000000000'), id);
    expect(() => selectRoute({ cwd: d2, env: {}, store: moved.store })).toThrow(expect.objectContaining({ code: 'ORK_SERVICE_MISMATCH' }));

    const broken = storeWith({});
    const d3 = join(broken.root, 'e');
    mkdirSync(d3);
    broken.store.casRecord(REMOTE_RECORD_KINDS.association, d3, 0, { nonsense: true }, id);
    // An association that cannot be read might be a migrated graph: fail closed, never local.
    expect(() => selectRoute({ cwd: d3, env: {}, store: broken.store })).toThrow();
  });
});

// ── the real process ──────────────────────────────────────────────────

describe.skipIf(!OPENSSL)('ork against a migrated graph, with no daemon and no checkout', () => {
  it('records a profile that holds a key reference, never a key; refuses http and a pasted key', async () => {
    const home = freshHome();
    expect((await ork(home, ['remote', 'profile', 'add', 'htpc', '--origin', 'http://localhost:1', '--service-id', SERVICE, '--credential', 'fixture-cli', '--json'])).code).toBe(1);
    const pasted = await ork(home, ['remote', 'profile', 'add', 'htpc', '--origin', `https://localhost:${port}`, '--service-id', SERVICE, '--credential', KEY, '--json']);
    expect([pasted.code, parse(pasted).error.code]).toEqual([1, 'ORK_VALIDATION']);
    await configured(home);
    const shown = parse(await ork(home, ['remote', 'profile', 'show', 'htpc', '--json']));
    expect(shown.profile).toEqual({ v: 1, profileId: 'htpc', serviceId: SERVICE, origin: `https://localhost:${port}`, credential: { store: 'os', service: 'ork', account: 'fixture-cli' } });
    expect(fixture.requests).toEqual([]);
    noLocalService(home);
  });

  it('reads, conditionally replaces a body and creates, keeping JSON shapes, versions and operation IDs', async () => {
    const home = freshHome();
    await configured(home);
    const g = ['--graph', `htpc:${GRAPH}`];

    const shown = await ork(home, [...g, 'show', 'the-node', '--json']);
    expect(shown.code, shown.stderr).toBe(0);
    expect(parse(shown)).toMatchObject({ id: NODE, type: 'feature', title: 'The node', status: 'todo', parent: PARENT, file: null, body: 'first text', bodyVersion: bodyVersion('first text'), serviceId: SERVICE, graphId: GRAPH, generation: GEN, revision: REV(1) });
    const human = await ork(home, [...g, 'show', 'the-node']);
    expect(human.stdout).toContain(`  id:     ${NODE}`);

    const read = parse(await ork(home, [...g, 'body', 'the-node', '--json']));
    expect(read).toMatchObject({ id: NODE, body: 'first text', bodyVersion: bodyVersion('first text') });
    expect((await ork(home, [...g, 'body', 'the-node'])).stdout).toBe('first text\n');

    const missing = await ork(home, [...g, 'body', 'the-node', '--text', 'no version', '--json']);
    expect([missing.code, parse(missing).error.code]).toEqual([1, 'ORK_PRECONDITION_REQUIRED']);

    const saved = await ork(home, [...g, 'body', 'the-node', '--stdin', '--expect-body-version', read.bodyVersion, '--json'], { input: 'second text\n' });
    expect(saved.code, saved.stderr).toBe(0);
    const savedJson = parse(saved);
    expect(savedJson).toMatchObject({ id: NODE, body: 'second text', bodyVersion: bodyVersion('second text'), receipt: { state: 'committed', changed: true } });
    const sent = fixture.requests.filter((r) => r.path.endsWith('/setBody'));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({ operationId: savedJson.operationId, expectGeneration: GEN, nodeId: NODE, expectBodyVersion: read.bodyVersion });

    // The stale base is refused with the current text, exactly as the local path reports it.
    const conflict = await ork(home, [...g, 'body', 'the-node', '--text', 'mine', '--expect-body-version', read.bodyVersion, '--json']);
    expect(conflict.code).toBe(1);
    expect(parse(conflict)).toMatchObject({ error: { code: 'ORK_BODY_CONFLICT', outcome: 'rejected' }, id: NODE, body: 'second text', bodyVersion: bodyVersion('second text'), expected: read.bodyVersion });

    const created = await ork(home, [...g, 'create', 'feature', 'Remote child', '--parent', 'parent-plan', '--body', 'hi', '--json']);
    expect(created.code, created.stderr).toBe(0);
    expect(parse(created)).toMatchObject({ type: 'feature', title: 'Remote child', parent: PARENT, receipt: { state: 'committed' }, graphId: GRAPH });
    // Generation observed from earlier reads lets a parentless create name it.
    const plain = await ork(home, [...g, 'create', 'feature', 'Top level']);
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stdout).toMatch(new RegExp(`^01K\\w{23}  ${SERVICE}/${GRAPH}\\n$`));

    for (const r of fixture.requests) expect(r.authorization).toBe(`Bearer ${KEY}`);
    const argv = readFileSync(join(box, 'secret-tool.log'), 'utf8');
    expect(argv).not.toContain(KEY);
    // The key is nowhere on this device's disk.
    const files = execFileSync('find', [home, '-type', 'f'], { encoding: 'utf8' }).trim().split('\n');
    for (const f of files) expect(readFileSync(f, 'latin1'), f).not.toContain(KEY.split('.')[2]);
    noLocalService(home);
  });

  it('a create with no observed generation and no parent refuses before sending anything', async () => {
    const home = freshHome();
    await configured(home);
    const run = await ork(home, ['--graph', `htpc:${GRAPH}`, 'create', 'feature', 'Nothing yet', '--json']);
    expect([run.code, parse(run).error.code]).toEqual([1, 'ORK_PRECONDITION_REQUIRED']);
    expect(fixture.requests.filter((r) => r.method === 'POST')).toEqual([]);
  });

  it('a lost answer exits 3 with the operation ID; status recovers the receipt, retry resends it identically', async () => {
    const home = freshHome();
    await configured(home);
    const g = ['--graph', `htpc:${GRAPH}`];
    const read = parse(await ork(home, [...g, 'body', 'the-node', '--json']));
    fixture.garbleNextWrite = true;
    const lost = await ork(home, [...g, 'body', 'the-node', '--text', 'lost reply', '--expect-body-version', read.bodyVersion, '--json']);
    expect(lost.code).toBe(3);
    const error = parse(lost).error;
    expect(error).toMatchObject({ code: 'ORK_UNKNOWN_OUTCOME', outcome: 'unknown' });
    const id = error.operationId as string;
    expect(fixture.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/setBody')).map((r) => r.body!.operationId)).toEqual([id]);

    const status = await ork(home, ['remote', 'op', 'status', id, '--json']);
    expect(status.code, status.stderr).toBe(0);
    expect(parse(status).receipt).toMatchObject({ operationId: id, state: 'committed' });

    // Retrying the recorded request resends it byte-for-byte under the same ID; the service replays its outcome.
    fixture.garbleNextWrite = false;
    const home2 = freshHome();
    await configured(home2);
    const read2 = parse(await ork(home2, [...g, 'body', 'the-node', '--json']));
    fixture.garbleNextWrite = true;
    const lost2 = await ork(home2, [...g, 'body', 'the-node', '--text', 'retry me', '--expect-body-version', read2.bodyVersion, '--json']);
    const id2 = parse(lost2).error.operationId as string;
    const retry = await ork(home2, ['remote', 'op', 'retry', id2, '--json']);
    expect(retry.code, retry.stderr).toBe(0);
    expect(parse(retry).receipt).toMatchObject({ operationId: id2, state: 'committed' });
    const both = fixture.requests.filter((r) => r.body?.operationId === id2);
    expect(both).toHaveLength(2);
    expect(both[1]!.body).toEqual(both[0]!.body);
    expect(fixture.nodes.get(NODE)!.body).toBe('retry me');
    noLocalService(home);
    noLocalService(home2);
  });

  it('a wrong service, a missing key, an unsupported contract or a dead network never falls back locally', async () => {
    const g = ['--graph', `htpc:${GRAPH}`];
    const cases: Array<{ name: string; setup: (home: string) => Promise<void>; code: string; requests: number }> = [
      { name: 'wrong service', setup: (h) => configured(h, 'fixture-cli', 'svc_somebody_else_00'), code: 'ORK_SERVICE_MISMATCH', requests: 1 },
      { name: 'missing key', setup: (h) => configured(h, 'nobody-here'), code: 'ORK_CREDENTIAL_UNAVAILABLE', requests: 0 },
      {
        name: 'unsupported contract',
        setup: async (h) => {
          await configured(h);
          fixture.contractVersions = [2];
        },
        code: 'ORK_CAPABILITY_UNSUPPORTED',
        requests: 1,
      },
      { name: 'dead network', setup: (h) => configured(h, 'fixture-cli', SERVICE, 'https://localhost:1'), code: 'ORK_UNAVAILABLE', requests: 0 },
    ];
    for (const c of cases) {
      resetFixture();
      const home = freshHome();
      await c.setup(home);
      for (const args of [
        [...g, 'show', 'the-node', '--json'],
        [...g, 'body', 'the-node', '--text', 'x', '--expect-body-version', bodyVersion('first text'), '--json'],
        [...g, 'create', 'feature', 'x', '--parent', 'parent-plan', '--json'],
      ]) {
        const run = await ork(home, args);
        expect([run.code, parse(run).error.code], `${c.name}: ${args.join(' ')} ${run.stdout}`).toEqual([1, c.code]);
      }
      expect(fixture.requests.filter((r) => r.method === 'POST'), c.name).toEqual([]);
      expect(fixture.requests.length, c.name).toBe(c.requests * 3);
      noLocalService(home);
    }
  });

  it('an associated checkout routes remotely from inside it; other graph commands refuse rather than go local', async () => {
    const home = freshHome();
    await configured(home);
    const checkout = join(box, 'checkout');
    mkdirSync(join(checkout, 'sub'), { recursive: true });
    const unknownGraph = await ork(home, ['remote', 'associate', '--profile', 'htpc', '--graph-id', '01K00000000000000000000ZZZ', '--checkout', checkout, '--json']);
    expect([unknownGraph.code, parse(unknownGraph).error.code]).toEqual([1, 'ORK_GRAPH_NOT_FOUND']);
    const assoc = await ork(home, ['remote', 'associate', '--profile', 'htpc', '--graph-id', GRAPH, '--checkout', checkout, '--json']);
    expect(assoc.code, assoc.stderr).toBe(0);

    const inside = await ork(home, ['show', 'the-node', '--json'], { cwd: join(checkout, 'sub') });
    expect([inside.code, parse(inside).graphId]).toEqual([0, GRAPH]);
    const viaRepo = await ork(home, ['--repo', checkout, 'body', 'the-node', '--json']);
    expect([viaRepo.code, parse(viaRepo).id]).toEqual([0, NODE]);
    const viaEnv = await ork(home, ['body', 'the-node', '--json'], { env: { ORK_REPO: checkout } });
    expect([viaEnv.code, parse(viaEnv).id]).toEqual([0, NODE]);

    // Graph commands are answered by the service now (ticket 01M44WRK8P), and only by it. This narrow fixture
    // advertises no `list`, so `ls` refuses by negotiation; its nodes carry no status/type version, so `status`
    // refuses before sending a write; `init` would seed a local branch for a migrated graph and refuses outright.
    const writes = () => fixture.requests.filter((r) => /\/operations\/(setStatus|list)$/.test(r.path)).length;
    for (const [args, code] of [
      [['ls', '--json'], 'ORK_CAPABILITY_UNSUPPORTED'],
      [['status', 'the-node', 'done', '--json'], 'ORK_PRECONDITION_REQUIRED'],
      [['init', '--json'], 'ORK_CAPABILITY_UNSUPPORTED'],
    ] as const) {
      const run = await ork(home, [...args], { cwd: checkout });
      expect([run.code, parse(run).error.code, parse(run).error.outcome ?? 'refused'], args.join(' ')).toEqual([1, code, 'refused']);
    }
    expect(writes()).toBe(0);
    noLocalService(home);
  });

  it('an unassociated directory is still the local path — it goes to the local service, not the remote one', async () => {
    const home = freshHome();
    await configured(home);
    const run = await ork(home, ['show', 'the-node', '--json']);
    // The local path, reaching for the (deliberately absent) service named by ORK_SOCKET.
    expect([run.code, parse(run).error.code]).toEqual([1, 'ORK_SOCKET_OVERRIDE_STALE']);
    expect(fixture.requests).toEqual([]);
  });
});
