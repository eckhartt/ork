import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bodyVersion,
  buildCapabilities,
  canonicalBody,
  failureEnvelope,
  successEnvelope,
  validateArgs,
  type OperationName,
  type Receipt,
} from '@ork/core/remote';

/**
 * Durable drafts from the CLI (`01M44WRFQP`), as separate `ork` processes with
 * no daemon anywhere and no checkout: an online body read records a base; with
 * the service unreachable a body replacement is saved as a local draft (exit
 * 4, never an accepted outcome) only against that base; every other offline
 * mutation refuses; `ork remote draft sync` settles an uncertain save by its
 * original receipt before anything else, and sends only a draft whose base
 * still holds. Each invocation is a fresh process, and one is SIGKILLed while
 * its save is on the wire.
 *
 * The service is a disposable HTTPS listener answering the contract's strict
 * envelopes; "offline" is a second profile for the same service on a port
 * nothing listens on. Keys come from a stand-in `secret-tool`. No real
 * credential store, key, profile or service is touched.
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
const NODE = '01K00000000000000000000NQD';
const OTHER = '01K00000000000000000000OTH';
const GEN = 'gen-fixture-000001';
const KEY = 'ork1.01K00000000000000000000KEY.' + 'k'.repeat(43);
const REV = (n: number) => n.toString(16).padStart(40, '0');

let box: string;
let bin: string;
let cert: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let port = 0;
let deadPort = 0;

const fixture = {
  revision: 1,
  generation: GEN,
  bodies: new Map<string, string>(),
  receipts: new Map<string, Receipt>(),
  requests: [] as Array<{ method: string; path: string; body?: Record<string, unknown> }>,
  garbleNextWrite: false,
  hangWrites: false,
};

function reset(): void {
  fixture.revision = 1;
  fixture.generation = GEN;
  fixture.bodies = new Map([
    [NODE, 'first text'],
    [OTHER, 'other text'],
  ]);
  fixture.receipts = new Map();
  fixture.requests = [];
  fixture.garbleNextWrite = false;
  fixture.hangWrites = false;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refuse = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  json(status, failureEnvelope({ serviceId: SERVICE, error: { code, message: code.toLowerCase(), ...(extra.details ? { details: extra.details as Record<string, unknown> } : {}) }, ...((extra.graph as object) ?? {}), ...(extra.receipt ? { receipt: extra.receipt as Receipt } : {}) }));

const nodeView = (id: string) => ({
  fm: { id, type: 'feature', title: `node ${id.slice(-3)}`, status: 'todo' },
  body: canonicalBody(fixture.bodies.get(id)!),
  bodyVersion: bodyVersion(fixture.bodies.get(id)!),
  versions: {},
});

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const text = req.method === 'POST' ? await req.text() : '';
  const body = text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>);
  fixture.requests.push({ method: req.method, path: url.pathname, ...(body ? { body } : {}) });
  if (req.headers.get('authorization') !== `Bearer ${KEY}`) return refuse(401, 'ORK_UNAUTHENTICATED');
  if (url.pathname === '/v1/capabilities') {
    const caps = buildCapabilities({ serviceId: SERVICE, graphFormats: [4], operations: ['capabilities', 'listGraphs', 'operationStatus', 'resolve', 'body', 'create', 'setBody'], preconditions: ['body-v1'], receipts: true, snapshotStream: false });
    return json(200, successEnvelope({ serviceId: SERVICE, result: caps }));
  }
  const m = /^\/v1\/graphs\/([^/]+)\/operations\/([^/]+)$/.exec(url.pathname);
  if (m === null || m[1] !== GRAPH) return refuse(404, 'ORK_GRAPH_NOT_FOUND');
  const at = { graphId: GRAPH, generation: fixture.generation, revision: REV(fixture.revision) };
  if (req.method === 'GET') {
    const receipt = fixture.receipts.get(m[2]!);
    if (receipt === undefined) return refuse(404, 'ORK_OPERATION_NOT_FOUND', { graph: { graphId: GRAPH } });
    return json(200, successEnvelope({ serviceId: SERVICE, graphId: GRAPH, result: { receipt } }));
  }
  const name = m[2] as OperationName;
  const args = validateArgs(name, body);
  const idOf = (ref: string) => [...fixture.bodies.keys()].filter((id) => id.toLowerCase().startsWith(ref.toLowerCase()));
  if (name === 'resolve') {
    const found = idOf(String(args.ref));
    if (found.length !== 1) return refuse(404, 'ORK_NOT_FOUND', { graph: { graphId: GRAPH } });
    return json(200, successEnvelope({ serviceId: SERVICE, ...at, result: { node: nodeView(found[0]!) } }));
  }
  if (name === 'body') {
    const id = args.nodeId as string;
    if (!fixture.bodies.has(id)) return refuse(404, 'ORK_NOT_FOUND', { graph: { graphId: GRAPH } });
    const v = nodeView(id);
    return json(200, successEnvelope({ serviceId: SERVICE, ...at, result: { nodeId: id, body: v.body, bodyVersion: v.bodyVersion, versions: {} } }));
  }
  if (name !== 'setBody') return refuse(409, 'ORK_CAPABILITY_UNSUPPORTED');
  if (fixture.hangWrites) return new Promise<Response>(() => {});
  const operationId = args.operationId as string;
  const prior = fixture.receipts.get(operationId);
  if (prior !== undefined) return json(200, successEnvelope({ serviceId: SERVICE, ...at, revision: prior.revision!, receipt: prior, result: { nodeId: args.nodeId } }));
  const id = args.nodeId as string;
  const reject = (code: string, details: Record<string, unknown>) => {
    const receipt: Receipt = { operationId, graphId: GRAPH, generation: fixture.generation, state: 'rejected', changed: false, affectedIds: [], revision: REV(fixture.revision), errorCode: code };
    fixture.receipts.set(operationId, receipt);
    return refuse(409, code, { graph: at, receipt, details });
  };
  if (args.expectGeneration !== fixture.generation) return reject('ORK_STALE_GENERATION', { currentGeneration: fixture.generation });
  if (args.expectBodyVersion !== bodyVersion(fixture.bodies.get(id)!)) {
    return reject('ORK_BODY_CONFLICT', { nodeId: id, body: canonicalBody(fixture.bodies.get(id)!), bodyVersion: bodyVersion(fixture.bodies.get(id)!), expectBodyVersion: args.expectBodyVersion });
  }
  fixture.bodies.set(id, canonicalBody(args.body as string));
  fixture.revision += 1;
  const receipt: Receipt = { operationId, graphId: GRAPH, generation: fixture.generation, state: 'committed', changed: true, affectedIds: [id], revision: REV(fixture.revision) };
  fixture.receipts.set(operationId, receipt);
  if (fixture.garbleNextWrite) {
    fixture.garbleNextWrite = false;
    return new Response('<html>502 bad gateway</html>', { status: 502 });
  }
  return json(200, successEnvelope({ serviceId: SERVICE, ...at, revision: receipt.revision!, receipt, result: { nodeId: id, bodyVersion: bodyVersion(args.body as string), node: nodeView(id) } }));
}

interface Run {
  stdout: string;
  stderr: string;
  code: number;
}

const env = (home: string) => ({
  ...process.env,
  ORK_HOME: home,
  ORK_SOCKET: join(box, 'no-daemon.sock'),
  ORK_REPO: '',
  PATH: `${bin}:${process.env.PATH}`,
  NODE_EXTRA_CA_CERTS: cert,
});

function ork(home: string, args: string[], input?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd: join(box, 'nowhere'), env: env(home) }, (err, stdout, stderr) =>
      resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
    );
    child.stdin!.end(input ?? '');
  });
}

const parse = (run: Run) => JSON.parse(run.stdout) as Record<string, any>;
const UP = `htpc:${GRAPH}`;
const DOWN = `down:${GRAPH}`;
const writes = () => fixture.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/setBody'));

async function home(): Promise<string> {
  const h = mkdtempSync(join(box, 'home-'));
  for (const [name, p] of [['htpc', port], ['down', deadPort]] as const) {
    const added = await ork(h, ['remote', 'profile', 'add', name, '--origin', `https://localhost:${p}`, '--service-id', SERVICE, '--credential', 'fixture-cli', '--json']);
    expect(added.code, added.stdout + added.stderr).toBe(0);
  }
  return h;
}

/** Read the body online — which records the draft base — and answer its version. */
async function based(h: string, id = NODE): Promise<string> {
  const read = await ork(h, ['body', id, '--graph', UP, '--json']);
  expect(read.code, read.stderr).toBe(0);
  return parse(read).bodyVersion as string;
}

