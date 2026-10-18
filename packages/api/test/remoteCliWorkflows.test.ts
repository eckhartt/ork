import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath, type GraphSnapshot, type OrkConfig } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import {
  backlinksOf,
  backlinksResult,
  evaluateSearch,
  frontierOf,
  frontierResult,
  nodeJson,
  searchResult,
  type NodeSnapshot,
} from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import { runList, searchQueryFromFlags, type Filters, type Output } from '../../cli/src/listing.js';
import { REMOTE_COMMANDS } from '../../cli/src/remoteCommands.js';
import { nodeLine, shortId } from '../../cli/src/ui.js';
import { startApiService, type AdministratorIdentity, type ApiService, type IssuedKey } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * The existing CLI vocabulary against migrated graphs, end to end (ticket
 * `01M44WRK8P`; specification `01M44SZ5ZZ` §4, §8, §12).
 *
 * The actual built `ork` runs as its own process — no daemon anywhere
 * (`ORK_SOCKET` names nothing), no checkout — over real HTTPS to the real
 * managed API service: native supervised runner, managed Git, protected
 * metadata, two disposable registered graphs. Every answer is compared with
 * what the service itself holds, and the query commands with the local
 * CLI's own code path run over the very snapshot the service served, so
 * "matches current CLI semantics" is checked against the local code rather
 * than restated.
 *
 * The TLS front is the test's only lever on the network: it counts requests
 * by operation, and for one named operation it can run a competing write
 * before forwarding (a deterministic conflict) or drop the answer after the
 * service handled the request (an uncertain outcome). Keys are real named
 * keys, handed to the CLI by a stand-in `secret-tool` that logs every lookup.
 * The CLI under test is `ORK_CLI_UNDER_TEST` when set (the packaged bundle),
 * else the built `dist/main.js`.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const CLI = process.env.ORK_CLI_UNDER_TEST ?? join(import.meta.dirname, '..', '..', 'cli', 'dist', 'main.js');
const OPENSSL = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const READY = process.platform === 'linux' && HOST !== null && GIT !== null && OPENSSL && existsSync(CLI);
const ME = process.getuid?.() ?? 0;
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };

interface Run {
  stdout: string;
  stderr: string;
  code: number;
}

let box = '';
let service: ApiService | null = null;
let front: ReturnType<typeof Bun.serve> | null = null;

/** What the front does with one operation's next request. */
interface Hook {
  op: string;
  before?: () => Promise<void>;
  dropAnswer?: boolean;
}

const net = {
  counts: new Map<string, number>(),
  hook: null as Hook | null,
  total: 0,
};

afterAll(async () => {
  front?.stop(true);
  await service?.stop().catch(() => {});
  if (box) rmSync(box, { recursive: true, force: true });
});

beforeAll(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-cli-workflows-'));
});

