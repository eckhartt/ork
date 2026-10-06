import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newUlid, serializeNodeFile, serviceHostPath, type NodeFrontmatter } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { STREAM_ROUTE } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import type { GraphSnapshot, NodeSnapshot } from '@ork/core/types';
import { RemoteGraphBridge } from '../../../app/src/remote/bridge.js';
import { planeDraftPort, type RemoteDraftView } from '../../../app/src/remote/drafts.js';
import type { RemoteNative } from '../../../app/src/remote/native.js';
import { RemotePlane } from '../../../app/src/remote/plane.js';
import { startApiService, type AdministratorIdentity, type ApiService, type IssuedKey } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Data tiers and isolation over the client transports (release-acceptance
 * ticket `01M44WRZK792PZW02G1S56G72V`, specification row 4 "Data tiers and
 * isolation": read-only cannot mutate; read/write reaches current and newly
 * registered graphs; two graphs with identical node IDs remain distinct;
 * unregistered graphs and suspended content, history, receipts and events
 * refuse).
 *
 * Real things: managed homes, the native supervised runner and Git, the
 * managed API service with disposable registered graphs (the GitHub App is
 * the in-memory `FakeGitHub`, and suspension is its verified removal through
 * the registry's own reconciliation), real named keys issued over the private
 * administrator socket — **before any graph exists** — and the actual `ork`
 * CLI (`ORK_CLI_UNDER_TEST` when set, the packaged bundle; else the built
 * `dist/main.js`) as its own process over real HTTPS and WSS on loopback.
 * The desktop is the window's own remote modules (`app/src/remote`: bridge,
 * plane, stream rules, draft port) over a chassis stand-in that spawns the
 * CLI's `remote-graph bridge` and `remote-graph stream` exactly as
 * `remote_graph.rs` does, the same stand-in `desktopRemote.test.ts` uses.
 *
 * Not real: no webview, no Tauri, and no visual claim; the TLS front is a
 * self-signed loopback proxy; keys reach the client through a stand-in
 * `secret-tool` that logs only its arguments — no OS keychain, no network,
 * no GitHub, no push. No daemon is anywhere: `ORK_SOCKET` names nothing, and
 * the test asserts the client home never grows one and no checkout gains a
 * local store.
 *
 * Both graphs A and B are seeded, the way imported history arrives, with a
 * node of the very same ID (`X`) carrying different titles and bodies.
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
const children = new Set<ChildProcess>();

const net = {
  counts: new Map<string, number>(),
  sockets: new Set<{ close(code?: number, reason?: string): void }>(),
};

afterAll(async () => {
  // Only the processes this file started, by their own handles.
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  front?.stop(true);
  await service?.stop().catch(() => {});
  if (box) rmSync(box, { recursive: true, force: true });
});

beforeAll(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-client-authz-'));
});

// ── the chassis, as remote_graph.rs runs it (as desktopRemote.test.ts) ──

class Chassis implements RemoteNative {
  private next = 0;
  private readonly streams = new Map<number, ChildProcess>();
  private listener: ((stream: number, line: string) => void) | null = null;
  readonly printed: string[] = [];

  constructor(private readonly env: Record<string, string>) {}