beforeAll(async () => {
  box = mkdtempSync(join(tmpdir(), 'ork-drafts-cli-'));
  mkdirSync(join(box, 'nowhere'));
  bin = join(box, 'bin');
  mkdirSync(bin);
  writeFileSync(join(box, 'key'), KEY);
  writeFileSync(
    join(bin, 'secret-tool'),
    `#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-cli" ] && cat '${join(box, 'key')}' && exit 0\nexit 1\n`,
  );
  chmodSync(join(bin, 'secret-tool'), 0o755);
  // A port that was free a moment ago and has nothing listening: the service "down".
  deadPort = await new Promise<number>((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => done(p));
    });
  });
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

beforeEach(() => reset());

describe.skipIf(!OPENSSL)('ork body offline: a local draft, never an accepted outcome', () => {
  it('saves only against a recorded base, reports local-draft and exits 4; sync later sends it under the recorded base', async () => {
    const h = await home();
    const base = await based(h);
    fixture.requests = [];

    const saved = await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'written on the train', '--expect-body-version', base, '--json']);
    expect(saved.code, saved.stderr).toBe(4);
    const out = parse(saved);
    expect(out).toMatchObject({ outcome: 'local-draft', accepted: false, id: NODE, serviceId: SERVICE, graphId: GRAPH, draft: { status: 'local', base: { generation: GEN, bodyVersion: base } } });
    expect(out.operationId).toBeUndefined();
    expect(out.receipt).toBeUndefined();
    expect(fixture.requests).toEqual([]);

    // A fresh process sees the saved draft, offline.
    const shown = parse(await ork(h, ['remote', 'draft', 'show', NODE.slice(0, 20), '--graph', DOWN, '--json']));
    expect(shown).toMatchObject({ id: NODE, status: 'local', pendingText: 'written on the train', baseBody: 'first text' });

    // Human output names it as a local draft, too.
    const again = await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'written on the train, more', '--expect-body-version', base]);
    expect(again.code).toBe(4);
    expect(again.stdout).toMatch(/saved as a local draft on this device — not sent/);
    // The CLI's whole-text replacement kept what it replaced.
    const kept = parse(await ork(h, ['remote', 'draft', 'show', NODE, '--graph', DOWN, '--json']));
    expect(kept.recoveries).toMatchObject([{ reason: 'replaced' }]);

    // Back online: one setBody, against the recorded base, and the draft settles.
    const synced = await ork(h, ['remote', 'draft', 'sync', NODE, '--graph', UP, '--json']);
    expect(synced.code, synced.stderr).toBe(0);
    expect(parse(synced)).toMatchObject({ outcome: 'accepted', draft: { status: 'accepted' } });
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.body).toMatchObject({ nodeId: NODE, body: 'written on the train, more', expectBodyVersion: base, expectGeneration: GEN });
    expect(fixture.bodies.get(NODE)).toBe('written on the train, more');
  });

  it('refuses without a recorded base, without or with the wrong expected version, and with an operation ID', async () => {
    const h = await home();
    const base = await based(h);
    const noBase = await ork(h, ['body', OTHER, '--graph', DOWN, '--text', 'x', '--expect-body-version', bodyVersion('other text'), '--json']);
    // Without a base the answer stays the unreachable service, saying why no draft was kept.
    expect([noBase.code, parse(noBase).error.code, parse(noBase).error.details.draft]).toEqual([1, 'ORK_UNAVAILABLE', 'no-base']);
    const noVersion = await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'x', '--json']);
    expect([noVersion.code, parse(noVersion).error.code]).toEqual([1, 'ORK_PRECONDITION_REQUIRED']);
    const wrong = await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'x', '--expect-body-version', bodyVersion('something else'), '--json']);
    expect([wrong.code, parse(wrong).error.code]).toEqual([1, 'ORK_BODY_CONFLICT']);
    const withId = await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'x', '--expect-body-version', base, '--operation-id', 'op-0123456789abcdef', '--json']);
    expect([withId.code, parse(withId).error.code]).toEqual([1, 'ORK_VALIDATION']);
    // None of them saved anything.
    const shown = parse(await ork(h, ['remote', 'draft', 'show', NODE, '--graph', DOWN, '--json']));
    expect(shown).toMatchObject({ status: 'clean', pendingText: null });
  });

  it('a draft that cannot be made durable is reported as not saved, never as a local draft', async () => {
    const h = await home();
    const base = await based(h);
    const drafts = join(h, 'device', 'records', 'draft');
    chmodSync(drafts, 0o500);
    try {
      const run = await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'cannot land', '--expect-body-version', base, '--json']);
      expect(run.code).toBe(1);
      expect(parse(run).error.code).toBe('ORK_DEVICE_STATE_WRITE_FAILED');
      expect(run.stdout).not.toMatch(/local-draft/);
    } finally {
      chmodSync(drafts, 0o700);
    }
    const shown = parse(await ork(h, ['remote', 'draft', 'show', NODE, '--graph', DOWN, '--json']));
    expect(shown).toMatchObject({ status: 'clean', pendingText: null });
  });

  it('refuses every other disconnected mutation, creating no operation or graph history', async () => {
    const h = await home();
    await based(h);
    const create = await ork(h, ['create', 'feature', 'offline idea', '--graph', DOWN, '--json']);
    expect(create.code).toBe(1);
    expect(parse(create).error.code).toMatch(/ORK_UNAVAILABLE|ORK_PRECONDITION_REQUIRED/);
    const other = await ork(h, ['status', NODE, 'done', '--graph', DOWN, '--json']);
    expect(other.code).toBe(1);
    expect(fixture.requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/resolve') && !r.path.endsWith('/body'))).toEqual([]);
  });
});

