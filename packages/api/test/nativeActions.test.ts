import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import { flockSymbol } from '@ork/core/supervised';
import type { GraphSnapshot } from '@ork/core/types';
import { refOfKey, remoteKey } from '../../../app/src/remote/keys.js';
import { createNavigationRuntime } from '../../../app/src/nav/driver.js';
import type { LocalNavigation, LocalNavigationAnswer } from '../../../app/src/nav/localNav.js';
import type { NavPorts } from '../../../app/src/nav/navigate.js';
import type { ReposState } from '../../../app/src/repos/repos.js';
import { activeTab, createTabStore, initialTabs, type TabStore } from '../../../app/src/tabs/tabs.js';
import { startApiService, type AdministratorIdentity, type ApiService, type IssuedKey } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Native actions and local zoom on migrated graphs, with no daemon (ticket
 * `01M44WRW8H`; specification `01M44SZ5ZZ` §4, §8, §12 and Testing
 * Decisions "Direct routing": "terminal/path actions without checkout refuse
 * and local zoom stays local").
 *
 * Real things: a managed home and the native supervised runner, two
 * registered disposable graphs, a named key issued over the private socket,
 * the built `ork` CLI (`ORK_CLI_UNDER_TEST` for the bundled one) over real
 * HTTPS, and the window's own navigation code (`app/src/nav`: the runtime,
 * `navigateTo`, real tab stores) as the page. No daemon is anywhere:
 * `ORK_SOCKET` names nothing and the client home never grows one.
 *
 * The chassis's half is the real Rust `local_nav.rs` and `native_actions.rs`
 * when `ORK_NAV_WINDOW_UNDER_TEST` and `ORK_NATIVE_CHECK_UNDER_TEST` name the
 * harness's `nav-window` and `native-check` binaries (they cannot be built in
 * this suite); without them the window is `StandInWindow`, which does with
 * the files exactly what `local_nav.rs` does, and the native-check cases are
 * skipped. No webview, no Tauri, and no visual claim.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const CLI = process.env.ORK_CLI_UNDER_TEST ?? join(import.meta.dirname, '..', '..', 'cli', 'dist', 'main.js');
const NAV_WINDOW = process.env.ORK_NAV_WINDOW_UNDER_TEST ?? '';
const NATIVE_CHECK = process.env.ORK_NATIVE_CHECK_UNDER_TEST ?? '';
const OPENSSL = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const READY = process.platform === 'linux' && HOST !== null && GIT !== null && OPENSSL && existsSync(CLI);
const REAL_CHECK = NATIVE_CHECK !== '' && existsSync(NATIVE_CHECK);
const ME = process.getuid?.() ?? 0;
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };

let box = '';
let service: ApiService | null = null;
let front: ReturnType<typeof Bun.serve> | null = null;
const children = new Set<ChildProcess>();
/** Operations the front saw, by name: how the test knows what left the device. */
const net = { counts: new Map<string, number>() };
const total = () => [...net.counts.values()].reduce((a, b) => a + b, 0);

afterAll(async () => {
  // Only the processes this file started, by their own handles.
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  front?.stop(true);
  await service?.stop().catch(() => {});
  if (box) rmSync(box, { recursive: true, force: true });
});

beforeAll(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-native-actions-'));
});

// ── the chassis's half of local zoom ──────────────────────────────────

interface NavWindow {
  /** Every navigation the chassis handed the page, as it arrived. */
  readonly delivered: Array<Record<string, unknown>>;
  onNavigate(handler: (request: LocalNavigation) => void): void;
  answer(answer: LocalNavigationAnswer): void;
  close(): Promise<void>;
}

/** The real `local_nav.rs`, behind the harness's `nav-window` binary. */
async function realWindow(home: string): Promise<NavWindow> {
  const child = spawn(NAV_WINDOW, [home], { stdio: ['pipe', 'pipe', 'inherit'] });
  children.add(child);
  const delivered: Array<Record<string, unknown>> = [];
  let handler: (request: LocalNavigation) => void = () => {};
  let ready: () => void = () => {};
  const started = new Promise<void>((r) => (ready = r));
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (value.kind === 'ready') ready();
    if (value.kind !== 'navigate') return;
    const { kind: _kind, ...request } = value;
    delivered.push(request);
    handler(request as unknown as LocalNavigation);
  });
  await started;
  return {
    delivered,
    onNavigate: (h) => (handler = h),
    answer: (a) => child.stdin!.write(`${JSON.stringify(a)}\n`),
    close: async () => {
      child.stdin!.end();
      if (child.exitCode === null) await new Promise((r) => child.once('exit', r));
      children.delete(child);
    },
  };
}