describe.skipIf(!READY)('the CLI vocabulary over two migrated graphs, with no daemon', () => {
  let A = '';
  let B = '';
  let genA = '';
  let rw: IssuedKey;
  let home = '';
  let lookups = '';
  let ork: (args: string[], opts?: { stdin?: string; env?: Record<string, string>; cwd?: string }) => Promise<Run>;
  let json: (args: string[], opts?: { stdin?: string; env?: Record<string, string>; cwd?: string }) => Promise<{ run: Run; out: any }>;
  let commits: (graphId: string) => number;
  let journalled: () => number;
  let head: (graphId: string) => string;
  let invoke: (graphId: string, op: string, args: Record<string, unknown>) => Promise<{ result: any; revision?: string; generation?: string }>;
  let snapshotOf: (graphId: string) => Promise<{ snapshot: GraphSnapshot; config: OrkConfig; revision: string }>;
  const ids: Record<string, string> = {};
  const gA = () => ['--graph', `htpc:${A}`];

  // A regression that started a local service under the client home is stopped here, through that home only.
  afterAll(async () => {
    if (home !== '' && existsSync(join(home, 'daemon.sock'))) await ork(['daemon', 'stop']);
  });
  const gB = () => ['--graph', `htpc:${B}`];

  beforeAll(async () => {
    const roots = { home: join(box, 'home'), hostState: join(box, 'hs') };
    mkdirSync(roots.home, { mode: 0o700 });
    mkdirSync(roots.hostState, { mode: 0o700 });
    initializeManagedService(roots);
    const gh = new FakeGitHub()
      .install('7001')
      .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' })
      .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'other' });
    const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, github: gh, reconcileIntervalMs: 0 });
    expect(started.service, JSON.stringify(started.diagnosis.reasons)).not.toBeNull();
    service = started.service!;
    for (const [repository, set] of [['acme/plans', (id: string) => (A = id)], ['acme/other', (id: string) => (B = id)]] as const) {
      const reg = await service.registry.register(ADMIN, { repository });
      const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
      set(reg.registration.graphId);
      if (repository === 'acme/plans') genA = act.generation;
    }
    rw = (await adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'cli', tier: 'read-write' })) as IssuedKey;
    const ro = (await adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'cli-reader', tier: 'read' })) as IssuedKey;
    const other = (await adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'competitor', tier: 'read-write' })) as IssuedKey;
    const svc = service;
    commits = (graphId) => Number(execFileSync(GIT!, ['rev-list', '--count', 'HEAD'], { cwd: svc.managed.graph(graphId).worktree, encoding: 'utf8' }).trim());
    head = (graphId) => execFileSync(GIT!, ['rev-parse', 'HEAD'], { cwd: svc.managed.graph(graphId).worktree, encoding: 'utf8' }).trim();
    journalled = () => svc.managed.metadata.read((db) => Number((db.query('select count(*) as n from operation_journal').get() as { n: number | bigint }).n));
    invoke = (graphId, op, args) => svc.graphs.invoke(svc.keys.authenticate(other.token), graphId, op as never, args) as never;
    snapshotOf = async (graphId) => {
      const snap = await invoke(graphId, 'snapshot', {});
      const info = await invoke(graphId, 'info', {});
      expect(info.revision).toBe(snap.revision);
      return { snapshot: snap.result as GraphSnapshot, config: info.result.config as OrkConfig, revision: snap.revision! };
    };

    // HTTPS in front of the loopback listener, with the service's own Host; it counts and, on request, interferes.
    const cert = join(box, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(box, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    const upstream = new URL(svc.http.url);
    front = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(box, 'key.pem'), 'utf8') },
      async fetch(req) {
        const url = new URL(req.url);
        const op = /\/operations\/([A-Za-z]+)$/.exec(url.pathname)?.[1] ?? (req.method === 'GET' ? url.pathname : 'other');
        net.total += 1;
        net.counts.set(op, (net.counts.get(op) ?? 0) + 1);
        const hook = net.hook !== null && net.hook.op === op && req.method === 'POST' ? net.hook : null;
        if (hook !== null) net.hook = null;
        await hook?.before?.();
        const headers = new Headers(req.headers);
        headers.set('host', upstream.host);
        const body = req.method === 'GET' ? undefined : await req.arrayBuffer();
        const res = await fetch(`${upstream.origin}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: 'manual' });
        const bytes = await res.arrayBuffer();
        if (hook?.dropAnswer) return new Response('upstream connection reset', { status: 502 });
        return new Response(bytes, { status: res.status, headers: res.headers });
      },
    });

    // The client: a stand-in credential store that logs lookups, a home holding only device state.
    const bin = join(box, 'bin');
    mkdirSync(bin);
    mkdirSync(join(box, 'nowhere'));
    writeFileSync(join(box, 'key-rw'), rw.token);
    writeFileSync(join(box, 'key-ro'), ro.token);
    lookups = join(box, 'lookups.log');
    writeFileSync(lookups, '');
    writeFileSync(
      join(bin, 'secret-tool'),
      `#!/bin/sh\necho "$*" >> '${lookups}'\n` +
        `[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-rw" ] && cat '${join(box, 'key-rw')}' && exit 0\n` +
        `[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-ro" ] && cat '${join(box, 'key-ro')}' && exit 0\nexit 1\n`,
    );
    chmodSync(join(bin, 'secret-tool'), 0o755);
    home = join(box, 'client-home');
    ork = (args, opts = {}) =>
      new Promise((resolve) => {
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
            maxBuffer: 64 * 1024 * 1024,
          },
          (err, stdout, stderr) => resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
        );
        child.stdin!.end(opts.stdin ?? '');
      });
    json = async (args, opts) => {
      const run = await ork([...args, '--json'], opts);
      let out: any = null;
      try {
        out = JSON.parse(run.stdout);
      } catch {
        /* not JSON: the assertion that follows says so */
      }
      return { run, out };
    };
    for (const [name, account] of [['htpc', 'fixture-rw'], ['reader', 'fixture-ro']]) {
      const added = await ork(['remote', 'profile', 'add', name!, '--origin', `https://localhost:${front.port}`, '--service-id', svc.managed.serviceId, '--credential', account!, '--json']);
      expect(added.code, added.stdout + added.stderr).toBe(0);
    }
  });

  const ok = (run: Run) => expect(run.code, run.stdout + run.stderr).toBe(0);

  it('builds a graph through the CLI: info, create with parent, edges, bindings and meta, each one commit', async () => {
    const info = await json([...gA(), 'info']);
    ok(info.run);
    expect(info.out).toMatchObject({ graphId: A, generation: genA, revision: head(A) });
    const before = commits(A);
    const make = async (key: string, args: string[]) => {
      const made = await json([...gA(), 'create', ...args]);
      ok(made.run);
      expect(made.out.receipt).toMatchObject({ state: 'committed', changed: true });
      ids[key] = made.out.id;
      return made.out;
    };
    await make('map', ['group', 'Map of the work']);
    await make('alpha', ['feature', 'Alpha ticket', '--parent', ids.map!, '--branch', 'feat/alpha', '--meta', 'ticket=build', '--body', 'alpha body']);
    await make('beta', ['feature', 'Beta ticket', '--parent', ids.map!, '--edge', `blocks:${ids.alpha}`]);
    await make('gamma', ['bug', 'Gamma bug', '--parent', ids.map!]);
    await make('choice', ['decision', 'Which way', '--parent', ids.map!]);
    await make('leaf', ['doc', 'Leaf doc', '--parent', ids.alpha!]);
    await make('loose', ['research', 'Loose root']);
    expect(commits(A)).toBe(before + 7);
    // A generic create of an app-authored type refuses, and nothing is committed or reserved.
    const journal = journalled();
    const session = await json([...gA(), 'create', 'session', 'not by hand']);
    expect(session.run.code).toBe(1);
    expect(commits(A)).toBe(before + 7);
    expect(session.out.error.code).toMatch(/^ORK_/);
    expect(journalled()).toBeGreaterThanOrEqual(journal);
  });

  it('structural writes name the versions they read, commit once each, and report the node', async () => {
    const before = commits(A);
    const status = await json([...gA(), 'status', ids.alpha!, 'active']);
    ok(status.run);
    expect(status.out).toMatchObject({ id: ids.alpha, status: 'active', graphId: A, receipt: { state: 'committed', changed: true } });
    expect((await json([...gA(), 'retitle', ids.gamma!, 'Gamma bug, renamed'])).out).toMatchObject({ title: 'Gamma bug, renamed' });
    expect((await json([...gA(), 'retype', ids.leaf!, 'research'])).out).toMatchObject({ type: 'research' });
    expect((await json([...gA(), 'parent', ids.leaf!, ids.map!])).out).toMatchObject({ parent: ids.map });
    expect((await json([...gA(), 'parent', ids.leaf!, '--root'])).out).toMatchObject({ parent: null });
    expect((await json([...gA(), 'parent', ids.leaf!, ids.alpha!])).out).toMatchObject({ parent: ids.alpha });
    expect((await json([...gA(), 'edge', 'add', ids.gamma!, 'relates', ids.alpha!])).out.edges).toEqual([{ type: 'relates', to: ids.alpha }]);
    expect((await json([...gA(), 'edge', 'rm', ids.gamma!, 'relates', ids.alpha!])).out.edges).toEqual([]);
    expect((await json([...gA(), 'bind', ids.alpha!, '--pr', '42'])).out.bindings).toEqual({ branch: 'feat/alpha', pr: 42 });
    expect((await json([...gA(), 'bind', ids.alpha!, '--branch', 'none'])).out.bindings).toEqual({ pr: 42 });
    expect((await json([...gA(), 'meta', ids.alpha!, 'size=3', 'note=x'])).out.meta).toEqual({ ticket: 'build', size: 3, note: 'x' });
    expect((await json([...gA(), 'meta', ids.alpha!, 'note='])).out.meta).toEqual({ ticket: 'build', size: 3 });
    expect((await json([...gA(), 'archive', ids.gamma!])).out).toMatchObject({ archived: true, status: 'todo' });
    expect(commits(A)).toBe(before + 13);
    // The human line is the local command's.
    const human = await ork([...gA(), 'status', ids.beta!, 'active']);
    ok(human);
    expect(human.stdout).toBe(`${shortId(ids.beta!)}  active   feature   Beta ticket\n`);
    expect(commits(A)).toBe(before + 14);
    // A same-value write is a committed no-op: a receipt, no commit.
    const noop = await json([...gA(), 'status', ids.beta!, 'active']);
    expect(noop.out.receipt).toMatchObject({ state: 'committed', changed: false });
    expect(commits(A)).toBe(before + 14);
  });

  it('invariants and preconditions refuse usefully: cycle, frozen, protected keys, a stale body version', async () => {
    const before = commits(A);
    const cycle = await json([...gA(), 'parent', ids.map!, ids.alpha!]);
    expect(cycle.run.code).toBe(1);
    expect(cycle.out.error).toMatchObject({ code: 'ORK_CYCLE', outcome: 'rejected' });
    expect((await json([...gA(), 'status', ids.choice!, 'ruled'])).run.code).toBe(0);
    const frozen = await json([...gA(), 'retitle', ids.choice!, 'rewritten']);
    expect(frozen.run.code).toBe(1);
    expect(frozen.out.error).toMatchObject({ code: 'ORK_FROZEN', outcome: 'rejected' });
    // Protected claim keys never reach the service.
    const metaSends = net.counts.get('setMeta') ?? 0;
    const journal = journalled();
    const protectedKey = await json([...gA(), 'meta', ids.alpha!, 'claimed=me']);
    expect(protectedKey.run.code).toBe(1);
    expect(protectedKey.out.error.outcome).toBe('refused');
    expect(journalled()).toBe(journal);
    expect(net.counts.get('setMeta') ?? 0).toBe(metaSends);
    // A body replacement against a version somebody moved past carries their text.
    const read = await json([...gA(), 'body', ids.alpha!]);
    await invoke(A, 'setBody', { operationId: randomUUID(), expectGeneration: genA, nodeId: ids.alpha, body: 'their text', expectBodyVersion: read.out.bodyVersion });
    const conflict = await json([...gA(), 'body', ids.alpha!, '--text', 'my text', '--expect-body-version', read.out.bodyVersion]);
    expect(conflict.run.code).toBe(1);
    expect(conflict.out).toMatchObject({ error: { code: 'ORK_BODY_CONFLICT', outcome: 'rejected' }, id: ids.alpha, body: 'their text', expected: read.out.bodyVersion });
    expect(commits(A)).toBe(before + 2);
  });

  it('a competing structural edit between read and write is a rejected conflict, sent once and never retried', async () => {
    const before = commits(A);
    const node = (await invoke(A, 'resolve', { ref: ids.beta! })).result.node;
    net.hook = {
      op: 'setTitle',
      before: async () => {
        await invoke(A, 'setTitle', { operationId: randomUUID(), expectGeneration: genA, nodeId: ids.beta, title: 'Their title', expectVersion: node.versions.title });
      },
    };
    const sends = net.counts.get('setTitle') ?? 0;
    const mine = await json([...gA(), 'retitle', ids.beta!, 'My title']);
    expect(mine.run.code).toBe(1);
    expect(mine.out.error).toMatchObject({ code: 'ORK_OBJECT_CONFLICT', outcome: 'rejected', receipt: { state: 'rejected' } });
    expect(net.counts.get('setTitle')).toBe(sends + 1);
    expect((await invoke(A, 'resolve', { ref: ids.beta! })).result.node.fm.title).toBe('Their title');
    expect(commits(A)).toBe(before + 1);
  });

  it('claims: inspect, acquire, conflict naming the holder, release by token, force-release of the inspected claim', async () => {
    const before = commits(A);
    const free = await json([...gA(), 'claim', ids.alpha!]);
    ok(free.run);
    expect(free.out).toMatchObject({ id: ids.alpha, claimed: false, owner: null, token: null });
    const took = await json([...gA(), 'claim', ids.alpha!, '--owner', 'worker-1']);
    ok(took.run);
    expect(took.out).toMatchObject({ id: ids.alpha, claimed: true, owner: 'worker-1', receipt: { state: 'committed' } });
    expect(took.out.token).toMatch(/^[0-9a-f]{64}$/);
    // An equal label is not the same claimant.
    const again = await json([...gA(), 'claim', ids.alpha!, '--owner', 'worker-1']);
    expect(again.run.code).toBe(1);
    expect(again.out).toMatchObject({ error: { code: 'ORK_CLAIM_CONFLICT', outcome: 'rejected' }, id: ids.alpha, owner: 'worker-1' });
    const inspected = await ork([...gA(), 'claim', ids.alpha!]);
    expect(inspected.stdout).toContain(`claimed by worker-1\nnode    ${ids.alpha}\ntoken   ${took.out.token}\n`);
    const wrong = await json([...gA(), 'release', ids.alpha!, '--token', 'f'.repeat(64)]);
    expect(wrong.run.code).toBe(1);
    expect(wrong.out.error).toMatchObject({ code: 'ORK_CLAIM_TOKEN_MISMATCH', outcome: 'rejected' });
    const released = await ork([...gA(), 'release', ids.alpha!, '--token', took.out.token]);
    ok(released);
    expect(released.stdout).toContain("released worker-1's claim\n");
    await json([...gA(), 'claim', ids.beta!, '--owner', 'gone-worker']);
    const forced = await json([...gA(), 'release', ids.beta!, '--force']);
    ok(forced.run);
    expect(forced.out).toMatchObject({ released: true, owner: 'gone-worker', forced: true });
    expect(commits(A)).toBe(before + 4);
  });

  it('a lost answer leaves the write unknown under its original ID; status and an identical retry reconcile it once', async () => {
    const before = commits(A);
    net.hook = { op: 'claim', dropAnswer: true };
    const lost = await json([...gA(), 'claim', ids.leaf!, '--owner', 'worker-2']);
    expect(lost.run.code).toBe(3);
    expect(lost.out.error).toMatchObject({ outcome: 'unknown' });
    const operationId = lost.out.error.operationId as string;
    expect(operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(commits(A)).toBe(before + 1);
    const status = await json(['remote', 'op', 'status', operationId]);
    ok(status.run);
    expect(status.out).toMatchObject({ operationId, operation: 'claim', receipt: { state: 'committed', changed: true } });
    // The recovery is the receipt and then the claim read — never a second acquisition, which would conflict with
    // our own lost claim. Reading it commits nothing.
    const before2 = commits(A);
    const claim = await json([...gA(), 'claim', ids.leaf!]);
    expect(claim.out).toMatchObject({ claimed: true, owner: 'worker-2' });
    expect(commits(A)).toBe(before2);
  });

  it('a lost reply with the record still open is retried identically under its original ID, without a second effect', async () => {
    const before = commits(A);
    net.hook = { op: 'setStatus', dropAnswer: true };
    const lost = await json([...gA(), 'status', ids.loose!, 'active']);
    expect(lost.run.code).toBe(3);
    const operationId = lost.out.error.operationId as string;
    const retried = await json(['remote', 'op', 'retry', operationId]);
    ok(retried.run);
    expect(retried.out).toMatchObject({ operationId, operation: 'setStatus', receipt: { state: 'committed', operationId } });
    expect(commits(A)).toBe(before + 1);
    expect((await json(['remote', 'op', 'retry', operationId])).run.code).toBe(1); // settled: nothing left to resend
  });

  it('closeout writes one immutable session record, refusing blank or untouched summaries before anything is sent', async () => {
    const before = commits(A);
    const journal = journalled();
    const blank = await json([...gA(), 'session', 'close', '--node', ids.alpha!, '--stdin'], { stdin: '   \n' });
    expect(blank.run.code).toBe(1);
    const thin = await json([...gA(), 'session', 'close', '--node', ids.alpha!, '--stdin'], { stdin: 'too short' });
    expect(thin.run.code).toBe(1);
    expect(journalled()).toBe(journal);
    const text = '## What changed\n- the alpha slice landed through the remote CLI, with receipts.\n';
    const closed = await json([...gA(), 'session', 'close', '--node', ids.alpha!, '--stdin'], { stdin: text });
    ok(closed.run);
    expect(closed.out).toMatchObject({ type: 'session', status: 'closed', parent: ids.alpha, title: 'session: Alpha ticket', receipt: { state: 'committed' } });
    expect(closed.out.body).toBe(text.trim());
    ids.session = closed.out.id;
    expect(commits(A)).toBe(before + 1);
    // App-authored: its body cannot be rewritten.
    const rewrite = await json([...gA(), 'retitle', ids.session!, 'edited']);
    expect(rewrite.run.code).toBe(1);
  });

  it('ls answers as the local CLI does — JSON and lines, hidden counts and reasons, archived precedence, named roots', async () => {
    const { snapshot, config, revision } = await snapshotOf(A);
    const local = async (ref: string | undefined, flags: Filters & { tree?: boolean }, asJson: boolean) => {
      let stdout = '';
      let stderr = '';
      const out: Output = { stdout: (t) => void (stdout += t), stderr: (t) => void (stderr += t) };
      const client = {
        info: async () => ({ config }),
        snapshot: async () => snapshot,
        resolve: async (r: string) => snapshot.nodes.find((n) => n.fm.id === r || n.fm.id.startsWith(r.toUpperCase()))!,
      };
      await runList(client as never, ref, flags, asJson, out);
      return { stdout, stderr };
    };
    const cases: Array<{ ref?: string; flags: string[]; f: Filters & { tree?: boolean } }> = [
      { flags: [], f: {} },
      { flags: ['--tree'], f: { tree: true } },
      { flags: ['--hidden', '--tree'], f: { hidden: true, tree: true } },
      { flags: ['--all', '--tree'], f: { all: true, tree: true } },
      { flags: ['--archived', '--tree'], f: { archived: true, tree: true } },
      { flags: ['--all', '--archived', '--tree'], f: { all: true, archived: true, tree: true } },
      { flags: ['--type', 'session', '--tree'], f: { type: 'session', tree: true } },
      { flags: ['--category', 'active', '--tree'], f: { category: 'active', tree: true } },
      { ref: ids.map, flags: [], f: {} },
      { ref: ids.map, flags: ['--tree'], f: { tree: true } },
      { ref: ids.map, flags: ['--archived'], f: { archived: true } },
      { ref: ids.map, flags: ['--category', 'todo', '--tree'], f: { category: 'todo', tree: true } },
      { ref: ids.alpha, flags: ['--tree'], f: { tree: true } },
    ];
    for (const c of cases) {
      const args = [...gA(), 'ls', ...(c.ref ? [c.ref] : []), ...c.flags];
      const remote = await json(args);
      ok(remote.run);
      const { serviceId, graphId, generation, revision: at, ...rest } = remote.out;
      expect([serviceId, graphId, generation, at], args.join(' ')).toEqual([service!.managed.serviceId, A, genA, revision]);
      expect(rest, args.join(' ')).toEqual(JSON.parse((await local(c.ref, c.f, true)).stdout));
      const human = await ork(args);
      ok(human);
      expect(human.stdout, args.join(' ')).toBe((await local(c.ref, c.f, false)).stdout);
    }
    // The default listing hides the archived bug and the session record, and says why.
    const plain = await ork([...gA(), 'ls', ids.map!, '--tree']);
    expect(plain.stdout).toMatch(/\(2 hidden — (1 archived, 1 session|1 session, 1 archived); --all shows everything\)\n$/);
  });

  it('search, backlinks, frontier, export, log and prompt answer from the service with the local keys and lines', async () => {
    const { snapshot, config, revision } = await snapshotOf(A);
    const strip = (o: any) => {
      const { serviceId, graphId, generation, revision: at, ...rest } = o;
      expect([serviceId, graphId, generation, at]).toEqual([service!.managed.serviceId, A, genA, revision]);
      return rest;
    };
    for (const flags of [[], ['--all'], ['--archived'], ['--type', 'bug', '--all']]) {
      const f: Filters = { all: flags.includes('--all'), archived: flags.includes('--archived'), ...(flags.includes('--type') ? { type: 'bug' } : {}) };
      const remote = await json([...gA(), 'search', 'ticket', ...flags]);
      ok(remote.run);
      expect(strip(remote.out)).toEqual(searchResult('ticket', evaluateSearch(snapshot, searchQueryFromFlags('ticket', f))));
    }
    // Search has no hidden-type gate: the session record's words find it.
    expect((await json([...gA(), 'search', 'remote CLI, with receipts'])).out.results.map((r: any) => r.id)).toEqual([ids.session]);
    const hits = evaluateSearch(snapshot, searchQueryFromFlags('ticket', {}));
    expect((await ork([...gA(), 'search', 'ticket'])).stdout).toBe(hits.map((h) => `${nodeLine(h.node)}\n${h.excerpt ? `    ${h.excerpt}\n` : ''}`).join(''));

    const back = await json([...gA(), 'backlinks', ids.alpha!]);
    expect(strip(back.out)).toEqual(backlinksResult(ids.alpha!, backlinksOf(snapshot, ids.alpha!)));
    expect((await ork([...gA(), 'backlinks', ids.alpha!])).stdout).toBe(
      backlinksOf(snapshot, ids.alpha!).map((l) => `←${l.edgeType.padEnd(11)} ${nodeLine(l.node)}\n`).join(''),
    );

    for (const flags of [[], ['--tree'], ['--blocked'], ['--blocked', '--tree']]) {
      const opts = { tree: flags.includes('--tree'), blocked: flags.includes('--blocked') };
      const entries = frontierOf(snapshot, ids.map!, config, opts);
      const remote = await json([...gA(), 'frontier', ids.map!, ...flags]);
      expect(strip(remote.out)).toEqual(frontierResult(ids.map!, opts.blocked ? 'blocked' : 'frontier', entries));
      const byId = new Map(snapshot.nodes.map((n) => [n.fm.id, n]));
      const lines = entries.map((e) => `${nodeLine(e.node)}\n${e.blockers.map((b) => `    blocked by ${shortId(b.fm.id)}  ${b.fm.title}\n`).join('')}`).join('');
      expect((await ork([...gA(), 'frontier', ids.map!, ...flags])).stdout).toBe(lines || '(none)\n');
      expect(byId.size).toBeGreaterThan(0);
    }
    expect((await ork([...gA(), 'frontier', ids.map!, '--blocked'])).stdout).toContain('blocked by');

    const exported = await ork([...gA(), 'export']);
    ok(exported);
    const doc = JSON.parse(exported.stdout);
    expect(Object.keys(doc)).toEqual(['format', 'serviceId', 'graphId', 'generation', 'revision', 'config', 'nodes', 'problems']);
    expect(doc.nodes).toEqual(snapshot.nodes.map((n: NodeSnapshot) => nodeJson(n, true)));
    expect(doc.config).toEqual(config);
    expect(exported.stdout).not.toContain(service!.managed.graph(A).worktree);

    const log = await json([...gA(), 'log', ids.alpha!]);
    ok(log.run);
    const history = execFileSync(GIT!, ['log', '--format=%H %ad %s', '--date=short', '--', snapshot.nodes.find((n) => n.fm.id === ids.alpha)!.file], {
      cwd: service!.managed.graph(A).worktree,
      encoding: 'utf8',
    })
      .trim()
      .split('\n');
    expect(log.out.commits.map((c: any) => `${c.hash} ${c.date} ${c.subject}`)).toEqual(history);
    expect(log.out.commits[0]).toMatchObject({ sha: history[0]!.slice(0, 7) });
    expect((await ork([...gA(), 'log', ids.alpha!])).stdout.trim().split('\n')).toEqual(history.map((l) => `${l.slice(0, 7)}${l.slice(40)}`));

    const prompt = await json([...gA(), 'prompt', 'close.md']);
    ok(prompt.run);
    expect(prompt.out).toMatchObject({ name: 'close.md', source: 'graph', graphId: A });
    expect(prompt.out.version).toMatch(/^object-v1:/);
    const missing = await json([...gA(), 'prompt', 'no-such-template.md']);
    expect(missing.run.code).toBe(1);
    expect(missing.out.error.code).toBe('ORK_NOT_FOUND');
  });

  it('taxonomy writes through addTypes and adoptSeedTypes, with no-op outcomes', async () => {
    const before = commits(A);
    const added = await json([...gA(), 'config', 'add-type', 'widget']);
    ok(added.run);
    expect(added.out).toMatchObject({ added: ['widget'], present: [], receipt: { state: 'committed', changed: true } });
    expect(commits(A)).toBe(before + 1);
    const again = await ork([...gA(), 'config', 'add-type', 'widget']);
    ok(again);
    expect(again.stdout).toBe('widget is already on this branch — nothing to do\n');
    expect((await ork([...gA(), 'migrate', '--adopt-seed-types', '--dry-run'])).stdout).toBe('every seed type is already on this branch — nothing to do\n');
    const adopt = await json([...gA(), 'migrate', '--adopt-seed-types']);
    ok(adopt.run);
    expect(adopt.out).toMatchObject({ added: [], receipt: { state: 'committed', changed: false } });
    expect(commits(A)).toBe(before + 1);
    expect(Object.keys((await invoke(A, 'info', {})).result.config.types)).toContain('widget');
    // The format migration and the shared-daemon conversion are local maintenance: refused, nothing sent.
    const sent = net.total;
    for (const args of [['migrate'], ['migrate', '--shared-daemon'], ['migrate', '--dry-run']]) {
      const refused = await json([...gA(), ...args]);
      expect(refused.run.code, args.join(' ')).toBe(1);
      expect(refused.out.error.code).toBe('ORK_CAPABILITY_UNSUPPORTED');
    }
    expect(net.total).toBe(sent);
  });

  it('config add-type --status declares a new type\'s statuses through addTypes; info lists them in order', async () => {
    const before = commits(A);
    const declare = ['--status', 'active:active', '--status', 'superseded:done', '--status', 'retired:dropped'];
    const added = await json([...gA(), 'config', 'add-type', 'memory', ...declare]);
    ok(added.run);
    expect(added.out).toMatchObject({ added: ['memory'], present: [], receipt: { state: 'committed', changed: true } });
    expect(commits(A)).toBe(before + 1);
    expect((await ork([...gA(), 'info'])).stdout).toMatch(/\n {2}memory +active \| superseded \| retired\n/);
    const made = await json([...gA(), 'create', 'memory', 'prefers short answers']);
    ok(made.run);
    expect(made.out).toMatchObject({ type: 'memory', status: 'active' });
    // A declaration for a type that exists refuses, and nothing is committed.
    const after = commits(A);
    const refused = await json([...gA(), 'config', 'add-type', 'memory', '--status', 'open:todo']);
    expect(refused.run.code).toBe(1);
    expect(refused.out.error).toMatchObject({ code: 'ORK_VALIDATION' });
    expect(refused.out.error.message).toContain('the resulting taxonomy is not an addition: type memory is already declared');
    expect(commits(A)).toBe(after);
  });

  it('sync requests publication and reports accepted, published and recoverable separately; no graph commit', async () => {
    const before = commits(A);
    const synced = await json([...gA(), 'sync']);
    ok(synced.run);
    expect(synced.out).toMatchObject({ graphId: A, receipt: { state: 'committed', changed: false }, accepted: { revision: head(A) } });
    expect(synced.out.published).toHaveProperty('state');
    expect(synced.out.recoverable).toHaveProperty('state');
    expect(commits(A)).toBe(before);
    const human = await ork([...gA(), 'sync']);
    ok(human);
    const lines = human.stdout.trimEnd().split('\n');
    expect(lines.map((l) => l.split(/\s+/)[0])).toEqual(['accepted', 'published', 'recoverable']);
    expect(lines[0]).toContain(head(A).slice(0, 12));
  });

  it('the second graph is separate: refs do not cross, and writes to one leave the other untouched', async () => {
    const info = await json([...gB(), 'info']);
    ok(info.run);
    const beforeA = commits(A);
    const made = await json([...gB(), 'create', 'group', 'Map of the work']);
    ok(made.run);
    expect(made.out.graphId).toBe(B);
    expect(commits(A)).toBe(beforeA);
    const crossed = await json([...gB(), 'show', ids.alpha!]);
    expect(crossed.run.code).toBe(1);
    expect(crossed.out.error.code).toBe('ORK_NOT_FOUND');
    const listed = await json([...gB(), 'ls']);
    expect(listed.out.nodes.map((n: any) => n.id)).toEqual([made.out.id]);
    const edge = await json([...gB(), 'edge', 'add', made.out.id, 'relates', ids.alpha!]);
    expect(edge.run.code).toBe(1);
    expect(edge.out.error.code).toBe('ORK_NOT_FOUND');
  });

  it('a read-only key reads, and its writes never commit', async () => {
    const reader = ['--graph', `reader:${A}`];
    ok(await ork([...reader, 'ls']));
    const before = commits(A);
    const write = await json([...reader, 'status', ids.loose!, 'done']);
    expect([1, 3]).toContain(write.run.code);
    expect(write.out.error.code).toBe('ORK_SCOPE_DENIED');
    expect(commits(A)).toBe(before);
  });

  it('observation is unsupported with liveness unknown, local-only commands refuse a migrated graph, and zoom with no window is ORK_NO_UI; none reaches the service', async () => {
    const sent = net.total;
    const looked = readFileSync(lookups, 'utf8');
    for (const args of [['tether', ids.alpha!], ['untether', ids.alpha!], ['tethers']]) {
      const r = await json([...gA(), ...args], { env: { ATC_SESSION_ID: 'atc-fixture' } });
      expect(r.run.code, args.join(' ')).toBe(1);
      expect(r.out.error).toMatchObject({ code: 'ORK_CAPABILITY_UNSUPPORTED', details: { liveness: 'unknown' } });
    }
    for (const args of [['init'], ['daemon', 'start', '--repo', join(box, 'nowhere')]]) {
      const r = await json([...gA(), ...args]);
      expect(r.run.code, args.join(' ')).toBe(1);
      expect(r.out.error.code).toBe('ORK_CAPABILITY_UNSUPPORTED');
    }
    // Zoom is local desktop navigation (`01M44WRW8H`): with no window open it
    // is ORK_NO_UI, answered before anything is read, sent or started.
    const zoom = await json([...gA(), 'zoom', ids.alpha!]);
    expect(zoom.run.code).toBe(1);
    expect(zoom.out.error.code).toBe('ORK_NO_UI');
    const ui = await ork([...gA(), 'ui-credentials']);
    expect(ui.code).toBe(1);
    expect(JSON.parse(ui.stdout).error.code).toBe('ORK_CAPABILITY_UNSUPPORTED');
    // Administration goes to a private local socket with checked OS identity — never to the service with the graph key.
    const adminRun = await json([...gA(), 'admin', 'keys', 'list', '--host-state', join(box, 'no-host-state')]);
    expect(adminRun.run.code).toBe(1);
    expect(net.total).toBe(sent);
    expect(readFileSync(lookups, 'utf8')).toBe(looked);
    expect(existsSync(join(box, 'no-daemon.sock'))).toBe(false);
    expect(existsSync(join(home, 'daemon.sock'))).toBe(false);
  });

  it('a checkout associated with a graph routes there with no --graph; its local-service commands refuse', async () => {
    const checkout = join(box, 'checkout');
    mkdirSync(join(checkout, 'sub'), { recursive: true });
    ok(await ork(['remote', 'associate', '--profile', 'htpc', '--graph-id', A, '--checkout', checkout]));
    const listed = await json(['ls', '--tree'], { cwd: join(checkout, 'sub') });
    ok(listed.run);
    expect(listed.out.graphId).toBe(A);
    const viaRepo = await json(['--repo', checkout, 'show', ids.alpha!]);
    expect(viaRepo.out).toMatchObject({ id: ids.alpha, graphId: A });
    const sent = net.total;
    for (const args of [['daemon', 'start'], ['init'], ['ui-credentials']]) {
      const r = await ork(args, { cwd: checkout });
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stdout + r.stderr).toContain('migrated graph');
    }
    expect((await ork(['daemon', 'start', '--repo', checkout])).code).toBe(1);
    expect(net.total).toBe(sent);
    expect(existsSync(join(home, 'daemon.sock'))).toBe(false);
    // write-skill renders from the graph's own taxonomy, read from the service.
    const skill = await ork(['write-skill', '--print'], { cwd: checkout });
    ok(skill);
    expect(skill.stderr).not.toContain('built-in defaults');
    expect(readdirSync(checkout).sort()).toEqual(['sub']);
  });

  it('offline: reads and structural writes refuse, a body with a recorded base is a distinct local draft', async () => {
    // Record a base while connected.
    const read = await json([...gA(), 'body', ids.loose!]);
    ok(read.run);
    const offline = await ork(['remote', 'profile', 'add', 'htpc', '--replace', '--origin', 'https://localhost:9', '--service-id', service!.managed.serviceId, '--credential', 'fixture-rw']);
    ok(offline);
    try {
      const before = commits(A);
      for (const args of [['ls'], ['status', ids.loose!, 'done'], ['claim', ids.loose!, '--owner', 'x'], ['sync'], ['session', 'close', '--node', ids.loose!]]) {
        const r = await json([...gA(), ...args]);
        expect(r.run.code, args.join(' ')).toBe(1);
        expect(r.out.error).toMatchObject({ code: 'ORK_UNAVAILABLE', outcome: 'refused' });
      }
      const draft = await json([...gA(), 'body', ids.loose!, '--text', 'typed offline', '--expect-body-version', read.out.bodyVersion]);
      expect(draft.run.code).toBe(4);
      expect(draft.out).toMatchObject({ outcome: 'local-draft', accepted: false, id: ids.loose });
      const noBase = await json([...gA(), 'body', ids.alpha!, '--text', 'typed offline', '--expect-body-version', read.out.bodyVersion]);
      expect(noBase.run.code).toBe(1);
      expect(commits(A)).toBe(before);
    } finally {
      ok(await ork(['remote', 'profile', 'add', 'htpc', '--replace', '--origin', `https://localhost:${front!.port}`, '--service-id', service!.managed.serviceId, '--credential', 'fixture-rw']));
    }
    // Back online, the draft sends under the recorded base and is accepted.
    const sent = await json(['--graph', `htpc:${A}`, 'remote', 'draft', 'sync', ids.loose!]);
    ok(sent.run);
    expect((await invoke(A, 'body', { nodeId: ids.loose })).result.body).toBe('typed offline');
  });

  it('the client holds device state only, and every routed command in the matrix names served catalogue operations', async () => {
    expect(existsSync(join(box, 'no-daemon.sock'))).toBe(false);
    expect(readdirSync(home).filter((f) => f !== 'device')).toEqual([]);
    expect(readdirSync(join(box, 'nowhere'))).toEqual([]);
    const caps = (await (await fetch(`${service!.http.url}/v1/capabilities`, { headers: { authorization: `Bearer ${rw.token}` } })).json()) as { result: { operations: string[] } };
    for (const [command, routing] of Object.entries(REMOTE_COMMANDS)) {
      if (routing.kind !== 'operation') continue;
      for (const op of routing.operations) expect(caps.result.operations, `${command} → ${op}`).toContain(op);
    }
    // Everything the CLI sent in this file was a served catalogue operation, a receipt lookup or discovery.
    for (const op of net.counts.keys()) {
      if (op.startsWith('/v1/')) expect(['/v1/capabilities', '/v1/graphs'].includes(op) || /^\/v1\/graphs\/[^/]+\/operations\/[^/]+$/.test(op), op).toBe(true);
      else expect(caps.result.operations, op).toContain(op);
    }
    expect(net.counts.has('context')).toBe(false);
  });
});
