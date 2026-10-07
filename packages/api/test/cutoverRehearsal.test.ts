import { execFile, execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { daemonEntryPath, localStatePath, serviceHostPath } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import { bodyVersion } from '@ork/core/types';
import { forgetDrafts, legacyBuffers, markCaptured, noteEdit, observeBody, reconcileDraft, setDraftSaver } from '../../../app/src/editor/drafts.js';
import { captureLegacyDrafts } from '../../../app/src/handover/legacyCapture.js';
import { setCurrentRepo } from '../../../app/src/launch/repoScope.js';
import { RemoteGraphBridge } from '../../../app/src/remote/bridge.js';
import { startApiService, type ApiService, type IssuedKey } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * The stopped-service cutover, rehearsed end to end with real processes
 * (ticket `01M44WRXYP`; specification `01M44SZ5ZZ` §8, §10, §12; Testing
 * Decisions "Import integrity", "Live activation", "Direct routing",
 * "Exclusive ownership", "Upgrade/restart", "Draft durability").
 *
 * The laptop runs the **real old supported build**: `main` at a7ed88c,
 * archived and built unmodified (CLI, daemon and its own native service
 * host), named by `ORK_OLD_ARTIFACTS`. That build creates the graph,
 * elects its daemon, stores device state through its own RPC, and is later
 * shown refusing the fenced format-4 branch. The cutover runs on the build
 * under test (`ORK_CLI_UNDER_TEST`, the packaged CLI when set): capture,
 * fence, route, convert, the old window's draft flush through the real
 * `remote-graph bridge` process, and the service's administrator socket —
 * all as separate processes. The API service is in this process; its own
 * process-kill interruptions are `cutoverActivation.test.ts`.
 *
 * Everything is disposable: homes, repositories, a local bare "GitHub", a
 * disposable App, a TLS front, a stand-in OS credential store and keys
 * issued for this run. No real laptop graph, home, key, remote or Mac.
 * Processes are stopped by their own commands or by exact PID.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const CLI = process.env.ORK_CLI_UNDER_TEST ?? join(import.meta.dirname, '..', '..', 'cli', 'dist', 'main.js');
const OLD = process.env.ORK_OLD_ARTIFACTS ?? null;
const EVIDENCE = process.env.ORK_CUTOVER_EVIDENCE ?? null;
const OPENSSL = spawnSync('openssl', ['version']).status === 0;
const READY =
  process.platform === 'linux' && HOST !== null && GIT !== null && OPENSSL && existsSync(CLI) && OLD !== null && existsSync(join(OLD, 'cli', 'ork.mjs')) && existsSync(join(OLD, 'host', 'ork-service-host'));

let box = '';
let service: ApiService | null = null;
let front: ReturnType<typeof Bun.serve> | null = null;
const children = new Set<ChildProcess>();
/** PIDs of daemons this file caused, by service.json, to stop by exact PID if anything is left. */
const daemonPids = new Set<number>();
const transcript: Array<Record<string, unknown>> = [];
const net = { partitioned: false, upstream: '' };

const sha = (path: string): string | null => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);

afterAll(async () => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  for (const pid of daemonPids) {
    // Only a process this file started: its command line names this file's box.
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (box !== '' && cmdline.includes(box)) process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  front?.stop(true);
  await service?.stop().catch(() => {});
  if (EVIDENCE !== null && transcript.length > 0) {
    mkdirSync(EVIDENCE, { recursive: true });
    writeFileSync(join(EVIDENCE, `rehearsal-${Date.now()}.json`), `${JSON.stringify(transcript, null, 2)}\n`);
  }
  if (box) rmSync(box, { recursive: true, force: true });
});

beforeAll(() => {
  if (READY) box = realpathSync(mkdtempSync(join(tmpdir(), 'ork-cutover-rehearsal-')));
});

type Run = { code: number; stdout: string; stderr: string; json: any };

function run(file: string, args: string[], env: Record<string, string>, stdin = ''): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [file, ...args], { cwd: box, env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      children.delete(child);
      let json: unknown = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        try {
          json = JSON.parse(stdout.trim().split('\n').pop() ?? '');
        } catch {
          json = null;
        }
      }
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr, json });
    });
    children.add(child);
    child.stdin!.end(stdin);
  });
}

/** One raw RPC to a daemon on its home socket, named with the build it is. */
function rpc(socketPath: string, build: string, body: Record<string, unknown>): Promise<any> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: '/rpc', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-ork-build': build } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function health(socketPath: string): Promise<{ build: string; pid: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/health', method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
    });
    req.on('error', reject);
    req.end();
  });
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(GIT!, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'f@ork.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'f@ork.invalid' },
  }).trim();

function tabsAt(focus: string) {
  return {
    v: 2,
    tabs: [{ id: 'tab-1', focus, sel: focus, mode: null, viewport: { x: 4, y: 8, zoom: 1.25 }, filter: { statuses: [], types: [], needsMe: false, frontier: false, touchedWithin: null, text: '', neighbourhood: null } }],
    activeId: 'tab-1',
    mru: [],
  };
}

interface Laptop {
  dir: string;
  home: string;
  plans: string;
  scratch: string;
  github: string;
  env: Record<string, string>;
  ids: { root: string; child: string; claimed: string; local: string };
  claimToken: string;
  registrations: { plans: string; scratch: string };
}

