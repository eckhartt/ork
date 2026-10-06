import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { STREAM_ROUTE } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import type { GraphSnapshot, NodeSnapshot } from '@ork/core/types';
import { RemoteGraphBridge } from '../../../app/src/remote/bridge.js';
import { planeDraftPort, saveDurably, type RemoteDraftRecord, type RemoteDraftView } from '../../../app/src/remote/drafts.js';
import { remoteKey } from '../../../app/src/remote/keys.js';
import type { RemoteNative } from '../../../app/src/remote/native.js';
import { RemotePlane } from '../../../app/src/remote/plane.js';
import { availabilityLine, operationLine, publicationLine } from '../../../app/src/remote/statusText.js';
import { startApiService, type AdministratorIdentity, type ApiService, type IssuedKey } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * The desktop on migrated graphs, end to end (ticket `01M44WRMWZ`;
 * specification `01M44SZ5ZZ` §7, §8 and Testing Decisions "Draft
 * durability", "Device concurrency", "Direct routing", "Stream boundary").
 *
 * Real things: managed homes, the native supervised runner and Git, two
 * registered disposable graphs, named keys issued over the private socket,
 * the built `ork` CLI as the chassis runs it — one `remote-graph bridge`
 * process per request and one long-lived `remote-graph stream` process per
 * connection — over real HTTPS and WSS, and the window's own remote modules
 * (`app/src/remote`: plane, ops, stream rules, draft port) on top. The Rust
 * chassis is replaced by `Chassis` below, which spawns and relays exactly
 * as `remote_graph.rs` does; no webview, no Tauri, and no visual claim.
 *
 * The TLS front is the test's lever on the network: it proxies HTTP and the
 * WebSocket, and can partition (refuse everything, drop every socket), drop
 * one answer after the service handled it, or hold one request. Keys come
 * from a stand-in `secret-tool` that logs only its arguments. No daemon is
 * anywhere: `ORK_SOCKET` names nothing, and the test asserts the client home
 * never grows one.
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

let box = '';
let service: ApiService | null = null;
let front: ReturnType<typeof Bun.serve> | null = null;
const children = new Set<ChildProcess>();

/** What the front does to the network. */
const net = {
  partitioned: false,
  counts: new Map<string, number>(),
  hook: null as { op: string; dropAnswer?: boolean; before?: () => Promise<void> } | null,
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
  box = mkdtempSync(join(tmpdir(), 'ork-desktop-remote-'));
});

// ── the chassis, as remote_graph.rs runs it ───────────────────────────

class Chassis implements RemoteNative {
  private next = 0;
  private readonly streams = new Map<number, ChildProcess>();
  private listener: ((stream: number, line: string) => void) | null = null;
  /** Every line any process printed, so the test can show what reached the page. */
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
    // A child killed under the test can have its pipe closed mid-write; the
    // chassis reports that as a failed send, and so does this stand-in.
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
      // The chassis makes the end when the process died without one.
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