/** The same files, the same rules, in TypeScript — when the binary is not given. */
function standInWindow(home: string): NavWindow {
  const dir = join(home, 'ui-nav-v1');
  for (const sub of ['', 'requests', 'taken', 'answers']) {
    mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
    for (const name of sub === '' ? [] : readdirSync(join(dir, sub))) rmSync(join(dir, sub, name));
  }
  const fd = openSync(join(home, 'ui-nav-v1.lock'), 'a', 0o600);
  if (flockSymbol()(fd, 2 | 4) !== 0) throw new Error('the stand-in window could not take the lock');
  const delivered: Array<Record<string, unknown>> = [];
  let handler: (request: LocalNavigation) => void = () => {};
  const pending = new Set<string>();
  const KEYS = ['form', 'graphId', 'issuedAt', 'navigation', 'nodeId', 'serviceId', 'v'].join();
  let on = true;
  const tick = () => {
    if (!on) return;
    for (const name of readdirSync(join(dir, 'requests')).sort()) {
      if (name.startsWith('.') || !name.endsWith('.json')) continue;
      const taken = join(dir, 'taken', name);
      try {
        renameSync(join(dir, 'requests', name), taken);
      } catch {
        continue;
      }
      const r = JSON.parse(readFileSync(taken, 'utf8')) as Record<string, unknown>;
      rmSync(taken);
      if (Object.keys(r).sort().join() !== KEYS) continue;
      const request = { navigation: r.navigation, serviceId: r.serviceId, graphId: r.graphId, nodeId: r.nodeId, form: r.form };
      pending.add(String(r.navigation));
      delivered.push(request);
      handler(request as unknown as LocalNavigation);
    }
    setTimeout(tick, 20);
  };
  tick();
  return {
    delivered,
    onNavigate: (h) => (handler = h),
    answer: (a) => {
      if (!pending.delete(a.navigation)) return;
      writeFileSync(join(dir, 'answers', `.${a.navigation}.tmp`), JSON.stringify({ v: 1, ...a }), { mode: 0o600 });
      renameSync(join(dir, 'answers', `.${a.navigation}.tmp`), join(dir, 'answers', `${a.navigation}.json`));
    },
    close: async () => {
      on = false;
      closeSync(fd);
    },
  };
}