describe.skipIf(!OPENSSL)('ork remote draft sync: receipts first, then the base', () => {
  it('a moved base is a conflict: nothing is sent, the text is kept; rebase, copy and discard are explicit', async () => {
    const h = await home();
    const base = await based(h);
    expect((await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'my version', '--expect-body-version', base])).code).toBe(4);
    fixture.bodies.set(NODE, 'their version');
    fixture.requests = [];

    const synced = await ork(h, ['remote', 'draft', 'sync', NODE, '--graph', UP, '--json']);
    expect(synced.code).toBe(1);
    expect(parse(synced)).toMatchObject({ outcome: 'conflict', hold: { reason: 'base-changed', current: { body: 'their version' } } });
    expect(writes()).toEqual([]);

    const shown = parse(await ork(h, ['remote', 'draft', 'show', NODE, '--graph', UP, '--json']));
    expect(shown.pendingText).toBe('my version');
    const recovery = shown.recoveries[0];
    expect(recovery).toMatchObject({ reason: 'base-changed' });

    const copied = await ork(h, ['remote', 'draft', 'copy', NODE, recovery.id, '--graph', UP]);
    expect(copied.stdout).toBe('my version');
    expect(parse(await ork(h, ['remote', 'draft', 'show', NODE, '--graph', UP, '--json'])).recoveries).toHaveLength(1);

    const rebased = await ork(h, ['remote', 'draft', 'rebase', NODE, '--graph', UP, '--text', 'their version + mine', '--json']);
    expect(rebased.code, rebased.stderr).toBe(0);
    const sent = await ork(h, ['remote', 'draft', 'sync', NODE, '--graph', UP, '--json']);
    expect(parse(sent)).toMatchObject({ outcome: 'accepted' });
    expect(fixture.bodies.get(NODE)).toBe('their version + mine');

    const discarded = await ork(h, ['remote', 'draft', 'discard', NODE, recovery.id, '--graph', UP, '--json']);
    expect(discarded.code).toBe(0);
    expect(parse(discarded).recoveries.map((r: { id: string }) => r.id)).not.toContain(recovery.id);
  });

  it('a lost reply is unknown (exit 3) under its ID; the next sync asks for that receipt and resends nothing', async () => {
    const h = await home();
    const base = await based(h);
    expect((await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'landed quietly', '--expect-body-version', base])).code).toBe(4);
    fixture.garbleNextWrite = true;
    const lost = await ork(h, ['remote', 'draft', 'sync', NODE, '--graph', UP, '--json']);
    expect(lost.code).toBe(3);
    const operationId = parse(lost).operationId as string;
    expect(parse(lost)).toMatchObject({ outcome: 'unknown', draft: { status: 'unknown', inFlight: { operationId, state: 'unknown' } } });
    fixture.requests = [];

    const settled = await ork(h, ['remote', 'draft', 'sync', NODE, '--graph', UP, '--json']);
    expect(settled.code, settled.stderr).toBe(0);
    // After capability negotiation, the first graph request is the original operation's receipt.
    expect(fixture.requests.filter((r) => r.path.startsWith('/v1/graphs/'))[0]!).toMatchObject({ method: 'GET', path: `/v1/graphs/${GRAPH}/operations/${operationId}` });
    expect(writes()).toEqual([]);
    expect(parse(settled).draft).toMatchObject({ status: 'accepted', inFlight: null, pending: null });
  });

  it('SIGKILL while the save is on the wire: the restarted CLI retries the identical request under the original ID', async () => {
    const h = await home();
    const base = await based(h);
    expect((await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'interrupted', '--expect-body-version', base])).code).toBe(4);
    fixture.hangWrites = true;
    const child = spawn(process.execPath, [CLI, 'remote', 'draft', 'sync', NODE, '--graph', UP, '--json'], { cwd: join(box, 'nowhere'), env: env(h), stdio: 'ignore' });
    for (let i = 0; i < 400 && writes().length === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(writes()).toHaveLength(1);
    const first = writes()[0]!.body!;
    child.kill('SIGKILL');
    await new Promise((r) => child.on('exit', r));

    const shown = parse(await ork(h, ['remote', 'draft', 'show', NODE, '--graph', DOWN, '--json']));
    expect(shown).toMatchObject({ status: 'pending', inFlight: { operationId: first.operationId, state: 'sending' }, pendingText: 'interrupted' });

    // The hung request never reached the graph; its receipt is missing on the same generation.
    fixture.hangWrites = false;
    fixture.requests = [];
    const retried = await ork(h, ['remote', 'draft', 'sync', NODE, '--graph', UP, '--json']);
    expect(retried.code, retried.stderr).toBe(0);
    expect(fixture.requests.map((r) => r.method)).toContain('GET');
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.body).toEqual(first);
    expect(parse(retried)).toMatchObject({ outcome: 'accepted', operationId: first.operationId });
    expect(fixture.bodies.get(NODE)).toBe('interrupted');
  });

  it('a changed generation holds the draft and sends nothing; it is never restamped from a newer read', async () => {
    const h = await home();
    const base = await based(h);
    expect((await ork(h, ['body', NODE, '--graph', DOWN, '--text', 'old generation work', '--expect-body-version', base])).code).toBe(4);
    fixture.generation = 'gen-fixture-000002';
    // Reading another node notes the new generation for the graph; the held draft keeps its own.
    await based(h, OTHER);
    fixture.requests = [];
    const synced = await ork(h, ['remote', 'draft', 'sync', NODE, '--graph', UP, '--json']);
    expect(synced.code).toBe(1);
    expect(parse(synced)).toMatchObject({ outcome: 'held', hold: { reason: 'generation-changed' }, draft: { base: { generation: GEN } } });
    expect(writes()).toEqual([]);
  });
});