  request(request: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [CLI, 'remote-graph', 'bridge'], { env: this.env, maxBuffer: 64 * 1024 * 1024 }, (_err, stdout) => {
        children.delete(child);
        const line = stdout.split('\n').filter((l) => l.trim() !== '').pop() ?? '';
        this.printed.push(line);
        let answer: { ok?: boolean; result?: unknown; error?: unknown };
        try {
          answer = JSON.parse(line);
        } catch {
          reject({ code: 'ORK_REMOTE_BRIDGE', message: 'the remote-graph bridge gave no readable answer; the outcome is unknown' });
          return;
        }
        if (answer.ok === true) resolve(answer.result);
        else reject(answer.error ?? { code: 'ORK_REMOTE_BRIDGE', message: 'unreadable' });
      });
      children.add(child);
      child.stdin!.end(`${JSON.stringify(request)}\n`);
    });
  }

  async openStream(profileId: string): Promise<number> {
    const id = (this.next += 1);
    const child = spawn(process.execPath, [CLI, 'remote-graph', 'stream', '--profile', profileId], { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    this.streams.set(id, child);
    child.stdin!.on('error', () => {});
    let ended = false;
    createInterface({ input: child.stdout! }).on('line', (line) => {
      if (line.trim() === '') return;
      this.printed.push(line);
      if (line.includes('"kind":"end"')) ended = true;
      this.listener?.(id, line);
    });
    child.on('exit', () => {
      children.delete(child);
      this.streams.delete(id);
      if (!ended) this.listener?.(id, JSON.stringify({ kind: 'end', code: 1006, reason: 'the stream process exited' }));
    });
    return id;
  }

  private live(stream: number): ChildProcess | null {
    const child = this.streams.get(stream);
    if (child === undefined || child.exitCode !== null || child.signalCode !== null || child.stdin === null || child.stdin.destroyed) return null;
    return child;
  }

  async sendStream(stream: number, frame: unknown): Promise<void> {
    this.live(stream)?.stdin!.write(`${JSON.stringify(frame)}\n`);
  }

  async closeStream(stream: number): Promise<void> {
    const child = this.live(stream);
    if (child === null) return;
    child.stdin!.write('{"type":"close"}\n');
    child.stdin!.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async onStreamLine(listener: (stream: number, line: string) => void): Promise<() => void> {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  killAll(): void {
    for (const child of this.streams.values()) child.kill('SIGKILL');
  }
}

async function until<T>(read: () => T | undefined | null | false, what: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Plain Git in the graph's worktree, as an importer's history would arrive — test fixture only (as graphReads.test.ts). */
function git(cwd: string, ...args: string[]): string {
  return execFileSync(GIT!, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Importer', '-c', 'user.email=importer@ork.invalid', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

/** Commit `files` on the graph's data branch and record it as the accepted head, before anything has loaded the graph. */
function seed(svc: ApiService, graphId: string, files: Record<string, string>): void {
  const graph = svc.managed.graph(graphId);
  const before = git(graph.worktree, 'rev-parse', 'HEAD');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(graph.worktree, path)), { recursive: true });
    writeFileSync(join(graph.worktree, path), content);
  }
  git(graph.worktree, 'add', '-A');
  git(graph.worktree, 'commit', '-q', '--no-verify', '-m', 'import: seeded history');
  svc.managed.recordAcceptedHead(graphId, before, git(graph.worktree, 'rev-parse', 'HEAD'));
}

/** The node ID both seeded graphs hold. */
const X = newUlid();
const xFile = (label: string) =>
  serializeNodeFile({ id: X, type: 'feature', title: `Shared ID in ${label}`, status: 'todo' } as NodeFrontmatter, `the ${label} body of the shared node`);

describe.skipIf(!READY)('keys issued before registration, over the CLI and the desktop bridge, with no daemon', () => {
  let A = '';
  let B = '';
  let C = '';
  let gh: FakeGitHub;
  let hostState = '';
  let home = '';
  let lookups = '';
  let env: Record<string, string> = {};
  let origin = '';
  let svcUrl = '';
  let rw: IssuedKey;
  let ro: IssuedKey;
  let observer: IssuedKey;
  const checkouts: Record<string, string> = {};
  /** What the CLI listed before any graph was registered. */
  let listedBefore: unknown = null;
  let deskListedBefore: unknown = null;
  /** The last committed B write the CLI recorded, for the suspended receipt read. */
  let bOperationId = '';
  let ork: (args: string[], opts?: { stdin?: string; cwd?: string }) => Promise<Run>;
  let json: (args: string[], opts?: { stdin?: string; cwd?: string }) => Promise<{ run: Run; out: any }>;
  let commits: (graphId: string) => number;
  let head: (graphId: string) => string;
  let invoke: (graphId: string, op: string, args: Record<string, unknown>) => Promise<{ result: any; revision?: string; generation?: string }>;
  const ok = (run: Run) => expect(run.code, run.stdout + run.stderr).toBe(0);
  const on = (profile: string, graphId: string) => ['--graph', `${profile}:${graphId}`];
  const bodyOf = async (graphId: string, nodeId: string) => ((await invoke(graphId, 'body', { nodeId })).result as { body: string }).body;
  const noLocalWriter = () => {
    expect(existsSync(join(home, 'daemon.sock'))).toBe(false);
    expect(existsSync(join(box, 'no-daemon.sock'))).toBe(false);
    for (const checkout of Object.values(checkouts)) expect(readdirSync(checkout)).toEqual([]);
  };

  // A regression that started a local service under the client home is stopped here, through that home only.
  afterAll(async () => {
    if (home !== '' && existsSync(join(home, 'daemon.sock'))) await ork(['daemon', 'stop']);
  });

  beforeAll(async () => {
    // The front first: its origin is the one the service must allow (as desktopRemote.test.ts).
    const cert = join(box, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(box, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    type Data = { protocols: string[]; origin: string | null; upstream?: WebSocket; queue: Array<string | ArrayBuffer | Uint8Array> };
    front = Bun.serve<Data, never>({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(box, 'key.pem'), 'utf8') },
      async fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === STREAM_ROUTE && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          const protocols = (req.headers.get('sec-websocket-protocol') ?? '').split(',').map((p) => p.trim()).filter(Boolean);
          const upgraded = server.upgrade(req, { data: { protocols, origin: req.headers.get('origin'), queue: [] }, headers: { 'Sec-WebSocket-Protocol': 'ork.stream.v1' } });
          return upgraded ? undefined : new Response('upgrade failed', { status: 400 });
        }
        const op = /\/operations\/([A-Za-z]+)$/.exec(url.pathname)?.[1] ?? (req.method === 'GET' ? url.pathname : 'other');
        net.counts.set(op, (net.counts.get(op) ?? 0) + 1);
        const headers = new Headers(req.headers);
        headers.set('host', new URL(svcUrl).host);
        const body = req.method === 'GET' ? undefined : await req.arrayBuffer();
        const res = await fetch(`${svcUrl}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: 'manual' });
        return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
      },
      websocket: {
        open(ws) {
          net.sockets.add(ws);
          const upstream = new WebSocket(`${svcUrl.replace('http://', 'ws://')}${STREAM_ROUTE}`, {
            protocols: ws.data.protocols,
            headers: ws.data.origin === null ? {} : { origin: ws.data.origin },
          } as never);
          ws.data.upstream = upstream;
          upstream.addEventListener('open', () => {
            for (const m of ws.data.queue.splice(0)) upstream.send(m as string);
          });
          upstream.addEventListener('message', (e) => ws.send(e.data as string));
          upstream.addEventListener('close', (e) => ws.close(e.code >= 4000 || e.code === 1000 || e.code === 1008 ? e.code : 1011, e.reason));
        },
        message(ws, message) {
          const up = ws.data.upstream;
          if (up !== undefined && up.readyState === WebSocket.OPEN) up.send(message as string);
          else ws.data.queue.push(message as string);
        },
        close(ws) {
          net.sockets.delete(ws);
          ws.data.upstream?.close();
        },
      },
    });
    origin = `https://localhost:${front.port}`;

    const roots = { home: join(box, 'home'), hostState: join(box, 'hs') };
    hostState = roots.hostState;
    mkdirSync(roots.home, { mode: 0o700 });
    mkdirSync(roots.hostState, { mode: 0o700 });
    initializeManagedService(roots);
    gh = new FakeGitHub()
      .install('7001')
      .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' })
      .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'other' })
      .grant('7001', { repositoryId: '1003', owner: 'acme', name: 'later' });
    const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, github: gh, reconcileIntervalMs: 0, http: { allowedOrigins: [origin] } });
    expect(started.service, JSON.stringify(started.diagnosis.reasons)).not.toBeNull();
    service = started.service!;
    svcUrl = service.http.url;
    const svc = service;

    // The keys first: no graph is registered yet.
    expect(svc.registry.list()).toEqual([]);
    const admin = (command: string, args: Record<string, unknown>) => adminRequest(join(hostState, ADMIN_SOCKET_NAME), command as never, args);
    rw = (await admin('keys.issue', { name: 'client', tier: 'read-write' })) as IssuedKey;
    ro = (await admin('keys.issue', { name: 'client-reader', tier: 'read' })) as IssuedKey;
    observer = (await admin('keys.issue', { name: 'observer', tier: 'read-write' })) as IssuedKey;
    invoke = (graphId, op, args) => svc.graphs.invoke(svc.keys.authenticate(observer.token), graphId, op as never, args) as never;
    head = (graphId) => execFileSync(GIT!, ['rev-parse', 'HEAD'], { cwd: svc.managed.graph(graphId).worktree, encoding: 'utf8' }).trim();
    commits = (graphId) => Number(execFileSync(GIT!, ['rev-list', '--count', 'HEAD'], { cwd: svc.managed.graph(graphId).worktree, encoding: 'utf8' }).trim());

    // The client: a stand-in credential store, a home with only device state.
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
    for (const name of ['plans', 'other', 'later', 'unregistered']) {
      checkouts[name] = join(box, 'checkouts', name);
      mkdirSync(checkouts[name]!, { recursive: true });
    }
    env = {
      ...(process.env as Record<string, string>),
      ORK_HOME: home,
      ORK_SOCKET: join(box, 'no-daemon.sock'),
      ORK_REPO: '',
      PATH: `${bin}:${process.env.PATH}`,
      NODE_EXTRA_CA_CERTS: cert,
    };
    ork = (args, opts = {}) =>
      new Promise((resolve) => {
        const child = execFile(process.execPath, [CLI, ...args], { cwd: opts.cwd ?? join(box, 'nowhere'), env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
          resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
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

    // Configure the CLI's profiles and the desktop's (through its own settings bridge) with the pre-issued keys.
    ok(await ork(['remote', 'profile', 'add', 'htpc', '--origin', origin, '--service-id', svc.managed.serviceId, '--credential', 'fixture-rw']));
    ok(await ork(['remote', 'profile', 'add', 'reader', '--origin', origin, '--service-id', svc.managed.serviceId, '--credential', 'fixture-ro']));
    const settings = new RemoteGraphBridge((r) => new Chassis(env).request(r));
    await settings.saveProfile({ profileId: 'desk', serviceId: svc.managed.serviceId, origin, account: 'fixture-rw', replace: false });
    await settings.saveProfile({ profileId: 'desk-reader', serviceId: svc.managed.serviceId, origin, account: 'fixture-ro', replace: false });
    ok(await ork(['remote', 'desktop', 'direct']));
    // The same keys, before registration, see a service with no graph.
    const before = await json(['remote', 'graphs', 'htpc']);
    ok(before.run);
    listedBefore = before.out.graphs;
    deskListedBefore = (await settings.graphs('desk')).graphs;

    // Only now are the graphs registered and activated, and A and B seeded with the same node ID.
    for (const [repository, set, label] of [
      ['acme/plans', (id: string) => (A = id), 'A'],
      ['acme/other', (id: string) => (B = id), 'B'],
    ] as const) {
      const reg = await svc.registry.register(ADMIN, { repository });
      await svc.registry.activate(ADMIN, { graph: reg.registration.graphId });
      set(reg.registration.graphId);
      seed(svc, reg.registration.graphId, { [`nodes/${X}-shared.md`]: xFile(label) });
    }
    // Associations name a registered graph, so they follow registration; no key is touched.
    ok(await ork(['remote', 'associate', '--profile', 'htpc', '--graph-id', A, '--checkout', checkouts.plans!]));
    await settings.associate({ profileId: 'desk', graphId: B, checkout: checkouts.other!, replace: false });
  }, 120_000);

  /** One window on the given profile, opened on the given graphs by explicit refs. */
  async function window(profileId: string, graphs: Array<[string, string]>) {
    const chassis = new Chassis(env);
    const bridge = new RemoteGraphBridge((r) => chassis.request(r));
    const plane = new RemotePlane(chassis, bridge);
    await plane.start();
    const keys = graphs.map(([graphId, name]) => plane.open({ profileId, serviceId: service!.managed.serviceId, graphId }, null, name));
    return { chassis, bridge, plane, keys };
  }
  const nodeIn = (plane: RemotePlane, key: string, id: string): NodeSnapshot | undefined =>
    (plane.entry(key)?.snapshot as GraphSnapshot | null)?.nodes.find((n) => n.fm.id === id);

  let win: Awaited<ReturnType<typeof window>>;

  it('a read/write key issued before any graph existed reaches graphs registered after it through the CLI', async () => {
    expect(listedBefore).toEqual([]);
    const listed = await json(['remote', 'graphs', 'htpc']);
    ok(listed.run);
    expect(listed.out.graphs.map((g: any) => [g.graphId, g.availability]).sort()).toEqual([[A, 'available'], [B, 'available']].sort());
    for (const graphId of [A, B]) {
      const info = await json([...on('htpc', graphId), 'info']);
      ok(info.run);
      expect(info.out).toMatchObject({ graphId, revision: head(graphId) });
    }
    // Create and edit a body in A, from a checkout associated after registration (no --graph).
    const beforeA = commits(A);
    const made = await json(['create', 'feature', 'Made with a pre-issued key'], { cwd: checkouts.plans });
    ok(made.run);
    expect(made.out).toMatchObject({ graphId: A, receipt: { state: 'committed', changed: true } });
    const read = await json(['body', made.out.id], { cwd: checkouts.plans });
    ok(read.run);
    const edited = await json(['body', made.out.id, '--text', 'edited with a pre-issued key', '--expect-body-version', read.out.bodyVersion], { cwd: checkouts.plans });
    ok(edited.run);
    expect(commits(A)).toBe(beforeA + 2);
    expect(await bodyOf(A, made.out.id)).toBe('edited with a pre-issued key');
    const ls = await json(['ls'], { cwd: checkouts.plans });
    ok(ls.run);
    expect(ls.out.graphId).toBe(A);
    expect(ls.out.nodes.map((n: any) => n.id).sort()).toEqual([X, made.out.id].sort());
    // And B, by explicit flag: a create there commits in B only.
    const beforeB = commits(B);
    const inB = await json([...on('htpc', B), 'create', 'feature', 'Made in B']);
    ok(inB.run);
    expect(inB.out.graphId).toBe(B);
    expect([commits(A), commits(B)]).toEqual([beforeA + 2, beforeB + 1]);
    // The read-only key, issued just as early, reads both.
    for (const graphId of [A, B]) {
      const r = await json([...on('reader', graphId), 'ls']);
      ok(r.run);
      expect(r.out.graphId).toBe(graphId);
    }
    noLocalWriter();
  });

  it('a graph registered later still is reached by the same CLI profile and key, with no re-keying', async () => {
    const lookedUp = readFileSync(lookups, 'utf8');
    const reg = await service!.registry.register(ADMIN, { repository: 'acme/later' });
    await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
    C = reg.registration.graphId;
    // The device's profile is what it was: same key reference, nothing rewritten.
    const shown = await json(['remote', 'profile', 'show', 'htpc']);
    expect(shown.out.profile).toMatchObject({ profileId: 'htpc', credential: { account: 'fixture-rw' } });
    const listed = await json(['remote', 'graphs', 'htpc']);
    expect(listed.out.graphs.map((g: any) => g.graphId)).toContain(C);
    const before = commits(C);
    // A bare create names the generation this device last observed, so the graph is read first (as the CLI asks).
    const first = await json([...on('htpc', C), 'info']);
    ok(first.run);
    expect(first.out).toMatchObject({ graphId: C, revision: head(C) });
    const made = await json([...on('htpc', C), 'create', 'feature', 'Reached without re-keying']);
    ok(made.run);
    expect(made.out).toMatchObject({ graphId: C, receipt: { state: 'committed', changed: true } });
    const read = await json([...on('htpc', C), 'body', made.out.id]);
    ok(read.run);
    ok((await json([...on('htpc', C), 'body', made.out.id, '--text', 'later graph body', '--expect-body-version', read.out.bodyVersion])).run);
    expect(commits(C)).toBe(before + 2);
    expect(await bodyOf(C, made.out.id)).toBe('later graph body');
    expect((await json([...on('htpc', C), 'info'])).out).toMatchObject({ graphId: C, revision: head(C) });
    // The read-only key reads the later graph and its write never commits (exit 1 or 3, as remoteCliWorkflows.test.ts accepts).
    ok((await json([...on('reader', C), 'show', made.out.id])).run);
    const denied = await json([...on('reader', C), 'status', made.out.id, 'active']);
    expect([1, 3]).toContain(denied.run.code);
    expect(denied.out.error.code).toBe('ORK_SCOPE_DENIED');
    expect(commits(C)).toBe(before + 2);
    // Only the two key references this file configured were ever looked up.
    const looked = readFileSync(lookups, 'utf8').slice(lookedUp.length).trim().split('\n');
    expect(looked.every((l) => l === 'lookup service ork account fixture-rw' || l === 'lookup service ork account fixture-ro')).toBe(true);
    noLocalWriter();
  });

  it('two graphs holding the same node ID stay distinct through the CLI: a write to X in B leaves A\'s X untouched', async () => {
    const showA = await json([...on('htpc', A), 'show', X]);
    const showB = await json([...on('htpc', B), 'show', X]);
    ok(showA.run);
    ok(showB.run);
    expect(showA.out).toMatchObject({ id: X, graphId: A, title: 'Shared ID in A' });
    expect(showB.out).toMatchObject({ id: X, graphId: B, title: 'Shared ID in B' });
    const bodyA = await json([...on('htpc', A), 'body', X]);
    const bodyB = await json([...on('htpc', B), 'body', X]);
    expect(bodyA.out.body).toBe('the A body of the shared node');
    expect(bodyB.out.body).toBe('the B body of the shared node');
    const logA = await json([...on('htpc', A), 'log', X]);
    ok(logA.run);
    const [headA, countA, countB] = [head(A), commits(A), commits(B)];

    const wrote = await json([...on('htpc', B), 'body', X, '--text', 'rewritten in B only', '--expect-body-version', bodyB.out.bodyVersion]);
    ok(wrote.run);
    expect(wrote.out).toMatchObject({ graphId: B, receipt: { state: 'committed', changed: true } });
    bOperationId = wrote.out.receipt.operationId;
    const retitled = await json([...on('htpc', B), 'retitle', X, 'Retitled in B only']);
    ok(retitled.run);
    expect(retitled.out).toMatchObject({ graphId: B, title: 'Retitled in B only' });
    expect([head(A), commits(A), commits(B)]).toEqual([headA, countA, countB + 2]);
    // A's X: same title, body, body version and history.
    const againA = await json([...on('htpc', A), 'body', X]);
    expect([againA.out.body, againA.out.bodyVersion]).toEqual(['the A body of the shared node', bodyA.out.bodyVersion]);
    expect((await json([...on('htpc', A), 'show', X])).out.title).toBe('Shared ID in A');
    expect((await json([...on('htpc', A), 'log', X])).out.commits).toEqual(logA.out.commits);
    // B's X moved, and its history says so.
    expect((await json([...on('htpc', B), 'body', X])).out.body).toBe('rewritten in B only');
    expect((await json([...on('htpc', B), 'log', X])).out.commits.length).toBe(logA.out.commits.length + 2);
  });

  it('the desktop bridge, keyed before registration, opens the later-registered graphs and writes over the stream', async () => {
    expect(deskListedBefore).toEqual([]);
    const settings = new RemoteGraphBridge((r) => new Chassis(env).request(r));
    expect((await settings.graphs('desk')).graphs.map((g) => g.graphId).sort()).toEqual([A, B, C].sort());
    // B by the association made after registration; A by an explicit ref.
    const routed = await settings.route({ checkout: checkouts.other! });
    expect(routed).toMatchObject({ kind: 'remote', profileId: 'desk', graphId: B });
    win = await window('desk', [
      [A, 'plans'],
      [B, 'other'],
    ]);
    const [kA, kB] = win.keys as [string, string];
    await until(() => win.plane.entry(kA)?.availability === 'live' && win.plane.entry(kB)?.availability === 'live', 'both graphs live');
    expect(win.plane.entry(kA)!.revision).toBe(head(A));
    expect(win.plane.entry(kB)!.revision).toBe(head(B));
    // A shared write operation commits in A and arrives on the stream without a reload.
    const before = commits(A);
    const made = (await win.plane.call<NodeSnapshot>(kA, 'create', [{ type: 'feature', title: 'Made in the window' }])).fm.id;
    await until(() => nodeIn(win.plane, kA, made), 'the created node on the stream');
    await win.plane.call(kA, 'setStatus', [made, 'active']);
    await until(() => nodeIn(win.plane, kA, made)?.fm.status === 'active', 'the status on the stream');
    expect(commits(A)).toBe(before + 2);
    expect(nodeIn(win.plane, kB, made)).toBeUndefined();
    expect(JSON.stringify(win.chassis.printed)).not.toContain(rw.token);
    noLocalWriter();
  });

  it('the desktop keeps the same node ID apart: a write to X in B lands only in B, and the picture of A is unchanged', async () => {
    const [kA, kB] = win.keys as [string, string];
    const xA = nodeIn(win.plane, kA, X)!;
    const xB = nodeIn(win.plane, kB, X)!;
    expect([xA.fm.title, xB.fm.title]).toEqual(['Shared ID in A', 'Retitled in B only']);
    expect([xA.body, xB.body]).toEqual(['the A body of the shared node', 'rewritten in B only']);
    const [revA, headA, countA, countB] = [win.plane.entry(kA)!.revision, head(A), commits(A), commits(B)];
    await win.plane.call(kB, 'setTitle', [X, 'Retitled in the window, B']);
    await until(() => nodeIn(win.plane, kB, X)?.fm.title === 'Retitled in the window, B', 'the B title on the stream');
    // A body edit too, through the window's draft port.
    const port = planeDraftPort(win.plane);
    const entry = win.plane.entry(kB)!;
    const now = nodeIn(win.plane, kB, X)!;
    const based = (await port.recordBase(kB, X, { generation: entry.generation!, body: now.body, bodyVersion: now.bodyVersion })).view;
    await port.edit(kB, X, 'typed in the window, B', based.revision);
    expect(await port.submit(kB, X)).toMatchObject({ outcome: 'accepted' });
    await until(() => nodeIn(win.plane, kB, X)?.body === 'typed in the window, B', 'the B body on the stream');
    expect([head(A), commits(A), commits(B)]).toEqual([headA, countA, countB + 2]);
    expect(await bodyOf(B, X)).toBe('typed in the window, B');
    expect(await bodyOf(A, X)).toBe('the A body of the shared node');
    // The window's picture of A did not move.
    expect(win.plane.entry(kA)!.revision).toBe(revA);
    expect(nodeIn(win.plane, kA, X)).toMatchObject({ fm: { title: 'Shared ID in A' }, body: 'the A body of the shared node' });
  });

  it('a read-only key in the desktop reads, and its write is refused with no commit and the draft text held', async () => {
    const reader = await window('desk-reader', [[A, 'plans']]);
    const [kA] = reader.keys as [string];
    try {
      await until(() => reader.plane.entry(kA)?.availability === 'live', 'the reader live on A');
      expect(reader.plane.entry(kA)!.revision).toBe(head(A));
      expect(nodeIn(reader.plane, kA, X)?.body).toBe('the A body of the shared node');
      const read = await reader.bridge.read<{ body: string }>({ profileId: 'desk-reader', serviceId: service!.managed.serviceId, graphId: A }, 'body', { nodeId: X });
      expect(read.result.body).toBe('the A body of the shared node');
      const [headA, countA] = [head(A), commits(A)];
      await expect(reader.plane.call(kA, 'setTitle', [X, 'not by a reader'])).rejects.toMatchObject({ code: 'ORK_SCOPE_DENIED' });
      await expect(reader.plane.call(kA, 'create', [{ type: 'feature', title: 'not by a reader' }])).rejects.toMatchObject({ code: 'ORK_SCOPE_DENIED' });
      // A body typed in the reader's window is kept on this device, held for access, never discarded.
      const port = planeDraftPort(reader.plane);
      const entry = reader.plane.entry(kA)!;
      const node = nodeIn(reader.plane, kA, X)!;
      const based = (await port.recordBase(kA, X, { generation: entry.generation!, body: node.body, bodyVersion: node.bodyVersion })).view;
      expect(await port.edit(kA, X, 'typed by a reader', based.revision)).toMatchObject({ outcome: 'saved' });
      const submitted = await port.submit(kA, X);
      // The known read-only classification (remoteCliWorkflows.test.ts accepts exit 1 or 3 for it): a denial with no
      // receipt is reported unknown under its own operation ID rather than held for access. Either way the text stays.
      expect(['held', 'unknown']).toContain(submitted.outcome);
      if (submitted.outcome === 'held') expect(submitted).toMatchObject({ hold: { reason: 'access' } });
      else expect(submitted).toMatchObject({ outcome: 'unknown', view: { record: { inFlight: { text: 'typed by a reader', state: 'unknown' } } } });
      expect((submitted as { view: RemoteDraftView }).view.record!.pending!.text).toBe('typed by a reader');
      const listed = (await port.list(kA)).find((d) => d.record.nodeId === X)!;
      expect(listed.record.pending!.text).toBe('typed by a reader');
      expect([head(A), commits(A)]).toEqual([headA, countA]);
      expect(await bodyOf(A, X)).toBe('the A body of the shared node');
      noLocalWriter();
    } finally {
      reader.chassis.killAll();
      reader.plane.dispose();
    }
  });

  it('a well-formed but unregistered graph ID refuses on the CLI and the desktop bridge; nothing local starts', async () => {
    const ghost = newUlid();
    const heads = [head(A), head(B), head(C)];
    for (const args of [['info'], ['ls'], ['show', X], ['log', X], ['body', X], ['create', 'feature', 'into nowhere', '--parent', X], ['status', X, 'active']]) {
      const r = await json([...on('htpc', ghost), ...args]);
      expect(r.run.code, args.join(' ')).toBe(1);
      expect(r.out.error.code, args.join(' ')).toBe('ORK_GRAPH_NOT_FOUND');
      expect(r.run.stdout + r.run.stderr).not.toContain('Shared ID');
    }
    // A bare create needs a generation this device observed — it never could — so it refuses before sending anything.
    const creates = net.counts.get('create') ?? 0;
    const bare = await json([...on('htpc', ghost), 'create', 'feature', 'into nowhere']);
    expect(bare.run.code).toBe(1);
    expect(bare.out.error).toMatchObject({ code: 'ORK_PRECONDITION_REQUIRED', outcome: 'refused' });
    expect(net.counts.get('create') ?? 0).toBe(creates);
    // Associating a checkout with it refuses before anything is recorded.
    const assoc = await json(['remote', 'associate', '--profile', 'htpc', '--graph-id', ghost, '--checkout', checkouts.unregistered!]);
    expect(assoc.run.code).toBe(1);
    expect(assoc.out.error.code).toBe('ORK_GRAPH_NOT_FOUND');
    expect((await win.bridge.settings()).associations.map((a) => a.checkout)).not.toContain(checkouts.unregistered);
    expect((await win.bridge.route({ checkout: checkouts.unregistered! })).kind).not.toBe('remote');
    // The desktop bridge: a read and a write refuse; a window opened on it never goes live.
    const ref = { profileId: 'desk', serviceId: service!.managed.serviceId, graphId: ghost };
    await expect(win.bridge.read(ref, 'snapshot')).rejects.toMatchObject({ code: 'ORK_GRAPH_NOT_FOUND' });
    await expect(win.bridge.write(ref, 'create', { operationId: crypto.randomUUID(), expectGeneration: 'g', type: 'feature', title: 'into nowhere' })).rejects.toMatchObject({
      code: 'ORK_GRAPH_NOT_FOUND',
    });
    const kGhost = win.plane.open(ref, null, 'ghost');
    await until(() => win.plane.entry(kGhost)?.availability === 'closed', 'the unregistered graph refused');
    expect(win.plane.entry(kGhost)).toMatchObject({ snapshot: null, code: 'ORK_GRAPH_NOT_FOUND' });
    win.plane.close(kGhost);
    expect([head(A), head(B), head(C)]).toEqual(heads);
    noLocalWriter();
  });

  it('a suspended graph refuses content, history, receipts, writes and events on both clients, while the other graph keeps working', async () => {
    const [kA, kB] = win.keys as [string, string];
    const [headB, countB] = [head(B), commits(B)];
    const bodyVersionB = (await invoke(B, 'body', { nodeId: X })).result.bodyVersion as string;
    // Verified removal: the App no longer grants B's repository; the registry's own reconciliation suspends it.
    gh.revoke('7001', '1002');
    const reconciled = await service!.registry.reconcile();
    expect(reconciled).toContainEqual(expect.objectContaining({ graphId: B, changed: ['suspended'] }));

    // Events: the window's subscription to B closes as suspended; A stays live.
    await until(() => win.plane.entry(kB)?.availability === 'closed', 'B closed on the stream');
    expect(win.plane.entry(kB)!.code).toBe('ORK_GRAPH_SUSPENDED');
    expect(win.plane.entry(kA)!.availability).toBe('live');

    // CLI reads: content, history, export and the receipt of an earlier B write.
    const secret = ['typed in the window, B', 'Retitled in the window, B'];
    for (const args of [['info'], ['ls'], ['show', X], ['body', X], ['log', X], ['export'], ['search', 'window']]) {
      const r = await json([...on('htpc', B), ...args]);
      expect(r.run.code, args.join(' ')).toBe(1);
      expect(r.out.error.code, args.join(' ')).toBe('ORK_GRAPH_SUSPENDED');
      for (const s of secret) expect(r.run.stdout + r.run.stderr, args.join(' ')).not.toContain(s);
    }
    const receipt = await json(['remote', 'op', 'status', bOperationId]);
    expect(receipt.run.code).toBe(1);
    expect(receipt.out.error.code).toBe('ORK_GRAPH_SUSPENDED');
    // The read-only key is refused the same way.
    const readerRead = await json([...on('reader', B), 'show', X]);
    expect(readerRead.run.code).toBe(1);
    expect(readerRead.out.error.code).toBe('ORK_GRAPH_SUSPENDED');
    // CLI writes: refused with the suspension code, nothing committed. A write refused with no receipt exits 3
    // ("unknown") by the client's deliberate rule that a refusal at delivery is no proof of no commit
    // (packages/core/src/remote/remoteClient.ts refusalOf) — the same classification as the known read-only case.
    for (const args of [
      ['create', 'feature', 'into a suspended graph'],
      ['retitle', X, 'not while suspended'],
      ['body', X, '--text', 'not while suspended', '--expect-body-version', bodyVersionB],
    ]) {
      const r = await json([...on('htpc', B), ...args]);
      expect([1, 3], args.join(' ')).toContain(r.run.code);
      expect(r.out.error.code, args.join(' ')).toBe('ORK_GRAPH_SUSPENDED');
      for (const s of secret) expect(r.run.stdout + r.run.stderr, args.join(' ')).not.toContain(s);
    }
    // Discovery still lists it, with a safe reason only.
    const listed = await json(['remote', 'graphs', 'htpc']);
    expect(listed.out.graphs.find((g: any) => g.graphId === B)).toEqual({ graphId: B, displayName: 'acme/other', availability: 'unavailable', reason: 'suspended' });

    // The desktop bridge: reads, receipts and writes on B refuse.
    const refB = { profileId: 'desk', serviceId: service!.managed.serviceId, graphId: B };
    for (const name of ['snapshot', 'info'] as const) await expect(win.bridge.read(refB, name)).rejects.toMatchObject({ code: 'ORK_GRAPH_SUSPENDED' });
    await expect(win.bridge.read(refB, 'body', { nodeId: X })).rejects.toMatchObject({ code: 'ORK_GRAPH_SUSPENDED' });
    await expect(win.bridge.status(refB, bOperationId)).rejects.toMatchObject({ code: 'ORK_GRAPH_SUSPENDED' });
    await expect(win.plane.call(kB, 'setTitle', [X, 'not while suspended'])).rejects.toMatchObject({ code: 'ORK_GRAPH_SUSPENDED' });
    expect([head(B), commits(B)]).toEqual([headB, countB]);

    // A keeps working on both clients.
    const beforeA = commits(A);
    const cli = await json([...on('htpc', A), 'create', 'feature', 'A still works']);
    ok(cli.run);
    const made = (await win.plane.call<NodeSnapshot>(kA, 'create', [{ type: 'feature', title: 'A still works in the window' }])).fm.id;
    await until(() => nodeIn(win.plane, kA, made) && nodeIn(win.plane, kA, cli.out.id), 'both A writes on the stream');
    expect(commits(A)).toBe(beforeA + 2);
    expect(win.plane.entry(kB)!.availability).toBe('closed');
    noLocalWriter();
    win.chassis.killAll();
    win.plane.dispose();
  });

  it('the client home holds device state only, and no daemon socket ever appeared', () => {
    noLocalWriter();
    expect(readdirSync(home).filter((f) => f !== 'device')).toEqual([]);
    expect(readdirSync(join(box, 'nowhere'))).toEqual([]);
  });
});