  /** The window dies: every stream process killed outright, nothing flushed. */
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

describe.skipIf(!READY)('the desktop on two migrated graphs, with no daemon', () => {
  let A = '';
  let B = '';
  let rw: IssuedKey;
  let xoji: IssuedKey;
  let hostState = '';
  let home = '';
  let lookups = '';
  let env: Record<string, string> = {};
  let checkoutA = '';
  let checkoutB = '';
  let origin = '';
  let svcUrl = '';
  let ork: (args: string[], opts?: { stdin?: string; env?: Record<string, string> }) => Promise<{ code: number; stdout: string; stderr: string }>;
  let invoke: (graphId: string, op: string, args: Record<string, unknown>) => Promise<{ result: any; revision?: string; generation?: string }>;
  let head: (graphId: string) => string;
  let commits: (graphId: string) => number;

  beforeAll(async () => {
    // The front first: its origin is the one the service must allow.
    const cert = join(box, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(box, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    type Data = { protocols: string[]; origin: string | null; upstream?: WebSocket; queue: Array<string | ArrayBuffer | Uint8Array> };
    front = Bun.serve<Data, never>({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(box, 'key.pem'), 'utf8') },
      async fetch(req, server) {
        const url = new URL(req.url);
        if (net.partitioned) return new Response('the network is down', { status: 502 });
        if (url.pathname === STREAM_ROUTE && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          const protocols = (req.headers.get('sec-websocket-protocol') ?? '').split(',').map((p) => p.trim()).filter(Boolean);
          const upgraded = server.upgrade(req, { data: { protocols, origin: req.headers.get('origin'), queue: [] }, headers: { 'Sec-WebSocket-Protocol': 'ork.stream.v1' } });
          return upgraded ? undefined : new Response('upgrade failed', { status: 400 });
        }
        const op = /\/operations\/([A-Za-z]+)$/.exec(url.pathname)?.[1] ?? (req.method === 'GET' ? url.pathname : 'other');
        net.counts.set(op, (net.counts.get(op) ?? 0) + 1);
        const hook = net.hook !== null && net.hook.op === op && req.method === 'POST' ? net.hook : null;
        if (hook !== null) net.hook = null;
        await hook?.before?.();
        const headers = new Headers(req.headers);
        headers.set('host', new URL(svcUrl).host);
        const body = req.method === 'GET' ? undefined : await req.arrayBuffer();
        const res = await fetch(`${svcUrl}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: 'manual' });
        const bytes = await res.arrayBuffer();
        if (hook?.dropAnswer) return new Response('upstream connection reset', { status: 502 });
        return new Response(bytes, { status: res.status, headers: res.headers });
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
    const gh = new FakeGitHub()
      .install('7001')
      .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' })
      .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'other' });
    const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, github: gh, reconcileIntervalMs: 0, http: { allowedOrigins: [origin] } });
    expect(started.service, JSON.stringify(started.diagnosis.reasons)).not.toBeNull();
    service = started.service!;
    svcUrl = service.http.url;
    for (const [repository, set] of [['acme/plans', (id: string) => (A = id)], ['acme/other', (id: string) => (B = id)]] as const) {
      const reg = await service.registry.register(ADMIN, { repository });
      await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
      set(reg.registration.graphId);
    }
    const admin = (command: string, args: Record<string, unknown>) => adminRequest(join(hostState, ADMIN_SOCKET_NAME), command as never, args);
    rw = (await admin('keys.issue', { name: 'desktop', tier: 'read-write' })) as IssuedKey;
    xoji = (await admin('keys.issue', { name: 'xoji-stand-in', tier: 'read-write' })) as IssuedKey;
    const svc = service;
    invoke = (graphId, op, args) => svc.graphs.invoke(svc.keys.authenticate(xoji.token), graphId, op as never, args) as never;
    head = (graphId) => execFileSync(GIT!, ['rev-parse', 'HEAD'], { cwd: svc.managed.graph(graphId).worktree, encoding: 'utf8' }).trim();
    commits = (graphId) => Number(execFileSync(GIT!, ['rev-list', '--count', 'HEAD'], { cwd: svc.managed.graph(graphId).worktree, encoding: 'utf8' }).trim());

    // The client: a home with only device state, a stand-in credential store, two checkouts.
    const bin = join(box, 'bin');
    mkdirSync(bin);
    writeFileSync(join(box, 'key-rw'), rw.token);
    lookups = join(box, 'lookups.log');
    writeFileSync(lookups, '');
    writeFileSync(
      join(bin, 'secret-tool'),
      `#!/bin/sh\necho "$*" >> '${lookups}'\n` + `[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-desktop" ] && cat '${join(box, 'key-rw')}' && exit 0\nexit 1\n`,
    );
    chmodSync(join(bin, 'secret-tool'), 0o755);
    home = join(box, 'client-home');
    checkoutA = join(box, 'checkouts', 'plans');
    checkoutB = join(box, 'checkouts', 'other');
    mkdirSync(checkoutA, { recursive: true });
    mkdirSync(checkoutB, { recursive: true });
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
        const child = execFile(process.execPath, [CLI, ...args], { cwd: box, env: { ...env, ...opts.env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
          resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
        );
        child.stdin!.end(opts.stdin ?? '');
      });
    const ok = (run: { code: number; stdout: string; stderr: string }) => expect(run.code, run.stdout + run.stderr).toBe(0);
    ok(await ork(['remote', 'profile', 'add', 'htpc', '--origin', origin, '--service-id', svc.managed.serviceId, '--credential', 'fixture-desktop']));
    ok(await ork(['remote', 'associate', '--profile', 'htpc', '--graph-id', A, '--checkout', checkoutA]));
    ok(await ork(['remote', 'associate', '--profile', 'htpc', '--graph-id', B, '--checkout', checkoutB]));
    ok(await ork(['remote', 'desktop', 'direct']));
    // Seed bodies the drafts are written against.
  }, 120_000);

  /** One window: a chassis, a plane, and the draft port — opened on both graphs. */
  async function window(): Promise<{ chassis: Chassis; plane: RemotePlane; kA: string; kB: string }> {
    const chassis = new Chassis(env);
    const bridge = new RemoteGraphBridge((r) => chassis.request(r));
    const plane = new RemotePlane(chassis, bridge);
    await plane.start();
    const ra = await bridge.route({ checkout: checkoutA });
    const rb = await bridge.route({ checkout: checkoutB });
    if (ra.kind !== 'remote' || rb.kind !== 'remote') throw new Error('not routed');
    const kA = plane.open({ profileId: ra.profileId, serviceId: ra.serviceId, graphId: ra.graphId }, ra.checkout, 'plans');
    const kB = plane.open({ profileId: rb.profileId, serviceId: rb.serviceId, graphId: rb.graphId }, rb.checkout, 'other');
    await until(() => plane.entry(kA)?.availability === 'live' && plane.entry(kB)?.availability === 'live', 'both graphs live');
    return { chassis, plane, kA, kB };
  }

  const nodeIn = (plane: RemotePlane, key: string, id: string): NodeSnapshot | undefined =>
    (plane.entry(key)?.snapshot as GraphSnapshot | null)?.nodes.find((n) => n.fm.id === id);

  let win: Awaited<ReturnType<typeof window>>;
  const ids: Record<string, string> = {};

  it('opens both graphs through explicit profiles and associations; no daemon, no local writer, no key in anything the page sees', async () => {
    const mode = await new Chassis(env).request({ op: 'mode' });
    expect(mode).toEqual({ mode: 'direct' });
    win = await window();
    expect(win.kA).toBe(remoteKey({ serviceId: service!.managed.serviceId, graphId: A }));
    expect(win.plane.entry(win.kA)!.revision).toBe(head(A));
    expect(win.plane.entry(win.kB)!.revision).toBe(head(B));
    // Configuration is read for exactly the revision on screen, just after it arrives.
    await until(() => win.plane.entry(win.kA)!.info, 'the configuration');
    expect(win.plane.entry(win.kA)!.info?.repoRoot).toBe(checkoutA);
    expect(existsSync(join(home, 'daemon.sock'))).toBe(false);
    expect(existsSync(join(box, 'no-daemon.sock'))).toBe(false);
    expect(readdirSync(checkoutA)).toEqual([]); // no local graph store, no .git, nothing
    expect(readFileSync(lookups, 'utf8').trim().split('\n').every((l) => l === 'lookup service ork account fixture-desktop')).toBe(true);
    const printed = win.chassis.printed.join('\n');
    expect(printed).not.toContain(rw.token);
    expect(printed).not.toContain('ork.ticket.');
  });

  it('runs the existing graph workflows over shared operations, each arriving on the stream without a reload', async () => {
    const { plane, kA } = win;
    const before = commits(A);
    const made = (await plane.call<NodeSnapshot>(kA, 'create', [{ type: 'group', title: 'Map' }])).fm.id;
    ids.map = made;
    await until(() => nodeIn(plane, kA, made), 'the created node on the stream');
    const child = (await plane.call<NodeSnapshot>(kA, 'create', [{ type: 'feature', title: 'Child', parent: made }])).fm.id;
    const other = (await plane.call<NodeSnapshot>(kA, 'create', [{ type: 'feature', title: 'Other' }])).fm.id;
    ids.child = child;
    ids.other = other;
    await until(() => nodeIn(plane, kA, other), 'both children');
    const steps: Array<[string, unknown[], (n: NodeSnapshot) => boolean]> = [
      ['setTitle', [child, 'Child, renamed'], (n) => n.fm.title === 'Child, renamed'],
      ['setStatus', [child, 'active'], (n) => n.fm.status === 'active'],
      ['addEdge', [child, { type: 'blocks', to: other }], (n) => (n.fm.edges ?? []).some((e) => e.type === 'blocks' && e.to === other)],
      ['removeEdge', [child, { type: 'blocks', to: other }], (n) => !(n.fm.edges ?? []).some((e) => e.type === 'blocks')],
      ['setMeta', [child, { hitl: 'yes' }], (n) => (n.fm.meta as Record<string, unknown> | undefined)?.hitl === 'yes'],
      ['setBindings', [child, { branch: 'feat/x' }], (n) => (n.fm.bindings as Record<string, unknown> | undefined)?.branch === 'feat/x'],
      ['setParent', [child, null], (n) => (n.fm.parent ?? null) === null],
      ['setParent', [child, made], (n) => n.fm.parent === made],
      ['archive', [other], (n) => n.fm.archived === true],
      ['restore', [other], (n) => n.fm.archived !== true],
    ];
    for (const [op, args, seen] of steps) {
      await plane.call(kA, op as never, args);
      const id = args[0] as string;
      await until(() => {
        const n = nodeIn(plane, kA, id);
        return n !== undefined && seen(n);
      }, `${op} on the stream`);
    }
    const claim = await plane.call<{ token: string; owner: string }>(kA, 'claim', [child, 'desktop-tester']);
    expect(claim.owner).toBe('desktop-tester');
    const info = await plane.call<{ owner: string | null }>(kA, 'claimInfo', [child]);
    expect(info.owner).toBe('desktop-tester');
    await plane.call(kA, 'release', [child, claim.token]);
    expect(commits(A)).toBe(before + 3 + steps.length + 2);
    const log = await plane.call<Array<{ hash: string }>>(kA, 'activityLog', [10]);
    expect(log[0]!.hash).toBe(head(A));
    expect(await plane.call<string>(kA, 'nodeHistory', [child])).toMatch(/\S/);
    // Every write was a fresh operation ID, all committed, tracked for the strip.
    const ops = plane.operations().filter((o) => o.key === kA);
    expect(ops.every((o) => o.state === 'committed')).toBe(true);
    expect(new Set(ops.map((o) => o.operationId)).size).toBe(ops.length);
    expect(plane.entry(kA)!.revision).toBe(head(A));
  });

  it('shows what Xoji or the CLI commits, in order, without a reload — configuration included', async () => {
    const { plane, kA, kB } = win;
    const gen = plane.entry(kA)!.generation!;
    const bRevision = plane.entry(kB)!.revision;
    const node = nodeIn(plane, kA, ids.other!)!;
    await invoke(A, 'setTitle', { operationId: `xoji-${Date.now()}-0001`, expectGeneration: gen, nodeId: ids.other, title: 'Retitled by Xoji', expectVersion: (node as unknown as { versions: { title: string } }).versions.title });
    await until(() => nodeIn(plane, kA, ids.other!)?.fm.title === 'Retitled by Xoji', "Xoji's edit on the stream");
    // A taxonomy commit changes no node; the window still reads the new configuration for that revision.
    const cfg = (await invoke(A, 'info', {})).result as { configVersion: string };
    await invoke(A, 'addTypes', { operationId: `xoji-${Date.now()}-0002`, expectGeneration: gen, names: ['experiment'], expectConfigVersion: cfg.configVersion });
    await until(() => plane.entry(kA)!.info?.config.types.experiment !== undefined, 'the new type in the window');
    expect(plane.entry(kA)!.revision).toBe(head(A));
    // The other graph was not touched by any of it.
    expect(plane.entry(kB)!.revision).toBe(bRevision);
    expect(plane.entry(kB)!.snapshot!.nodes.some((n) => n.fm.id === ids.other)).toBe(false);
  });

  it('keeps graph identity: a write in one graph never lands in the other, and a write names its own graph', async () => {
    const { plane, kB } = win;
    const aHead = head(A);
    const made = (await plane.call<NodeSnapshot>(kB, 'create', [{ type: 'feature', title: 'Only in B' }])).fm.id;
    await until(() => nodeIn(plane, kB, made), 'the B node');
    expect(head(A)).toBe(aHead);
    expect(nodeIn(plane, win.kA, made)).toBeUndefined();
    // A node ID from A addressed in B is not in the picture on screen: refused, nothing sent.
    await expect(plane.call(kB, 'setTitle', [ids.child, 'x'])).rejects.toMatchObject({ code: 'ORK_NOT_FOUND', outcome: 'refused' });
  });

  it('a lost answer is unknown under its ID; Check settles it by receipt, with exactly one commit', async () => {
    const { plane, kA } = win;
    const before = commits(A);
    net.hook = { op: 'setTitle', dropAnswer: true };
    await expect(plane.call(kA, 'setTitle', [ids.child, 'Lost answer'])).rejects.toMatchObject({ outcome: 'unknown' });
    const op = plane.operations().find((o) => o.state === 'unknown')!;
    expect(operationLine(op)).toMatch(/outcome unknown/);
    await plane.checkOperation(op.operationId);
    expect(plane.operations().find((o) => o.operationId === op.operationId)!.state).toBe('committed');
    expect(commits(A)).toBe(before + 1);
  });

  // ── drafts ──────────────────────────────────────────────────────────

  const recordOf = (view: RemoteDraftView): RemoteDraftRecord => view.record!;

  async function based(plane: RemotePlane, key: string, nodeId: string) {
    const port = planeDraftPort(plane);
    const node = await until(() => nodeIn(plane, key, nodeId), 'the node');
    const entry = plane.entry(key)!;
    const view = (await port.recordBase(key, nodeId, { generation: entry.generation!, body: node.body, bodyVersion: node.bodyVersion })).view;
    return { port, view };
  }

  it('disconnect, durably save, kill, edit remotely meanwhile, restart and reconnect: text kept, conflict held, nothing overwritten', async () => {
    const { port, view } = await based(win.plane, win.kA, ids.child!);
    // The network goes; the stream shows a stale cache, said so.
    net.partitioned = true;
    for (const s of net.sockets) s.close(1001, 'network down');
    await until(() => win.plane.entry(win.kA)!.availability === 'stale', 'stale');
    expect(availabilityLine(win.plane.entry(win.kA)!, undefined)).toMatchObject({ tone: 'danger', text: expect.stringMatching(/^stale cache/) });
    const saved = await port.edit(win.kA, ids.child!, 'typed while offline', view.revision);
    expect(saved).toMatchObject({ outcome: 'saved', view: { status: 'local' } });
    expect(await port.submit(win.kA, ids.child!)).toMatchObject({ outcome: 'local', reason: 'offline' });
    // The window is killed outright.
    win.chassis.killAll();
    win.plane.dispose();
    // Meanwhile Xoji edits the same body on the service.
    const gen = (await invoke(A, 'info', {})).generation!;
    const current = (await invoke(A, 'body', { nodeId: ids.child })).result as { bodyVersion: string };
    await invoke(A, 'setBody', { operationId: `xoji-${Date.now()}-0003`, expectGeneration: gen, nodeId: ids.child, body: 'theirs, from Xoji', expectBodyVersion: current.bodyVersion });
    const xojiHead = head(A);
    // Restart: a new window on the same device; the network is back.
    net.partitioned = false;
    win = await window();
    const port2 = planeDraftPort(win.plane);
    const listed = await port2.list(win.kA);
    const mine = listed.find((d) => d.record.nodeId === ids.child)!;
    expect(mine.record.pending!.text).toBe('typed while offline');
    const reconciled = await port2.reconcile(win.kA, ids.child!);
    expect(reconciled).toMatchObject({ outcome: 'conflict' });
    const after = recordOf((reconciled as { view: RemoteDraftView }).view);
    expect(after.hold).toMatchObject({ reason: 'base-changed', current: { body: 'theirs, from Xoji' } });
    expect(after.pending!.text).toBe('typed while offline');
    expect(head(A)).toBe(xojiHead); // nothing was sent over it
    // Explicit: use theirs, keep mine as a recovery copy — which survives another restart.
    const rebased = await port2.rebase(win.kA, ids.child!, 'theirs, from Xoji');
    expect(recordOf(rebased).recoveries.map((r) => r.text)).toContain('typed while offline');
    win.chassis.killAll();
    win.plane.dispose();
    win = await window();
    const again = (await planeDraftPort(win.plane).list(win.kA)).find((d) => d.record.nodeId === ids.child)!;
    expect(again.record.recoveries.map((r) => r.text)).toContain('typed while offline');
    expect(again.record.hold).toBeNull();
    // The hold and the explicit reconciliation each kept a copy; only Discard removes them, one by one.
    let last: RemoteDraftView | null = null;
    for (const copy of again.record.recoveries) last = await planeDraftPort(win.plane).discardRecovery(win.kA, ids.child!, copy.id);
    expect(recordOf(last!).recoveries).toEqual([]);
  });

  it('an uncertain save keeps its receipt ID across a restart and settles with no second commit', async () => {
    const { port, view } = await based(win.plane, win.kA, ids.other!);
    await port.edit(win.kA, ids.other!, 'maybe saved', view.revision);
    const before = commits(A);
    net.hook = { op: 'setBody', dropAnswer: true };
    const lost = await port.submit(win.kA, ids.other!);
    expect(lost).toMatchObject({ outcome: 'unknown' });
    const operationId = (lost as { operationId: string }).operationId;
    expect(commits(A)).toBe(before + 1); // it did land
    win.chassis.killAll();
    win.plane.dispose();
    win = await window();
    const port2 = planeDraftPort(win.plane);
    const held = (await port2.list(win.kA)).find((d) => d.record.nodeId === ids.other)!;
    expect(held.record.inFlight).toMatchObject({ operationId, state: 'unknown' });
    const sentBefore = net.counts.get('setBody') ?? 0;
    expect(await port2.reconcile(win.kA, ids.other!)).toMatchObject({ outcome: 'local', reason: 'nothing-to-send' });
    expect(net.counts.get('setBody') ?? 0).toBe(sentBefore); // settled by receipt, never resent
    expect(commits(A)).toBe(before + 1);
    expect(recordOf(await port2.view(win.kA, ids.other!)).acceptedLocalRevision).toBeGreaterThan(0);
  });

  it('a late acknowledgement settles only the text it carried; newer typing stays pending and is sent next', async () => {
    const { port, view } = await based(win.plane, win.kA, ids.map!);
    const first = await port.edit(win.kA, ids.map!, 'first', view.revision);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    net.hook = {
      op: 'setBody',
      before: async () => {
        arrived();
        await gate;
      },
    };
    const submitted = port.submit(win.kA, ids.map!);
    await reached; // the request is at the service's door; its intent is on disk
    const now = await port.view(win.kA, ids.map!);
    expect(recordOf(now).inFlight!.text).toBe('first');
    const newer = await port.edit(win.kA, ids.map!, 'first, then more', now.revision);
    expect(newer).toMatchObject({ outcome: 'saved' });
    release();
    const acked = await submitted;
    expect(acked).toMatchObject({ outcome: 'accepted', newerPending: true });
    const settled = recordOf((acked as { view: RemoteDraftView }).view);
    expect(settled.pending!.text).toBe('first, then more');
    expect(((await invoke(A, 'body', { nodeId: ids.map })).result as { body: string }).body).toBe('first');
    expect(await port.submit(win.kA, ids.map!)).toMatchObject({ outcome: 'accepted', newerPending: false });
    expect(((await invoke(A, 'body', { nodeId: ids.map })).result as { body: string }).body).toBe('first, then more');
    void first;
  });

  it('a send hung at the network never holds newer typing off the disk, and a crash keeps it (review M1)', async () => {
    const { port, view } = await based(win.plane, win.kA, ids.child!);
    const first = await port.edit(win.kA, ids.child!, 'hung first', view.revision);
    expect(first.outcome).toBe('saved');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    net.hook = {
      op: 'setBody',
      before: async () => {
        arrived();
        await gate;
      },
    };
    const submitted = port.submit(win.kA, ids.child!); // in its own bridge process, as the window's network queue runs it
    await reached;
    // The window saves newer typing against the revision it last saw — before the send's intent landed.
    const started = Date.now();
    const newer = await saveDurably(port, win.kA, ids.child!, 'hung first, then newer typing', first.view.record, first.view.revision);
    const took = Date.now() - started;
    expect(newer.outcome).toBe('saved');
    expect(took).toBeLessThan(20_000); // bridge process round trips only; the send is still held
    const durable = recordOf(await port.view(win.kA, ids.child!));
    expect(durable.pending!.text).toBe('hung first, then newer typing');
    expect(durable.inFlight).toMatchObject({ text: 'hung first' });
    expect(durable.recoveries).toEqual([]); // its own send is not a foreign writer
    // Crash while the send is still held: the window dies; the record holds the newer text.
    win.chassis.killAll();
    win.plane.dispose();
    release();
    const acked = await submitted; // the late answer acknowledges only what it carried
    expect(acked).toMatchObject({ outcome: 'accepted', newerPending: true });
    win = await window();
    const port2 = planeDraftPort(win.plane);
    const back = (await port2.list(win.kA)).find((d) => d.record.nodeId === ids.child)!;
    expect(back.record.pending!.text).toBe('hung first, then newer typing');
    expect(await port2.reconcile(win.kA, ids.child!)).toMatchObject({ outcome: 'accepted', newerPending: false });
    expect(((await invoke(A, 'body', { nodeId: ids.child })).result as { body: string }).body).toBe('hung first, then newer typing');
  });

  it('reads publication status as a read: three facts, no receipt, no journal entry, no commit (owner ruling D3)', async () => {
    const journal = () =>
      service!.managed.metadata.read((db) => Number((db.query('select count(*) as n from operation_journal').get() as { n: number | bigint }).n));
    const before = [journal(), head(A), commits(A)];
    await win.plane.refreshPublication(win.kA);
    const facts = win.plane.publication(win.kA)!;
    expect(facts).toMatchObject({ source: 'status', error: null, acceptedRevision: head(A) });
    expect(facts.publication).toHaveProperty('state');
    expect(facts.recovery).toHaveProperty('state');
    expect([journal(), head(A), commits(A)]).toEqual(before);
    expect(publicationLine(facts).text).toMatch(/^accepted .* · published .* · recoverable /);
  });

  it('configures connections through the settings bridge: profile, verified association, routing and mode (owner ruling D2)', async () => {
    const chassis = new Chassis(env);
    const bridge = new RemoteGraphBridge((r) => chassis.request(r));
    const saved = await bridge.saveProfile({ profileId: 'settings', serviceId: service!.managed.serviceId, origin, account: 'fixture-desktop', replace: false });
    expect(saved.profile).toMatchObject({ profileId: 'settings', credentialAccount: 'fixture-desktop' });
    expect(saved.profile.storeHint).toMatch(/fixture-desktop/);
    await expect(bridge.saveProfile({ profileId: 'settings', serviceId: service!.managed.serviceId, origin, account: 'fixture-desktop', replace: false })).rejects.toMatchObject({ code: 'ORK_CONFLICT' });
    const checkout = join(box, 'checkouts', 'settings-b');
    mkdirSync(checkout, { recursive: true });
    const listed = await bridge.graphs('settings');
    expect(listed.graphs.map((g) => g.graphId).sort()).toEqual([A, B].sort());
    const made = await bridge.associate({ profileId: 'settings', graphId: B, checkout, replace: false });
    expect(made.association).toMatchObject({ profileId: 'settings', graphId: B, checkout });
    expect(await bridge.route({ checkout })).toMatchObject({ kind: 'remote', profileId: 'settings', graphId: B });
    const settings = await bridge.settings();
    expect(settings.profiles.map((p) => p.profileId).sort()).toEqual(['htpc', 'settings']);
    expect(settings.associations.map((a) => a.checkout)).toContain(checkout);
    expect(JSON.stringify(settings)).not.toContain(rw.token);
    expect(JSON.stringify(chassis.printed)).not.toContain(rw.token);
    expect(await bridge.setMode('legacy')).toEqual({ mode: 'legacy', appliesAt: 'next-launch' });
    expect(await bridge.mode()).toBe('legacy');
    expect(await bridge.setMode('direct')).toMatchObject({ mode: 'direct' });
    // The CLI sees exactly what the settings wrote.
    const shown = await ork(['remote', 'profile', 'show', 'settings', '--json']);
    expect(JSON.parse(shown.stdout).profile).toMatchObject({ profileId: 'settings', credential: { account: 'fixture-desktop' } });
    expect(readdirSync(checkout)).toEqual([]);
  });

  it('reports publication as three facts, separately from acceptance', async () => {
    await win.plane.requestPublication(win.kA);
    const facts = win.plane.publication(win.kA)!;
    expect(facts.error).toBeNull();
    expect(facts.acceptedRevision).toBe(head(A));
    expect(publicationLine(facts).text).toMatch(/^accepted .* · published .* · recoverable /);
  });

  it('keeps device state on this device: atomic open/selection/preferences and views, and no Git write for any of it', async () => {
    const heads = [head(A), head(B)];
    const serviceId = service!.managed.serviceId;
    const device = async (request: unknown) => {
      const run = await ork(['device-state', 'bridge'], { stdin: JSON.stringify(request) });
      return JSON.parse(run.stdout.trim().split('\n').pop()!);
    };
    const a = { serviceId, graphId: A };
    const b = { serviceId, graphId: B };
    expect(await device({ op: 'readState' })).toMatchObject({ ok: true });
    expect(await device({ op: 'patchState', patch: { open: [a, b], selected: b, preferences: { panelWidth: 480 } } })).toMatchObject({ ok: true });
    expect(await device({ op: 'readView', ref: a })).toMatchObject({ ok: true });
    expect(await device({ op: 'writeView', ref: a, patch: { presentation: { viewMode: 'tree' } } })).toMatchObject({ ok: true });
    // A selection outside the open set refuses, atomically.
    expect(await device({ op: 'patchState', patch: { open: [a] } })).toMatchObject({ ok: false, error: { code: 'ORK_DEVICE_STATE_BAD_PATCH' } });
    const state = await device({ op: 'readState' });
    expect(state.result).toMatchObject({ open: [a, b], selected: b, preferences: { panelWidth: 480 } });
    expect((await device({ op: 'readView', ref: a })).result.view.presentation.viewMode).toBe('tree');
    expect([head(A), head(B)]).toEqual(heads);
  });

  it('access loss closes the graphs and holds drafts with their text; nothing local starts', async () => {
    const { port, view } = await based(win.plane, win.kB, (win.plane.entry(win.kB)!.snapshot as GraphSnapshot).nodes[0]!.fm.id);
    const nodeId = view.record!.nodeId;
    await port.edit(win.kB, nodeId, 'written before revocation', view.revision);
    await adminRequest(join(hostState, ADMIN_SOCKET_NAME), 'keys.revoke' as never, { key: 'desktop' });
    await until(() => win.plane.entry(win.kA)!.availability === 'closed' || win.plane.entry(win.kA)!.availability === 'stale', 'graphs no longer live');
    const submitted = await port.submit(win.kB, nodeId);
    expect(submitted).toMatchObject({ outcome: 'held', hold: { reason: 'access' } });
    expect(recordOf((submitted as { view: RemoteDraftView }).view).pending!.text).toBe('written before revocation');
    // Reconnecting with a revoked key stops rather than retrying, and never reaches a daemon.
    win.plane.reconnect();
    await until(() => win.plane.connections().some((c) => c.status.state === 'offline' && !c.status.retrying), 'a stopped connection');
    expect(win.plane.connections()[0]!.status).toMatchObject({ code: 'ORK_UNAUTHENTICATED' });
    expect(existsSync(join(home, 'daemon.sock'))).toBe(false);
    expect(existsSync(join(box, 'no-daemon.sock'))).toBe(false);
    expect(readdirSync(checkoutB)).toEqual([]);
    win.chassis.killAll();
    win.plane.dispose();
  });

  it('a missing key refuses reads and the stream, keeps local drafts durable, and starts no writer', async () => {
    const otherHome = join(box, 'client-home-2');
    const env2 = { ...env, ORK_HOME: otherHome };
    const run = (args: string[]) =>
      new Promise<number>((resolve) => {
        const child = execFile(process.execPath, [CLI, ...args], { cwd: box, env: env2 }, (err) => resolve(err ? 1 : 0));
        child.stdin!.end('');
      });
    expect(await run(['remote', 'profile', 'add', 'nokey', '--origin', origin, '--service-id', service!.managed.serviceId, '--credential', 'nothing-stored'])).toBe(0);
    const chassis = new Chassis(env2);
    const bridge = new RemoteGraphBridge((r) => chassis.request(r));
    await expect(bridge.read({ profileId: 'nokey', serviceId: service!.managed.serviceId, graphId: A }, 'snapshot')).rejects.toMatchObject({ code: 'ORK_CREDENTIAL_UNAVAILABLE', outcome: 'refused' });
    const plane = new RemotePlane(chassis, bridge);
    await plane.start();
    plane.open({ profileId: 'nokey', serviceId: service!.managed.serviceId, graphId: A }, null, 'plans');
    await until(() => plane.connections().some((c) => c.status.state === 'offline'), 'offline');
    expect(plane.connections()[0]!.status).toMatchObject({ retrying: false, code: 'ORK_CREDENTIAL_UNAVAILABLE' });
    const key = remoteKey({ serviceId: service!.managed.serviceId, graphId: A });
    const port = planeDraftPort(plane);
    const base = await port.recordBase(key, ids.child!, { generation: 'gen-seen-before', body: 'cached', bodyVersion: undefined as never });
    expect(await port.edit(key, ids.child!, 'durable without a key', base.view.revision)).toMatchObject({ outcome: 'saved' });
    expect(await port.submit(key, ids.child!)).toMatchObject({ outcome: 'held', hold: { reason: 'access' } });
    expect(existsSync(join(otherHome, 'daemon.sock'))).toBe(false);
    plane.dispose();
  });
});