describe.skipIf(!READY)('the stopped-service cutover, rehearsed with the real old build and the packaged clients', () => {
  let laptop: Laptop;
  let hostState = '';
  let origin = '';
  let cert = '';
  let key: IssuedKey;
  let old: (args: string[], stdin?: string) => Promise<Run>;
  let ork: (args: string[], opts?: { stdin?: string; env?: Record<string, string> }) => Promise<Run>;
  const step = (name: string, facts: Record<string, unknown>): void => {
    transcript.push({ step: name, at: new Date().toISOString(), ...facts });
  };
  const ok = (r: Run, what: string): Run => {
    expect(r.code, `${what}: ${r.stdout}${r.stderr}`).toBe(0);
    return r;
  };
  const refused = (r: Run, code: string, what: string): Run => {
    expect(r.code, `${what} should refuse: ${r.stdout}${r.stderr}`).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`, what).toContain(code);
    return r;
  };
  const daemonPid = (): number | null => {
    try {
      const pid = (JSON.parse(readFileSync(join(laptop.home, 'service.json'), 'utf8')) as { pid?: number; state?: string }).pid;
      return typeof pid === 'number' ? pid : null;
    } catch {
      return null;
    }
  };
  const alive = (pid: number | null): boolean => {
    if (pid === null) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  let capture = '';
  let graphId = '';
  let importId = '';
  let fencePath = '';
  let originalDb: { main: string | null; wal: string | null } = { main: null, wal: null };
  const typed = 'Typed in the old window; never reached the daemon.  ';

  beforeAll(async () => {
    // ── the TLS front: the service's origin, and the test's partition switch ──
    cert = join(box, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(box, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    front = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(box, 'key.pem'), 'utf8') },
      async fetch(req) {
        if (net.partitioned) return new Response('the network is down', { status: 502 });
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set('host', new URL(net.upstream).host);
        const res = await fetch(`${net.upstream}${url.pathname}${url.search}`, { method: req.method, headers, body: req.method === 'GET' ? undefined : await req.arrayBuffer(), redirect: 'manual' });
        return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
      },
    });
    origin = `https://localhost:${front.port}`;

    // ── the laptop, made by the real old build ──
    const dir = join(box, 'laptop');
    const home = join(dir, 'home');
    const bin = join(dir, 'bin');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(bin, { recursive: true });
    const plans = join(dir, 'plans');
    const scratch = join(dir, 'scratch');
    const github = join(dir, 'github.git');
    for (const repo of [plans, scratch]) {
      mkdirSync(repo);
      git(repo, 'init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'README.md'), 'source code\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'source: initial');
    }
    git(dir, 'init', '-q', '--bare', github);
    git(plans, 'remote', 'add', 'origin', github);
    // The stand-in OS credential store: answers the laptop's key reference only.
    writeFileSync(
      join(bin, 'secret-tool'),
      `#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-laptop" ] && cat '${join(dir, 'key')}' && exit 0\nexit 1\n`,
    );
    chmodSync(join(bin, 'secret-tool'), 0o755);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('ORK_')) env[k] = v;
    Object.assign(env, { ORK_HOME: home, ORK_GIT: GIT!, PATH: `${bin}:${dirname(GIT!)}:/usr/bin:/bin`, NODE_EXTRA_CA_CERTS: cert, ATC_SESSION_ID: '' });
    old = (args, stdin = '') => run(join(OLD!, 'cli', 'ork.mjs'), args, env, stdin);
    ork = (args, opts = {}) => run(CLI, args, { ...env, ...opts.env }, opts.stdin ?? '');

    ok(await old(['--repo', plans, 'init']), 'old init');
    const make = async (args: string[]) => ok(await old(['--repo', plans, 'create', ...args, '--json']), `old create ${args[1]}`).json.id as string;
    const root = await make(['feature', 'Root plan']);
    const child = await make(['feature', 'Child', '--parent', root]);
    const claimed = await make(['feature', 'Claimed work']);
    ok(await old(['--repo', plans, 'edge', 'add', claimed, 'blocks', child]), 'old edge');
    const claim = ok(await old(['--repo', plans, 'claim', claimed, '--owner', 'builder-session', '--json']), 'old claim').json;
    const body = ok(await old(['--repo', plans, 'body', root, '--json']), 'old body read').json;
    ok(await old(['--repo', plans, 'body', root, '--text', 'The root.', '--expect-body-version', body.bodyVersion]), 'old body write');
    // GitHub holds an older head; the laptop keeps local-only work.
    git(plans, 'push', '-q', 'origin', 'orchestrator');
    git(plans, 'fetch', '-q', 'origin');
    const local = await make(['feature', 'Local only', '--parent', root]);
    ok(await old(['--repo', scratch, 'init']), 'old init scratch');
    ok(await old(['--repo', scratch, 'create', 'feature', 'Scratch idea']), 'old create scratch');

    // Device state, through the old daemon's own RPC: two repositories open, one selected, preferences, views.
    const sock = join(home, 'daemon.sock');
    const { build, pid } = await health(sock);
    daemonPids.add(pid);
    const opened = await rpc(sock, build, { op: 'session.open', args: [] });
    const session = opened.result.session as string;
    const a = (await rpc(sock, build, { op: 'repo.open', args: [{ checkout: plans }], session })).result;
    const b = (await rpc(sock, build, { op: 'repo.open', args: [{ checkout: scratch }], session })).result;
    const patched = await rpc(sock, build, {
      op: 'state.patch',
      args: [{ open: [{ kind: 'registration', id: a.registration.id }, { kind: 'registration', id: b.registration.id }], selected: { kind: 'registration', id: a.registration.id }, preferences: { panelWidth: 500, activityOpen: true } }],
      session,
    });
    expect(patched.ok, JSON.stringify(patched)).toBe(true);
    expect((await rpc(sock, build, { op: 'view.write', args: [{ tabs: tabsAt(root), presentation: { viewMode: 'tree' } }], session, handle: a.handle })).ok).toBe(true);
    expect((await rpc(sock, build, { op: 'view.write', args: [{ presentation: { showArchived: true } }], session, handle: b.handle })).ok).toBe(true);

    laptop = { dir, home, plans: realpathSync(plans), scratch: realpathSync(scratch), github, env, ids: { root, child, claimed, local }, claimToken: claim.token, registrations: { plans: a.registration.id, scratch: b.registration.id } };
    step('laptop-made-by-old-build', { oldBuild: build, oldDaemonPid: pid, registrations: laptop.registrations, nodes: laptop.ids });

    // ── the server ──
    const roots = { home: join(box, 'server', 'home'), hostState: join(box, 'server', 'hs') };
    hostState = roots.hostState;
    mkdirSync(roots.home, { recursive: true, mode: 0o700 });
    mkdirSync(roots.hostState, { recursive: true, mode: 0o700 });
    initializeManagedService(roots);
    const gh = new FakeGitHub()
      .install('7001')
      .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true })
      .serveRefs('1001', (ref) => {
        try {
          return execFileSync(GIT!, ['--git-dir', github, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
        } catch {
          return null;
        }
      });
    const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, github: gh, reconcileIntervalMs: 0, http: { allowedOrigins: [origin] } });
    expect(started.service, JSON.stringify(started.diagnosis.reasons)).not.toBeNull();
    service = started.service!;
    net.upstream = service.http.url;
    key = (await adminRequest(join(hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'laptop', tier: 'read-write' })) as IssuedKey;
    writeFileSync(join(dir, 'key'), key.token, { mode: 0o600 });
  }, 180_000);

  it('an already-open old writer blocks the handover: capture refuses while the old daemon holds the repository', async () => {
    const pid = daemonPid();
    expect(alive(pid)).toBe(true);
    const r = refused(await ork(['handover', 'capture', '--checkout', laptop.plans, '--out', join(box, 'capture-refused'), '--json']), 'ORK_IMPORT_PAUSED', 'capture with a live writer');
    expect(`${r.stdout}${r.stderr}`).toContain('writer-active');
    expect(existsSync(join(box, 'capture-refused'))).toBe(false);
    step('writer-blocks-capture', { oldDaemonPid: pid, code: r.json?.error?.code ?? null });
  });

  it("flushes the old window's in-memory drafts through the durable client interface before it closes — not by copying SQLite", async () => {
    ok(await ork(['handover', 'prepare-drafts']), 'prepare-drafts');
    // The old window: its real draft store, typing in the plans registration; its daemon saves fail.
    setCurrentRepo(laptop.registrations.plans);
    setDraftSaver(() => Promise.reject(Object.assign(new Error('the ork service is not reachable'), { code: 'ORK_UNAVAILABLE' })));
    observeBody(laptop.ids.root, 'The root.', bodyVersion('The root.'));
    noteEdit(laptop.ids.root, () => typed);
    observeBody(laptop.ids.child, '', bodyVersion(''));
    noteEdit(laptop.ids.child, () => 'My child text');
    reconcileDraft(laptop.ids.child, { body: 'Their child text', bodyVersion: bodyVersion('Their child text') });
    const bridge = new RemoteGraphBridge(
      (request) =>
        new Promise((resolve, reject) => {
          const child = execFile(process.execPath, [CLI, 'remote-graph', 'bridge'], { env: laptop.env }, (_err, stdout) => {
            children.delete(child);
            const answer = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as { ok?: boolean; result?: unknown; error?: unknown };
            if (answer.ok === true) resolve(answer.result);
            else reject(answer.error);
          });
          children.add(child);
          child.stdin!.end(`${JSON.stringify(request)}\n`);
        }),
    );
    const report = await captureLegacyDrafts({
      bridge,
      buffers: legacyBuffers,
      checkoutOf: (r) => (r === laptop.registrations.plans ? laptop.plans : null),
      markCaptured,
      captureId: () => 'rehearsal-capture',
    });
    expect(report).toEqual({ prepared: true, captured: 2, failed: [] });
    // The window closes: its memory is gone.
    forgetDrafts(laptop.registrations.plans);
    setDraftSaver(null);
    setCurrentRepo(null);

    const listed = ok(await ork(['handover', 'drafts', '--json']), 'handover drafts').json;
    const root = listed.drafts.find((d: any) => d.draft.nodeId === laptop.ids.root).draft;
    expect(root).toMatchObject({ checkout: laptop.plans, text: typed, base: { body: 'The root.', bodyVersion: bodyVersion('The root.') } });
    const child = listed.drafts.find((d: any) => d.draft.nodeId === laptop.ids.child).draft;
    expect(child.recoveries.map((r: any) => r.text)).toContain('My child text');
    // The daemon's database never had them: a byte search of a copy finds neither text.
    const copy = join(box, 'state-copy.sqlite3');
    copyFileSync(localStatePath(laptop.home), copy);
    const wal = existsSync(`${localStatePath(laptop.home)}-wal`) ? readFileSync(`${localStatePath(laptop.home)}-wal`) : Buffer.alloc(0);
    const bytes = Buffer.concat([readFileSync(copy), wal]);
    expect(bytes.includes(Buffer.from('Typed in the old window'))).toBe(false);
    expect(bytes.includes(Buffer.from('My child text'))).toBe(false);
    step('old-window-drafts-flushed', { captured: report.captured, sqliteHoldsDraftText: false });
  });

  it('stopped means stopped: the old daemon stops, then capture takes complete history including local-only commits', async () => {
    const pid = daemonPid();
    ok(await old(['daemon', 'stop']), 'old daemon stop');
    expect(alive(pid)).toBe(false);
    originalDb = { main: sha(localStatePath(laptop.home)), wal: sha(`${localStatePath(laptop.home)}-wal`) };
    capture = join(box, 'capture');
    const r = ok(await ork(['handover', 'capture', '--checkout', laptop.plans, '--out', capture, '--json']), 'capture');
    expect(r.json.github).toMatchObject({ relation: 'local-ahead', localOnlyCommits: 1 });
    expect(r.json.source).toMatchObject({ branch: 'orchestrator', graphFormat: 3, writer: 'repository-lock-held-for-capture' });
    step('captured', { digest: r.json.digest, github: r.json.github, source: r.json.source, originalDb });
  });

  it('the server imports into inactive staging and verifies it, through the administrator socket', async () => {
    const r = ok(await ork(['admin', 'graphs', 'import-history', 'acme/plans', '--capture', capture, '--host-state', hostState, '--json']), 'import-history');
    graphId = r.json.registration.graphId;
    importId = r.json.registration.importId;
    expect(r.json.registration).toMatchObject({ lifecycle: 'verified', importMode: 'local-history', activatedAt: null });
    expect(r.json.inactive.activated).toBe(false);
    step('imported-verified', { graphId, importId, candidateHead: r.json.verification.candidateHead, github: r.json.github });
  });

  it('fences the former local copy: the real old build and the compatible CLI both refuse it, and nothing local writes', async () => {
    ok(await ork(['remote', 'profile', 'add', 'htpc', '--origin', origin, '--service-id', service!.managed.serviceId, '--credential', 'fixture-laptop']), 'profile');
    fencePath = join(box, 'fence.json');
    const r = ok(
      await ork(['handover', 'fence', '--checkout', laptop.plans, '--capture', capture, '--service-id', service!.managed.serviceId, '--graph-id', graphId, '--import-id', importId, '--out', fencePath, '--json']),
      'fence',
    );
    expect(r.json).toMatchObject({ handoverId: importId, graphId, verified: { ref: 'server-authority', worktree: 'server-authority' } });

    // The real old build: elects its own daemon, which refuses the higher format.
    const oldLs = await old(['--repo', laptop.plans, 'ls', '--json']);
    expect(oldLs.code).not.toBe(0);
    const oldSays = `${oldLs.stdout}${oldLs.stderr}`;
    expect(oldSays).toMatch(/ORK_GRAPH_FORMAT_UNSUPPORTED|format 4/);
    const oldPid = daemonPid();
    if (oldPid !== null) daemonPids.add(oldPid);
    ok(await old(['daemon', 'stop']), 'old daemon stop again');
    expect(alive(oldPid)).toBe(false);

    // The compatible CLI, before routing: elects the current daemon, which refuses the server-authority branch.
    const ls = refused(await ork(['--repo', laptop.plans, 'ls', '--json']), 'ORK_SERVER_AUTHORITY_REQUIRED', 'compatible CLI on the fenced branch');
    const curPid = daemonPid();
    if (curPid !== null) daemonPids.add(curPid);
    ok(await ork(['daemon', 'stop']), 'current daemon stop');
    expect(alive(curPid)).toBe(false);
    step('fenced', { fence: r.json, oldBuildRefusal: oldSays.trim().split('\n').slice(-1)[0], compatibleRefusal: ls.json?.error?.code ?? null });
  });

  it('routes the checkout explicitly to the still-staging graph: unavailable, and no local writer starts', async () => {
    const r = ok(await ork(['handover', 'route', '--import-id', importId, '--profile', 'htpc', '--json']), 'route');
    expect(r.json.phase).toBe('routed');
    // Idempotent: a rerun (as after an interruption) finds its own association and changes nothing.
    const again = ok(await ork(['handover', 'route', '--import-id', importId, '--profile', 'htpc', '--json']), 'route again');
    expect(again.json.association).toMatchObject({ graphId });
    const ls = refused(await ork(['--repo', laptop.plans, 'ls', '--json']), 'ORK_UNAVAILABLE', 'routed before activation');
    expect(existsSync(join(laptop.home, 'daemon.sock'))).toBe(false);
    step('routed', { association: r.json.association, beforeActivation: ls.json?.error ?? null });
  });

  it('converts device state once from the stopped daemon, keeps its database untouched, and retires the daemon', async () => {
    // As the daemons the fence step elected left it: the conversion reads whatever is there now, and changes none of it.
    originalDb = { main: sha(localStatePath(laptop.home)), wal: sha(`${localStatePath(laptop.home)}-wal`) };
    const r = ok(await ork(['handover', 'convert', '--import-id', importId, '--json']), 'convert');
    expect({ main: sha(localStatePath(laptop.home)), wal: sha(`${localStatePath(laptop.home)}-wal`) }).toEqual(originalDb);
    expect(r.json.originalDatabase).toMatchObject({ sha256: originalDb.main, untouched: true });
    expect(r.json.state).toMatchObject({ open: 1, selected: { serviceId: service!.managed.serviceId, graphId }, written: true });
    expect(r.json.views).toEqual({ written: 1, kept: 0 });
    expect(r.json.drafts).toMatchObject({ converted: 2, unavailable: 0 });
    expect(r.json.historical).toMatchObject({ open: 1, registrations: 1, views: 1 });
    const shown = ok(await ork(['device-state', 'show', '--json']), 'device state').json;
    expect(JSON.stringify(shown)).toContain(graphId);
    const status = ok(await ork(['handover', 'status', '--import-id', importId, '--json']), 'status').json;
    expect(status).toMatchObject({ phase: 'converted', dataBranch: { state: 'fenced' }, desktopMode: 'direct' });
    expect(status.daemon).toContain('retired');
    step('converted', { report: r.json, status: { phase: status.phase, dataBranch: status.dataBranch, route: status.route, daemon: status.daemon, desktopMode: status.desktopMode } });
  });

  it('never elects the retired daemon: not from an unassociated checkout, not on request, not through the host, not on an outage', async () => {
    const scratch = refused(await ork(['--repo', laptop.scratch, 'ls', '--json']), 'ORK_DAEMON_RETIRED', 'unassociated checkout');
    refused(await ork(['daemon', 'start', '--json']), 'ORK_DAEMON_RETIRED', 'daemon start');
    // The native host itself, asked to elect the current daemon: the daemon refuses before it binds.
    const hosted = spawnSync(HOST!, ['start', '--bun', process.execPath, '--daemon', daemonEntryPath()!, '--repo', laptop.scratch], { env: laptop.env, encoding: 'utf8', timeout: 60_000 });
    expect(`${hosted.stdout}${hosted.stderr}`).toContain('ORK_DAEMON_RETIRED');
    expect(existsSync(join(laptop.home, 'daemon.sock'))).toBe(false);
    net.partitioned = true;
    const outage = refused(await ork(['--repo', laptop.plans, 'ls', '--json']), 'ORK_UNAVAILABLE', 'routed checkout during an outage');
    net.partitioned = false;
    expect(existsSync(join(laptop.home, 'daemon.sock'))).toBe(false);
    step('retired-never-elected', { unassociated: scratch.json?.error?.code ?? null, host: `${hosted.stdout}`.trim().split('\n').slice(-1)[0], outage: outage.json?.error?.code ?? null });
  });

  it('activates on the server against the fence: one transaction, fresh generation; the routed clients refresh onto it', async () => {
    const r = ok(await ork(['admin', 'graphs', 'activate-import', graphId, '--capture', capture, '--fence', fencePath, '--host-state', hostState, '--json']), 'activate-import');
    expect(r.json.registration).toMatchObject({ graphId, lifecycle: 'active' });
    const ls = ok(await ork(['--repo', laptop.plans, 'ls', '--all', '--json']), 'ls after activation').json;
    const titles = JSON.stringify(ls);
    for (const title of ['Root plan', 'Claimed work']) expect(titles).toContain(title);
    const tree = ok(await ork(['--repo', laptop.plans, 'ls', laptop.ids.root, '--json']), 'children').json;
    expect(JSON.stringify(tree)).toContain('Local only');
    const claim = ok(await ork(['--repo', laptop.plans, 'claim', laptop.ids.claimed, '--json']), 'claim read').json;
    expect(JSON.stringify(claim)).toContain('builder-session');
    expect(existsSync(join(laptop.home, 'daemon.sock'))).toBe(false);
    step('activated', { generationIssued: typeof r.json.generation === 'string', acceptedHead: r.json.acceptedHead, fence: r.json.fence, claimPreserved: true });
  });

  it('reconciles the flushed draft explicitly under the new generation — held, never restamped — then accepts it', async () => {
    const first = await ork(['--repo', laptop.plans, 'remote', 'draft', 'sync', laptop.ids.root, '--json']);
    const said = `${first.stdout}${first.stderr}`;
    expect(said).toMatch(/generation/);
    const shown = ok(await ork(['--repo', laptop.plans, 'remote', 'draft', 'show', laptop.ids.root, '--json']), 'draft show').json;
    expect(JSON.stringify(shown)).toContain('Typed in the old window');
    ok(await ork(['--repo', laptop.plans, 'remote', 'draft', 'rebase', laptop.ids.root, '--text', typed, '--json']), 'rebase');
    ok(await ork(['--repo', laptop.plans, 'remote', 'draft', 'sync', laptop.ids.root, '--json']), 'sync');
    const body = ok(await ork(['--repo', laptop.plans, 'body', laptop.ids.root, '--json']), 'body').json;
    expect(body.body).toBe(typed.trimEnd());
    step('draft-reconciled', { firstSync: first.json ?? said.trim(), accepted: body.bodyVersion });
  });

  it('after activation: server edits are accepted and preserved; the stale laptop copy is never resumed or restarted', async () => {
    ok(await ork(['--repo', laptop.plans, 'create', 'feature', 'Accepted on the server', '--json']), 'server edit');
    const roots = ok(await ork(['--repo', laptop.plans, 'ls', '--json']), 'ls').json;
    const id = (roots.nodes as Array<{ id: string; title: string }>).find((x) => x.title === 'Accepted on the server')!.id;
    // The server's abandon refuses; a forged abandon record is refused by the live service.
    refused(await ork(['admin', 'graphs', 'abandon-import', graphId, '--host-state', hostState, '--json']), 'ORK_HANDOVER_ACTIVE', 'abandon after activation');
    const forged = join(box, 'forged-abandon.json');
    writeFileSync(forged, JSON.stringify({ ork: 'handover-abandon', v: 1, serviceId: service!.managed.serviceId, graphId, importId, lifecycle: 'needs-recovery', activatedAt: null, abandonedAt: new Date().toISOString() }));
    refused(await ork(['handover', 'resume-original', '--import-id', importId, '--abandon', forged, '--json']), 'ORK_HANDOVER_ACTIVE', 'resume after activation');
    // The laptop copy is still the fence; the old build still refuses it; nothing local is elected.
    const status = ok(await ork(['handover', 'status', '--import-id', importId, '--json']), 'status').json;
    expect(status.dataBranch.state).toBe('fenced');
    const oldLs = await old(['--repo', laptop.plans, 'ls']);
    expect(oldLs.code).not.toBe(0);
    const oldPid = daemonPid();
    if (oldPid !== null && alive(oldPid)) {
      daemonPids.add(oldPid);
      await old(['daemon', 'stop']);
    }

    // Manual recovery of the service host: an ordinary stop and start keeps the authority, the generation and every accepted edit.
    const generation = service!.managed.generation(graphId);
    const head = service!.managed.diagnosis().graphs[graphId]!.acceptedHead;
    await service!.stop();
    const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true });
    const restarted = await startApiService({ home: join(box, 'server', 'home'), hostState, runner: HOST!, git: GIT!, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, github: gh, reconcileIntervalMs: 0, http: { allowedOrigins: [origin] } });
    expect(restarted.service, JSON.stringify(restarted.diagnosis.reasons)).not.toBeNull();
    service = restarted.service!;
    // The ingress follows the restarted service (a new loopback port behind the same origin).
    net.upstream = service.http.url;
    expect(service.managed.generation(graphId)).toBe(generation);
    expect(service.managed.diagnosis().graphs[graphId]!.acceptedHead).toBe(head);
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'active' });
    const log = execFileSync(GIT!, ['log', '--format=%s', 'refs/heads/orchestrator'], { cwd: service.managed.graph(graphId).worktree, encoding: 'utf8' });
    expect(log).toContain(`node: create ${id}`);
    // The routed laptop client reads the accepted edit through the same profile, after the restart.
    const after = ok(await ork(['--repo', laptop.plans, 'ls', '--json']), 'ls after restart').json;
    expect(JSON.stringify(after)).toContain('Accepted on the server');
    // The source recovery copy is intact and untouched.
    const manifest = JSON.parse(readFileSync(join(capture, 'manifest.json'), 'utf8'));
    expect(sha(join(capture, 'history.bundle'))).toBe(manifest.bundle.sha256);
    step('post-activation', { serverEdit: id ?? null, restartKeptGeneration: true, laptopCopy: status.dataBranch, oldBuildStillRefuses: true });
  });
});