describe.skipIf(!READY)('native actions and local zoom on migrated graphs, with no daemon', () => {
  let A = '';
  let B = '';
  let rw: IssuedKey;
  let hostState = '';
  let home = '';
  let env: Record<string, string> = {};
  let checkoutA = '';
  let svcUrl = '';
  let ork: (args: string[], opts?: { env?: Record<string, string>; cwd?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;
  let bridge: (request: Record<string, unknown>) => Promise<any>;
  let nativeCheck: (graph: { serviceId: string; graphId: string } | null, checkout: string | null) => Record<string, unknown>;
  const ids: Record<string, string> = {};

  const json = async (args: string[], opts?: { env?: Record<string, string>; cwd?: string }) => {
    const run = await ork([...args, '--json'], opts);
    let out: any = null;
    try {
      out = JSON.parse(run.stdout);
    } catch {
      out = null;
    }
    return { run, out };
  };
  const ok = (run: { code: number; stdout: string; stderr: string }) => expect(run.code, run.stdout + run.stderr).toBe(0);
  const daemonless = () => {
    expect(existsSync(join(home, 'daemon.sock'))).toBe(false);
    expect(existsSync(join(box, 'no-daemon.sock'))).toBe(false);
    expect(existsSync(join(home, 'service.lock'))).toBe(false);
  };

  beforeAll(async () => {
    const cert = join(box, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(box, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    front = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(box, 'key.pem'), 'utf8') },
      async fetch(req) {
        const url = new URL(req.url);
        const op = /\/operations\/([A-Za-z]+)$/.exec(url.pathname)?.[1] ?? (req.method === 'GET' ? url.pathname : 'other');
        net.counts.set(op, (net.counts.get(op) ?? 0) + 1);
        const headers = new Headers(req.headers);
        headers.set('host', new URL(svcUrl).host);
        const body = req.method === 'GET' ? undefined : await req.arrayBuffer();
        const res = await fetch(`${svcUrl}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: 'manual' });
        return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
      },
    });
    const origin = `https://localhost:${front.port}`;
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
    rw = (await adminRequest(join(hostState, ADMIN_SOCKET_NAME), 'keys.issue' as never, { name: 'desktop', tier: 'read-write' })) as IssuedKey;

    const bin = join(box, 'bin');
    mkdirSync(bin);
    writeFileSync(join(box, 'key-rw'), rw.token);
    writeFileSync(join(bin, 'secret-tool'), `#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-desktop" ] && cat '${join(box, 'key-rw')}' && exit 0\nexit 1\n`);
    chmodSync(join(bin, 'secret-tool'), 0o755);
    home = join(box, 'client-home');
    mkdirSync(home, { mode: 0o700 });
    home = realpathSync(home);
    checkoutA = join(box, 'checkouts', 'plans');
    mkdirSync(join(checkoutA, 'sub'), { recursive: true });
    mkdirSync(join(box, 'checkouts', 'unassociated'), { recursive: true });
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
        const child = execFile(process.execPath, [CLI, ...args], { cwd: opts.cwd ?? box, env: { ...env, ...opts.env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
          resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
        );
        child.stdin!.end('');
      });
    bridge = (request) =>
      new Promise((resolve, reject) => {
        const child = execFile(process.execPath, [CLI, 'remote-graph', 'bridge'], { env, maxBuffer: 64 * 1024 * 1024 }, (_err, stdout) => {
          const answer = JSON.parse(stdout.split('\n').filter((l) => l.trim() !== '').pop() ?? '{}');
          if (answer.ok === true) resolve(answer.result);
          else reject(answer.error);
        });
        child.stdin!.end(`${JSON.stringify(request)}\n`);
      });
    nativeCheck = (graph, checkout) =>
      JSON.parse(
        execFileSync(NATIVE_CHECK, [process.execPath, CLI, graph === null ? '-' : JSON.stringify(graph), checkout ?? '-'], { env, encoding: 'utf8' }).trim(),
      );
    ok(await ork(['remote', 'profile', 'add', 'htpc', '--origin', origin, '--service-id', service.managed.serviceId, '--credential', 'fixture-desktop']));
    ok(await ork(['remote', 'associate', '--profile', 'htpc', '--graph-id', A, '--checkout', checkoutA]));
    ok(await ork(['remote', 'desktop', 'direct']));
    // A create names the generation this device observed: read each graph first.
    for (const graph of [A, B]) ok(await ork(['--graph', `htpc:${graph}`, 'info']));
    for (const [key, graph, title] of [['alpha', A, 'Alpha'], ['beta', A, 'Beta'], ['other', B, 'Other graph node']] as const) {
      const made = await json(['--graph', `htpc:${graph}`, 'create', 'feature', title]);
      ok(made.run);
      ids[key] = made.out.id;
    }
  }, 120_000);

  it('without a checkout, graph reads and edits work while native actions answer unavailable; nothing local starts', async () => {
    const listed = await json(['--graph', `htpc:${B}`, 'ls']);
    ok(listed.run);
    expect(listed.out.nodes.map((n: any) => n.id)).toContain(ids.other);
    const made = await json(['--graph', `htpc:${B}`, 'create', 'feature', 'Made with no checkout']);
    ok(made.run);
    expect(made.out.graphId).toBe(B);
    if (REAL_CHECK) {
      const before = total();
      for (const checkout of [null, '']) {
        const refused = nativeCheck({ serviceId: service!.managed.serviceId, graphId: B }, checkout);
        expect(refused).toMatchObject({ ok: false, code: 'ORK_NATIVE_UNAVAILABLE', bridgeRequests: 0 });
        expect(String(refused.message)).toContain('no local checkout is associated');
      }
      const unassociated = nativeCheck({ serviceId: service!.managed.serviceId, graphId: B }, join(box, 'checkouts', 'unassociated'));
      expect(unassociated).toMatchObject({ ok: false, code: 'ORK_NATIVE_UNAVAILABLE', bridgeRequests: 1 });
      expect(nativeCheck(null, checkoutA)).toMatchObject({ ok: false, code: 'ORK_NATIVE_UNAVAILABLE', bridgeRequests: 0 });
      // The check is this device's own routing: nothing went to the service.
      expect(total()).toBe(before);
    }
    daemonless();
  });

  it.skipIf(!REAL_CHECK)('with an explicit checkout, a new shell opens there and only there — checked on the device, never asked of the service', async () => {
    const before = total();
    const graphA = { serviceId: service!.managed.serviceId, graphId: A };
    expect(nativeCheck(graphA, checkoutA)).toEqual({ ok: true, cwd: checkoutA, bridgeRequests: 1 });
    // Inside the checkout is not the checkout; another graph's claim on it is refused.
    expect(nativeCheck(graphA, join(checkoutA, 'sub'))).toMatchObject({ ok: false, code: 'ORK_NATIVE_UNAVAILABLE' });
    expect(nativeCheck({ serviceId: service!.managed.serviceId, graphId: B }, checkoutA)).toMatchObject({ ok: false, code: 'ORK_NATIVE_UNAVAILABLE' });
    expect(nativeCheck({ serviceId: 'svc_ffffffffffffffff', graphId: A }, checkoutA)).toMatchObject({ ok: false, code: 'ORK_NATIVE_UNAVAILABLE' });
    expect(total()).toBe(before);
    daemonless();
  });

  it('installing skill files is a source-checkout action: the association\'s checkout or an explicit --dir, never the working directory', async () => {
    const refused = await json(['--graph', `htpc:${B}`, 'write-skill']);
    expect(refused.run.code).toBe(1);
    expect(refused.out.error.code).toBe('ORK_NATIVE_UNAVAILABLE');
    expect(existsSync(join(box, '.claude'))).toBe(false);
    ok(await ork(['--graph', `htpc:${B}`, 'write-skill', '--print']));
    const explicit = join(box, 'explicit-skills');
    ok((await json(['--graph', `htpc:${B}`, 'write-skill', '--dir', explicit])).run);
    expect(existsSync(join(explicit, 'ork', 'SKILL.md'))).toBe(true);
    // From inside an associated checkout: into the association's own directory.
    const inside = await json(['write-skill'], { cwd: join(checkoutA, 'sub') });
    ok(inside.run);
    expect(existsSync(join(checkoutA, '.claude', 'skills', 'ork', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(checkoutA, 'sub', '.claude'))).toBe(false);
    daemonless();
  });

  it('graph replies carry no executable path: a body naming one is data, and the window opens graphs by identity', async () => {
    const evil = `[run me](file://${checkoutA}/payload.sh) and checkout: /etc`;
    const body = await json(['--graph', `htpc:${A}`, 'body', ids.alpha!]);
    ok(body.run);
    ok((await json(['--graph', `htpc:${A}`, 'body', ids.alpha!, '--text', evil, '--expect-body-version', body.out.bodyVersion])).run);
    const info = await bridge({ op: 'read', profileId: 'htpc', graphId: A, name: 'info' });
    const snapshot = await bridge({ op: 'read', profileId: 'htpc', graphId: A, name: 'snapshot' });
    // No answer names a host path of the service's: no managed root, no worktree, no checkout.
    for (const answer of [info, snapshot]) {
      const text = JSON.stringify(answer);
      expect(text).not.toContain(join(box, 'home'));
      expect(text).not.toContain(join(box, 'hs'));
    }
    // The routing a native action uses comes from this device's records alone.
    expect(await bridge({ op: 'route', graph: `htpc:${A}` })).toMatchObject({ kind: 'remote', graphId: A, checkout: null });
    expect(await bridge({ op: 'route', checkout: checkoutA })).toMatchObject({ kind: 'remote', graphId: A, checkout: checkoutA });
  });

  describe('ork zoom: owner-only local IPC to the open window', () => {
    let win: NavWindow;
    let page: ReturnType<typeof makePage>;

    /** The page: the window's real navigation runtime over real tab stores, its graphs read through the bridge. */
    function makePage() {
      let repos: ReposState = { open: [], selected: null };
      const graphs = new Map<string, GraphSnapshot>();
      const stores = new Map<string, TabStore>();
      const state = { refuseOpen: false, silent: false, opened: [] as string[] };
      const load = async (key: string) => {
        const ref = refOfKey(key)!;
        const read = await bridge({ op: 'read', profileId: 'htpc', graphId: ref.graphId, name: 'snapshot' });
        graphs.set(key, read.result as GraphSnapshot);
        repos = {
          open: [...repos.open.filter((r) => r.key !== key), { key, registration: key, path: key, name: ref.graphId, state: 'ready', reason: null, code: null, count: null, closeError: null }],
          selected: key,
        };
      };
      const ports: NavPorts = {
        repos: () => repos,
        snapshotFor: (key) => graphs.get(key) ?? null,
        openRepository: () => {
          throw new Error('a local zoom never opens anything by path');
        },
        openGraph: (key) => {
          if (state.refuseOpen) return false;
          state.opened.push(key);
          void load(key);
          return true;
        },
        selectRepository: (key) => {
          repos = { ...repos, selected: key };
        },
        tabsFor: (key, at) => {
          if (!stores.has(key)) stores.set(key, createTabStore(initialTabs(at)));
          return stores.get(key)!;
        },
      };
      const runtime = createNavigationRuntime({
        ports,
        answer: () => {
          throw new Error('nothing is answered to a daemon');
        },
        observation: false,
      });
      return { ports, runtime, stores, graphs, state, load, get repos() { return repos; } };
    }

    beforeAll(async () => {
      win = NAV_WINDOW !== '' && existsSync(NAV_WINDOW) ? await realWindow(home) : standInWindow(home);
      page = makePage();
      await page.load(remoteKey({ serviceId: service!.managed.serviceId, graphId: A }));
      win.onNavigate((request) => {
        if (page.state.silent) return;
        page.runtime.local(request, (answer) => win.answer(answer));
      });
    });
    afterAll(async () => {
      await win?.close();
    });

    const keyA = () => remoteKey({ serviceId: service!.managed.serviceId, graphId: A });
    const keyB = () => remoteKey({ serviceId: service!.managed.serviceId, graphId: B });

    it('navigates the open window to the node; the request carried IDs only; the service saw only the ref resolved', async () => {
      const before = new Map(net.counts);
      const r = await json(['--graph', `htpc:${A}`, 'zoom', ids.beta!.slice(0, 20)]);
      ok(r.run);
      expect(r.out).toMatchObject({ id: ids.beta, newTab: false, outcome: 'navigated', reason: null, serviceId: service!.managed.serviceId, graphId: A });
      const delivered = win.delivered.at(-1)!;
      expect(Object.keys(delivered).sort()).toEqual(['form', 'graphId', 'navigation', 'nodeId', 'serviceId']);
      expect(delivered).toMatchObject({ navigation: r.out.navigation, serviceId: service!.managed.serviceId, graphId: A, nodeId: ids.beta, form: 'plain' });
      expect(activeTab(page.stores.get(keyA())!.getState()).sel).toBe(ids.beta);
      const sent = [...net.counts].filter(([op, n]) => n !== (before.get(op) ?? 0)).map(([op]) => op);
      // The client's capability check and the one graph read; nothing else.
      expect(sent.filter((op) => op !== '/v1/capabilities')).toEqual(['resolve']);
      daemonless();
    });

    it('--new-tab opens the anchored tab; a locked camera still takes the selection and does not move', async () => {
      ok((await json(['--graph', `htpc:${A}`, 'zoom', ids.alpha!, '--new-tab'])).run);
      const store = page.stores.get(keyA())!;
      expect(store.getState().tabs.length).toBe(2);
      store.setCameraLock(true);
      store.settleCamera(store.getState().seq);
      const r = await json(['--graph', `htpc:${A}`, 'zoom', ids.beta!]);
      ok(r.run);
      expect(activeTab(store.getState()).sel).toBe(ids.beta);
      expect(activeTab(store.getState()).camera.request).toBeNull();
      store.setCameraLock(false);
    });

    it('opens a graph the window does not have by identity, and keeps two graphs apart', async () => {
      const r = await json(['--graph', `htpc:${B}`, 'zoom', ids.other!]);
      ok(r.run);
      expect(r.out).toMatchObject({ graphId: B, outcome: 'navigated' });
      expect(page.state.opened).toEqual([keyB()]);
      expect(page.repos.selected).toBe(keyB());
      expect(activeTab(page.stores.get(keyB())!.getState()).sel).toBe(ids.other);
      // A's tabs were not touched by B's zoom.
      expect(activeTab(page.stores.get(keyA())!.getState()).sel).toBe(ids.beta);
    });

    it("answers the window's refusals: a node its graph does not hold is invalid, a graph it cannot open is refused", async () => {
      const late = await json(['--graph', `htpc:${A}`, 'create', 'feature', 'Made after the window read its graph']);
      ok(late.run);
      const invalid = await json(['--graph', `htpc:${A}`, 'zoom', late.out.id]);
      expect(invalid.run.code).toBe(1);
      expect(invalid.out.error).toMatchObject({ code: 'ORK_NAV_TARGET_INVALID', details: { graphId: A, id: late.out.id } });
      page.state.refuseOpen = true;
      page.graphs.delete(keyB());
      const before = page.repos;
      (page.ports as { repos: () => ReposState }).repos = () => ({ open: before.open.filter((r) => r.key !== keyB()), selected: keyA() });
      const refused = await json(['--graph', `htpc:${B}`, 'zoom', ids.other!]);
      expect(refused.run.code).toBe(1);
      expect(refused.out.error.code).toBe('ORK_NAV_REFUSED');
    });

    it('a typo is ORK_NOT_FOUND from the service and never reaches the window', async () => {
      const count = win.delivered.length;
      const r = await json(['--graph', `htpc:${A}`, 'zoom', 'zzzzzzzzzzzz']);
      expect(r.run.code).toBe(1);
      expect(r.out.error.code).toBe('ORK_NOT_FOUND');
      expect(win.delivered.length).toBe(count);
    });

    it('a window that takes the navigation and never answers is an unknown delivery (exit 3)', async () => {
      page.state.silent = true;
      try {
        const r = await json(['--graph', `htpc:${A}`, 'zoom', ids.alpha!]);
        expect(r.run.code).toBe(3);
        expect(r.out.error.code).toBe('ORK_UNKNOWN_DELIVERY');
      } finally {
        page.state.silent = false;
      }
    }, 20_000);

    it('tether, untether and tethers stay unsupported with liveness unknown: nothing sent, the window untouched', async () => {
      const before = total();
      const count = win.delivered.length;
      for (const args of [['tether', ids.alpha!], ['untether', ids.alpha!], ['tethers']]) {
        const r = await json(['--graph', `htpc:${A}`, ...args], { env: { ATC_SESSION_ID: 'atc-fixture' } });
        expect(r.run.code, args.join(' ')).toBe(1);
        expect(r.out.error).toMatchObject({ code: 'ORK_CAPABILITY_UNSUPPORTED', details: { liveness: 'unknown' } });
      }
      expect(total()).toBe(before);
      expect(win.delivered.length).toBe(count);
      daemonless();
    });
  });

  it('with the window gone, zoom answers ORK_NO_UI before anything is read or started', async () => {
    const before = total();
    const r = await json(['--graph', `htpc:${A}`, 'zoom', ids.alpha!]);
    expect(r.run.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: 'ORK_NO_UI', details: { home } });
    expect(r.out.error.message).toContain('nothing was started');
    expect(total()).toBe(before);
    expect(readdirSync(join(home, 'ui-nav-v1', 'requests'))).toEqual([]);
    daemonless();
  });

  it('revoking the graph key, or the window going and coming back, never touches a separately running ATC session', async () => {
    // A stand-in for an ATC-run agent session: started on its own, unknown to Ork.
    const session = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.add(session);
    await new Promise((r) => setTimeout(r, 100));
    await adminRequest(join(hostState, ADMIN_SOCKET_NAME), 'keys.revoke' as never, { key: 'desktop' });
    const denied = await json(['--graph', `htpc:${A}`, 'ls']);
    expect(denied.run.code).toBe(1);
    expect(denied.out.error.code).toBe('ORK_UNAUTHENTICATED');
    const again = NAV_WINDOW !== '' && existsSync(NAV_WINDOW) ? await realWindow(home) : standInWindow(home);
    const zoom = await json(['--graph', `htpc:${A}`, 'zoom', ids.alpha!]);
    expect(zoom.out.error.code).toBe('ORK_UNAUTHENTICATED');
    await again.close();
    expect(session.exitCode).toBeNull();
    expect(session.signalCode).toBeNull();
    expect(() => process.kill(session.pid!, 0)).not.toThrow();
    session.kill('SIGKILL');
    children.delete(session);
    daemonless();
  });
});