describe.skipIf(!READY)('a pre-activation failure resumes the original laptop authority — only once the server proves it never activated', () => {
  const route = { partitioned: false, upstream: '' };
  let gate: ReturnType<typeof Bun.serve> | null = null;
  let dir = '';
  let home = '';
  let plans = '';
  let hostState = '';
  let server: ApiService | null = null;
  let old: (args: string[]) => Promise<Run>;
  let ork: (args: string[]) => Promise<Run>;
  let capture = '';
  let graphId = '';
  let importId = '';
  let sourceHead = '';
  const ok = (r: Run, what: string): Run => {
    expect(r.code, `${what}: ${r.stdout}${r.stderr}`).toBe(0);
    return r;
  };
  const refused = (r: Run, code: string, what: string): Run => {
    expect(r.code, `${what} should refuse: ${r.stdout}${r.stderr}`).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`, what).toContain(code);
    return r;
  };

  afterAll(async () => {
    gate?.stop(true);
    await server?.stop().catch(() => {});
  });

  beforeAll(async () => {
    dir = join(box, 'resume');
    home = join(dir, 'home');
    const bin = join(dir, 'bin');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(bin, { recursive: true });
    const cert = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    gate = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') },
      async fetch(req) {
        if (route.partitioned) return new Response('the network is down', { status: 502 });
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set('host', new URL(route.upstream).host);
        const res = await fetch(`${route.upstream}${url.pathname}${url.search}`, { method: req.method, headers, body: req.method === 'GET' ? undefined : await req.arrayBuffer(), redirect: 'manual' });
        return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
      },
    });
    plans = join(dir, 'plans');
    const github = join(dir, 'github.git');
    mkdirSync(plans);
    git(plans, 'init', '-q', '-b', 'main');
    writeFileSync(join(plans, 'README.md'), 'source\n');
    git(plans, 'add', '-A');
    git(plans, 'commit', '-q', '-m', 'source');
    git(dir, 'init', '-q', '--bare', github);
    git(plans, 'remote', 'add', 'origin', github);
    plans = realpathSync(plans);
    writeFileSync(join(bin, 'secret-tool'), `#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-laptop" ] && cat '${join(dir, 'key')}' && exit 0\nexit 1\n`);
    chmodSync(join(bin, 'secret-tool'), 0o755);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('ORK_')) env[k] = v;
    Object.assign(env, { ORK_HOME: home, ORK_GIT: GIT!, PATH: `${bin}:${dirname(GIT!)}:/usr/bin:/bin`, NODE_EXTRA_CA_CERTS: cert, ATC_SESSION_ID: '' });
    old = (args) => run(join(OLD!, 'cli', 'ork.mjs'), args, env);
    ork = (args) => run(CLI, args, env);

    ok(await old(['--repo', plans, 'init']), 'old init');
    ok(await old(['--repo', plans, 'create', 'feature', 'Before the handover']), 'old create');
    git(plans, 'push', '-q', 'origin', 'orchestrator');
    git(plans, 'fetch', '-q', 'origin');
    const pid = (await health(join(home, 'daemon.sock'))).pid;
    daemonPids.add(pid);
    ok(await old(['daemon', 'stop']), 'old daemon stop');

    const roots = { home: join(dir, 'server-home'), hostState: join(dir, 'server-hs') };
    hostState = roots.hostState;
    mkdirSync(roots.home, { mode: 0o700 });
    mkdirSync(roots.hostState, { mode: 0o700 });
    initializeManagedService(roots);
    const gh = new FakeGitHub()
      .install('7001')
      .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true })
      .serveRefs('1001', (ref) => {
        try {
          return execFileSync(GIT!, ['--git-dir', github, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
        } catch {
          return null;
        }
      });
    const origin = `https://localhost:${gate.port}`;
    const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, github: gh, reconcileIntervalMs: 0, http: { allowedOrigins: [origin] } });
    expect(started.service, JSON.stringify(started.diagnosis.reasons)).not.toBeNull();
    server = started.service!;
    route.upstream = server.http.url;
    const issued = (await adminRequest(join(hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'laptop', tier: 'read-write' })) as IssuedKey;
    writeFileSync(join(dir, 'key'), issued.token, { mode: 0o600 });

    // Through to the edge of activation: capture, verified import, fence, route, convert.
    capture = join(dir, 'capture');
    sourceHead = ok(await ork(['handover', 'capture', '--checkout', plans, '--out', capture, '--json']), 'capture').json.source.head;
    const imported = ok(await ork(['admin', 'graphs', 'import-history', 'acme/plans', '--capture', capture, '--host-state', hostState, '--json']), 'import').json;
    graphId = imported.registration.graphId;
    importId = imported.registration.importId;
    ok(await ork(['remote', 'profile', 'add', 'htpc', '--origin', origin, '--service-id', server.managed.serviceId, '--credential', 'fixture-laptop']), 'profile');
    ok(await ork(['handover', 'fence', '--checkout', plans, '--capture', capture, '--service-id', server.managed.serviceId, '--graph-id', graphId, '--import-id', importId, '--json']), 'fence');
    ok(await ork(['handover', 'route', '--import-id', importId, '--profile', 'htpc']), 'route');
    ok(await ork(['handover', 'convert', '--import-id', importId]), 'convert');
  }, 180_000);

  it('refuses to resume while the service still holds the import as activatable, whatever a file says', async () => {
    const forged = join(dir, 'forged.json');
    writeFileSync(forged, JSON.stringify({ ork: 'handover-abandon', v: 1, serviceId: server!.managed.serviceId, graphId, importId, lifecycle: 'needs-recovery', activatedAt: null, abandonedAt: new Date().toISOString() }));
    refused(await ork(['handover', 'resume-original', '--import-id', importId, '--abandon', forged, '--json']), 'ORK_HANDOVER_NOT_ABANDONED', 'resume before abandon');
    const status = ok(await ork(['handover', 'status', '--import-id', importId, '--json']), 'status').json;
    expect(status).toMatchObject({ phase: 'converted', dataBranch: { state: 'fenced' } });
    expect(status.daemon).toContain('retired');
  });

  it("on the server's abandon proof: the branch, routing, desktop mode and daemon all come back, and the old build writes again; the server never activates", async () => {
    const proofFile = join(dir, 'abandon.json');
    const proof = ok(await ork(['admin', 'graphs', 'abandon-import', graphId, '--host-state', hostState, '--reason', 'rehearsal: pre-handover failure', '--out', proofFile, '--json']), 'abandon').json;
    expect(proof).toMatchObject({ ork: 'handover-abandon', graphId, importId, activatedAt: null });
    const resumed = ok(await ork(['handover', 'resume-original', '--import-id', importId, '--abandon', proofFile, '--json']), 'resume').json;
    expect(resumed).toMatchObject({ resumed: true, phase: 'resumed-original', routeRemoved: true, retirementLifted: true, dataBranch: sourceHead, liveCheck: { state: 'unavailable', reason: 'needs-recovery' } });
    const status = ok(await ork(['handover', 'status', '--import-id', importId, '--json']), 'status').json;
    expect(status).toMatchObject({ phase: 'resumed-original', dataBranch: { state: 'source-head', head: sourceHead }, route: 'local', daemon: 'not-retired', desktopMode: 'legacy' });

    // The original authority, resumed: the real old build writes the laptop graph again.
    ok(await old(['--repo', plans, 'create', 'feature', 'Written after resuming']), 'old create after resume');
    const listed = ok(await old(['--repo', plans, 'ls', '--json']), 'old ls').stdout;
    expect(listed).toContain('Written after resuming');
    const pid = (JSON.parse(readFileSync(join(home, 'service.json'), 'utf8')) as { pid: number }).pid;
    daemonPids.add(pid);
    ok(await old(['daemon', 'stop']), 'old daemon stop');

    // And the server can never take it now.
    refused(await ork(['admin', 'graphs', 'activate-import', graphId, '--capture', capture, '--fence', join(home, 'handover', importId, 'fence.json'), '--host-state', hostState, '--json']), 'ORK_OBJECT_CONFLICT', 'activate after abandon');
    refused(await ork(['admin', 'graphs', 'import-history', '--import-id', importId, '--capture', capture, '--host-state', hostState, '--json']), 'ORK_OBJECT_CONFLICT', 'resume import after abandon');
    transcript.push({ step: 'resumed-original', at: new Date().toISOString(), proof, resumed, status: { phase: status.phase, dataBranch: status.dataBranch, route: status.route, daemon: status.daemon, desktopMode: status.desktopMode } });
  });

  it('another attempt after the abandon: released on the server, captured and imported again as a new graph, fenced, converted over the abandoned conversion, activated — and never undone', async () => {
    const proofFile = join(dir, 'abandon.json');
    // The resumed old window opens the repository again: its daemon now holds open state the abandoned conversion never saw.
    ok(await old(['--repo', plans, 'ls', '--json']), 'old ls elects the old daemon');
    const sock = join(home, 'daemon.sock');
    const { build, pid } = await health(sock);
    daemonPids.add(pid);
    const session = (await rpc(sock, build, { op: 'session.open', args: [] })).result.session as string;
    const opened = (await rpc(sock, build, { op: 'repo.open', args: [{ checkout: plans }], session })).result;
    const patched = await rpc(sock, build, { op: 'state.patch', args: [{ open: [{ kind: 'registration', id: opened.registration.id }], selected: { kind: 'registration', id: opened.registration.id } }], session });
    expect(patched.ok, JSON.stringify(patched)).toBe(true);
    ok(await old(['daemon', 'stop']), 'old daemon stop');

    // A fresh capture of the resumed authority: it carries what the old build wrote after resuming.
    const capture2 = join(dir, 'capture-2');
    const captured = ok(await ork(['handover', 'capture', '--checkout', plans, '--out', capture2, '--json']), 'capture again').json;
    expect(captured.source.head).not.toBe(sourceHead);

    // The abandoned import holds the repository until the administrator releases it.
    refused(await ork(['admin', 'graphs', 'import-history', 'acme/plans', '--capture', capture2, '--host-state', hostState, '--json']), 'ORK_DUPLICATE_REGISTRATION', 'import before release');
    const release = ok(await ork(['admin', 'graphs', 'release-abandoned', graphId, '--host-state', hostState, '--reason', 'rehearsal: another attempt', '--json']), 'release').json;
    expect(release).toMatchObject({ ork: 'handover-release', graphId, importId, lifecycle: 'needs-recovery', lifecycleReason: 'handover-abandoned', activatedAt: null });
    const listedGraphs = ok(await ork(['admin', 'graphs', 'list', '--host-state', hostState, '--json']), 'graphs list').json.graphs as Array<{ graphId: string; releasedAt: string | null }>;
    expect(listedGraphs.find((g) => g.graphId === graphId)?.releasedAt).toBe(release.releasedAt);
    const imported = ok(await ork(['admin', 'graphs', 'import-history', 'acme/plans', '--capture', capture2, '--host-state', hostState, '--json']), 'import again').json;
    const graph2 = imported.registration.graphId as string;
    const import2 = imported.registration.importId as string;
    expect(graph2).not.toBe(graphId);
    expect(import2).not.toBe(importId);

    // The laptop half again, under the new import ID.
    const fence2 = join(dir, 'fence-2.json');
    ok(await ork(['handover', 'fence', '--checkout', plans, '--capture', capture2, '--service-id', server!.managed.serviceId, '--graph-id', graph2, '--import-id', import2, '--out', fence2, '--json']), 'fence again');
    // Old-daemon safety, as in the first attempt: the real old build refuses the fenced branch.
    const oldLs = await old(['--repo', plans, 'ls', '--json']);
    expect(oldLs.code).not.toBe(0);
    expect(`${oldLs.stdout}${oldLs.stderr}`).toMatch(/ORK_GRAPH_FORMAT_UNSUPPORTED|format 4/);
    const oldPid = (() => {
      try {
        return (JSON.parse(readFileSync(join(home, 'service.json'), 'utf8')) as { pid?: number }).pid ?? null;
      } catch {
        return null;
      }
    })();
    if (oldPid !== null) daemonPids.add(oldPid);
    await old(['daemon', 'stop']);
    ok(await ork(['handover', 'route', '--import-id', import2, '--profile', 'htpc']), 'route again');
    const converted = ok(await ork(['handover', 'convert', '--import-id', import2, '--json']), 'convert again').json;
    expect(converted.state).toMatchObject({ written: true, replacedAbandoned: importId, selected: { graphId: graph2 } });
    expect(converted.retirement).toMatchObject({ handoverId: import2 });

    // The first attempt's resume, replayed now, is final: it touches nothing this attempt owns.
    const replay = ok(await ork(['handover', 'resume-original', '--import-id', importId, '--abandon', proofFile, '--json']), 'replayed resume').json;
    expect(replay).toMatchObject({ resumed: true, alreadyComplete: true });
    const status2 = ok(await ork(['handover', 'status', '--import-id', import2, '--json']), 'status again').json;
    expect(status2).toMatchObject({ phase: 'converted', dataBranch: { state: 'fenced' }, route: `remote ${server!.managed.serviceId}/${graph2}`, desktopMode: 'direct' });
    expect(status2.daemon).toContain(`retired by ${import2}`);
    refused(await ork(['daemon', 'start', '--json']), 'ORK_DAEMON_RETIRED', 'daemon start during the second attempt');

    // Neither the first attempt's evidence nor the released registration activates; the new attempt does.
    refused(await ork(['admin', 'graphs', 'activate-import', graph2, '--capture', capture2, '--fence', join(home, 'handover', importId, 'fence.json'), '--host-state', hostState, '--json']), 'ORK_IMPORT_MISMATCH', 'the first fence');
    refused(await ork(['admin', 'graphs', 'activate-import', graphId, '--capture', capture, '--fence', join(home, 'handover', importId, 'fence.json'), '--host-state', hostState, '--json']), 'ORK_OBJECT_CONFLICT', 'the released attempt');
    const activated = ok(await ork(['admin', 'graphs', 'activate-import', graph2, '--capture', capture2, '--fence', fence2, '--host-state', hostState, '--json']), 'activate the new attempt').json;
    expect(activated.registration).toMatchObject({ graphId: graph2, lifecycle: 'active' });
    const ls = ok(await ork(['--repo', plans, 'ls', '--json']), 'routed ls').json;
    expect(JSON.stringify(ls)).toContain('Written after resuming');
    expect(existsSync(join(home, 'daemon.sock'))).toBe(false);

    // Once active: never abandoned, released or resumed.
    refused(await ork(['admin', 'graphs', 'abandon-import', graph2, '--host-state', hostState, '--json']), 'ORK_HANDOVER_ACTIVE', 'abandon the active attempt');
    refused(await ork(['admin', 'graphs', 'release-abandoned', graph2, '--host-state', hostState, '--json']), 'ORK_HANDOVER_ACTIVE', 'release the active attempt');
    const forged = join(dir, 'forged-2.json');
    writeFileSync(forged, JSON.stringify({ ork: 'handover-abandon', v: 1, serviceId: server!.managed.serviceId, graphId: graph2, importId: import2, lifecycle: 'needs-recovery', activatedAt: null, abandonedAt: new Date().toISOString() }));
    refused(await ork(['handover', 'resume-original', '--import-id', import2, '--abandon', forged, '--json']), 'ORK_HANDOVER_ACTIVE', 'resume the active attempt');
    refused(await ork(['admin', 'graphs', 'import-history', 'acme/plans', '--capture', capture2, '--host-state', hostState, '--json']), 'ORK_DUPLICATE_REGISTRATION', 'a third attempt');
    const oldAfter = await old(['--repo', plans, 'ls']);
    expect(oldAfter.code).not.toBe(0);
    const pidAfter = (() => {
      try {
        return (JSON.parse(readFileSync(join(home, 'service.json'), 'utf8')) as { pid?: number }).pid ?? null;
      } catch {
        return null;
      }
    })();
    if (pidAfter !== null) daemonPids.add(pidAfter);
    await old(['daemon', 'stop']);
    transcript.push({ step: 'retry-after-abandon', at: new Date().toISOString(), release, imported: { graphId: graph2, importId: import2 }, converted: converted.state, replay, activated: { lifecycle: activated.registration.lifecycle, acceptedHead: activated.acceptedHead } });
  });
});
