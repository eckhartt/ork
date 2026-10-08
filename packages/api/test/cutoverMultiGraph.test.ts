import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localStatePath, serviceHostPath } from '@ork/core';
import { deviceStateRoot, openClientPersistence } from '@ork/core/client-persistence';
import { readConversionRecord } from '@ork/core/handover';
import { initializeManagedService } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import { bodyVersion } from '@ork/core/types';
import { forgetDrafts, legacyBuffers, markCaptured, noteEdit, observeBody, setDraftSaver } from '../../../app/src/editor/drafts.js';
import { captureLegacyDrafts } from '../../../app/src/handover/legacyCapture.js';
import { setCurrentRepo } from '../../../app/src/launch/repoScope.js';
import { RemoteGraphBridge } from '../../../app/src/remote/bridge.js';
import { startApiService, type ApiService, type IssuedKey } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';
import { FakeCredentials, ManualClock } from './publicationFixture.js';
import { peek } from './recoveryFixture.js';

/**
 * The combined all-graph cutover, rehearsed: several legacy graphs in ONE
 * laptop home move to the service in a single outage (CUTOVER.md, applied to
 * every graph of the home at once). The single-graph runbook converts device
 * state once per home and retires the home's daemon; this file proves the
 * order that makes one conversion cover every graph, and what happens when one
 * graph fails before or after a sibling activates.
 *
 * Each laptop home is made by the **real old supported build** (`main`
 * a7ed88c, `ORK_OLD_ARTIFACTS`): three graphs, sibling code worktrees of each
 * (one registration per repository, its last checkout an alias), a superseded
 * registration of one repository with its own older view, and a registration
 * whose repository and graph no longer exist. The cutover runs on the build
 * under test (`ORK_CLI_UNDER_TEST`) against one in-process service whose
 * GitHub is a FakeGitHub with two installations (a personal account and an
 * organisation), recovery checkpoints uploading over the file transport to
 * one shared private recovery repository with one branch per graph.
 *
 * - A: the exact sequence — capture and import each graph separately, fence
 *   and route each (and every alias), ONE conversion, then activate each.
 * - B: a failure before any activation — every graph is stopped safely and
 *   the original authority resumes; an unrouted alias and a second
 *   conversion are shown refusing or lost to historical state.
 * - C: partial activation — a sibling refused after the first activation is
 *   retried to activation; abandoning one after a sibling activated strands
 *   it (resume-original refuses).
 *
 * Everything is disposable: homes, repositories, local bare "GitHub" and
 * recovery remotes, a FakeGitHub, a TLS front on a random loopback port and
 * keys issued for this run. No real graph, home, key, remote, port or Mac.
 * Processes are stopped by their own commands or by exact PID.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const CLI = process.env.ORK_CLI_UNDER_TEST ?? join(import.meta.dirname, '..', '..', 'cli', 'dist', 'main.js');
const OLD = process.env.ORK_OLD_ARTIFACTS ?? null;
const ARTIFACT = process.env.ORK_HEADLESS_ARTIFACT ?? null;
const EVIDENCE = process.env.ORK_CUTOVER_EVIDENCE ?? null;
const OPENSSL = spawnSync('openssl', ['version']).status === 0;
const READY =
  process.platform === 'linux' && HOST !== null && GIT !== null && OPENSSL && existsSync(CLI) && OLD !== null && existsSync(join(OLD, 'cli', 'ork.mjs')) && existsSync(join(OLD, 'host', 'ork-service-host'));

const RECOVERY_REPO = { repositoryId: '2900', owner: 'owner', name: 'ork-recovery', private: true };
const PERSONAL = '7001';
const ORG = '7002';

let box = '';
let service: ApiService | null = null;
let front: ReturnType<typeof Bun.serve> | null = null;
let roots = { home: '', hostState: '' };
let origin = '';
let cert = '';
let remoteRoot = '';
let recoveryRemote = '';
let gh: FakeGitHub;
const children = new Set<ChildProcess>();
const daemonPids = new Set<number>();
const transcript: Array<Record<string, unknown>> = [];
const net = { upstream: '' };
/** Bare "GitHub" repositories by repository ID, read live by the FakeGitHub. */
const githubs = new Map<string, string>();

const sha = (path: string): string | null => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);
const step = (name: string, facts: Record<string, unknown>): void => {
  transcript.push({ step: name, at: new Date().toISOString(), ...facts });
};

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

const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'f@ork.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'f@ork.invalid' };
const git = (cwd: string, ...args: string[]): string => execFileSync(GIT!, args, { cwd, encoding: 'utf8', env: { ...process.env, ...gitEnv } }).trim();
const refOf = (bare: string, ref: string): string | null => {
  try {
    return execFileSync(GIT!, ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
};

function tabsAt(focus: string) {
  return {
    v: 2,
    tabs: [{ id: 'tab-1', focus, sel: focus, mode: null, viewport: { x: 4, y: 8, zoom: 1.25 }, filter: { statuses: [], types: [], needsMe: false, frontier: false, touchedWithin: null, text: '', neighbourhood: null } }],
    activeId: 'tab-1',
    mru: [],
  };
}

const ok = (r: Run, what: string): Run => {
  expect(r.code, `${what}: ${r.stdout}${r.stderr}`).toBe(0);
  return r;
};
const refused = (r: Run, code: string, what: string): Run => {
  expect(r.code, `${what} should refuse: ${r.stdout}${r.stderr}`).not.toBe(0);
  expect(`${r.stdout}${r.stderr}`, what).toContain(code);
  return r;
};
const errorCode = (r: Run): string | null => r.json?.error?.code ?? null;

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
    writeFileSync(join(EVIDENCE, `multigraph-${Date.now()}.json`), `${JSON.stringify(transcript, null, 2)}\n`);
  }
  if (box) rmSync(box, { recursive: true, force: true });
});

async function startService(): Promise<ApiService> {
  const credentials = new FakeCredentials(gh);
  // A strict provider, as GitHub is: an installation token reaches only that installation's repositories.
  const lenient = credentials.access.bind(credentials);
  credentials.access = async (repositoryId, installationId) => {
    const evidence = await gh.check(repositoryId, installationId);
    if (evidence.kind === 'granted' && evidence.grant.installationId !== installationId) return { kind: 'not-granted', reason: 'not-selected' };
    return lenient(repositoryId, installationId);
  };
  const started = await startApiService({
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: { name: 'ork-test-service', email: 'service@ork.invalid' },
    github: gh,
    reconcileIntervalMs: 0,
    http: { allowedOrigins: [origin] },
    publication: { transport: { scheme: 'file', root: remoteRoot }, credentials, clock: new ManualClock() },
    checkpoints: { scanMs: 0, barrierWaitMs: 2_000 },
  });
  expect(started.service, JSON.stringify(started.diagnosis.reasons)).not.toBeNull();
  net.upstream = started.service!.http.url;
  return started.service!;
}

beforeAll(async () => {
  if (!READY) return;
  box = realpathSync(mkdtempSync(join(tmpdir(), 'ork-cutover-multigraph-')));
  cert = join(box, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(box, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  front = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(box, 'key.pem'), 'utf8') },
    async fetch(req) {
      const url = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.set('host', new URL(net.upstream).host);
      const res = await fetch(`${net.upstream}${url.pathname}${url.search}`, { method: req.method, headers, body: req.method === 'GET' ? undefined : await req.arrayBuffer(), redirect: 'manual' });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    },
  });
  origin = `https://localhost:${front.port}`;
  roots = { home: join(box, 'server', 'home'), hostState: join(box, 'server', 'hs') };
  mkdirSync(roots.home, { recursive: true, mode: 0o700 });
  mkdirSync(roots.hostState, { recursive: true, mode: 0o700 });
  initializeManagedService(roots);
  remoteRoot = join(box, 'remotes');
  mkdirSync(remoteRoot);
  recoveryRemote = join(remoteRoot, `${RECOVERY_REPO.repositoryId}.git`);
  git(remoteRoot, 'init', '-q', '--bare', '--initial-branch=main', recoveryRemote);
  // The personal account holds the Ork and side-project repositories and the recovery repository; the organisation holds workgraph.
  gh = new FakeGitHub().install(PERSONAL).install(ORG).grant(PERSONAL, RECOVERY_REPO);
  service = await startService();
}, 120_000);

interface GraphSpec {
  key: string;
  repositoryId: string;
  owner: string;
  name: string;
  installation: string;
  recoveryRef: string;
  aliases: number;
  /** Whether the old build leaves a local-only commit GitHub does not have. */
  localAhead?: boolean;
  /** Alias numbers (1-based) made inside the main checkout, at `.claude/worktrees/wt<n>`, rather than beside it. */
  nested?: number[];
}

interface LaptopGraph extends GraphSpec {
  checkout: string;
  aliasPaths: string[];
  github: string;
  registration: string;
  root: string;
  child: string;
  capture: string;
  sourceHead: string;
  graphId: string;
  importId: string;
  fence: string;
}

interface Laptop {
  dir: string;
  home: string;
  env: Record<string, string>;
  graphs: Map<string, LaptopGraph>;
  old: (args: string[]) => Promise<Run>;
  ork: (args: string[]) => Promise<Run>;
  daemonPid: () => number | null;
  stopOld: () => Promise<void>;
  /** Extra registrations the old build left: a superseded one, a vanished repository. */
  extra: Record<string, string>;
  extraViews: Record<string, unknown>;
}

/** A laptop home made by the real old build: each graph, its sibling worktrees, views, open state and selection. */
async function makeLaptop(name: string, specs: GraphSpec[], options: { supersede?: string; vanished?: boolean; lastCheckoutAlias: string[]; selected: string }): Promise<Laptop> {
  const dir = join(box, name);
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'secret-tool'), `#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-laptop" ] && cat '${join(dir, 'key')}' && exit 0\nexit 1\n`);
  chmodSync(join(bin, 'secret-tool'), 0o755);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('ORK_')) env[k] = v;
  Object.assign(env, { ORK_HOME: home, ORK_GIT: GIT!, PATH: `${bin}:${dirname(GIT!)}:/usr/bin:/bin`, NODE_EXTRA_CA_CERTS: cert, ATC_SESSION_ID: '' });
  const old = (args: string[]) => run(join(OLD!, 'cli', 'ork.mjs'), args, env);
  const ork = (args: string[]) => run(CLI, args, env);
  const daemonPid = (): number | null => {
    try {
      const pid = (JSON.parse(readFileSync(join(home, 'service.json'), 'utf8')) as { pid?: number }).pid;
      return typeof pid === 'number' ? pid : null;
    } catch {
      return null;
    }
  };
  const stopOld = async () => {
    const pid = daemonPid();
    if (pid !== null) daemonPids.add(pid);
    await old(['daemon', 'stop']);
  };
  const graphs = new Map<string, LaptopGraph>();
  for (const spec of specs) {
    const checkout = join(dir, spec.key);
    const github = join(remoteRoot, `${spec.repositoryId}-github.git`);
    mkdirSync(checkout);
    git(checkout, 'init', '-q', '-b', 'main');
    writeFileSync(join(checkout, 'README.md'), `${spec.name} source\n`);
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '-q', '-m', 'source: initial');
    git(remoteRoot, 'init', '-q', '--bare', github);
    git(checkout, 'remote', 'add', 'origin', github);
    ok(await old(['--repo', checkout, 'init']), `old init ${spec.key}`);
    const root = ok(await old(['--repo', checkout, 'create', 'feature', `${spec.name} root`, '--json']), `old create ${spec.key}`).json.id as string;
    const child = ok(await old(['--repo', checkout, 'create', 'feature', `${spec.name} child`, '--parent', root, '--json']), `old create child ${spec.key}`).json.id as string;
    git(checkout, 'push', '-q', 'origin', 'orchestrator');
    if (spec.localAhead) ok(await old(['--repo', checkout, 'create', 'feature', `${spec.name} local only`, '--parent', root]), `old local-only ${spec.key}`);
    git(checkout, 'fetch', '-q', 'origin');
    const aliasPaths: string[] = [];
    for (let i = 1; i <= spec.aliases; i += 1) {
      const alias = spec.nested?.includes(i) ? join(checkout, '.claude', 'worktrees', `wt${i}`) : join(dir, `${spec.key}-wt${i}`);
      mkdirSync(dirname(alias), { recursive: true });
      git(checkout, 'worktree', 'add', '-q', '-b', `wt${i}`, alias);
      aliasPaths.push(realpathSync(alias));
    }
    githubs.set(spec.repositoryId, github);
    gh.grant(spec.installation, { repositoryId: spec.repositoryId, owner: spec.owner, name: spec.name, private: true }).serveRefs(spec.repositoryId, (ref) => refOf(github, ref));
    graphs.set(spec.key, { ...spec, checkout: realpathSync(checkout), aliasPaths, github, registration: '', root, child, capture: '', sourceHead: '', graphId: '', importId: '', fence: '' });
  }
  const extra: Record<string, string> = {};
  const extraViews: Record<string, unknown> = {};
  let vanished: string | null = null;
  if (options.vanished) {
    // A repository the old build registered and whose graph and checkout are gone: no local or remote graph.
    vanished = join(dir, 'integration-gone');
    mkdirSync(vanished);
    git(vanished, 'init', '-q', '-b', 'main');
    writeFileSync(join(vanished, 'README.md'), 'gone\n');
    git(vanished, 'add', '-A');
    git(vanished, 'commit', '-q', '-m', 'source');
    ok(await old(['--repo', vanished, 'init']), 'old init vanished');
  }

  // Device state, through the old daemon's own RPC.
  let sock = join(home, 'daemon.sock');
  let { build, pid } = await health(sock);
  daemonPids.add(pid);
  let session = (await rpc(sock, build, { op: 'session.open', args: [] })).result.session as string;
  const open = async (checkout: string) => {
    const r = await rpc(sock, build, { op: 'repo.open', args: [{ checkout }], session });
    expect(r.ok, `repo.open ${checkout}: ${JSON.stringify(r)}`).toBe(true);
    return r.result as { registration: { id: string; checkout: string }; handle: string };
  };
  const view = async (handle: string, value: unknown) => {
    const r = await rpc(sock, build, { op: 'view.write', args: [value], session, handle });
    expect(r.ok, JSON.stringify(r)).toBe(true);
  };
  if (vanished !== null) {
    const v = await open(vanished);
    extra.vanished = v.registration.id;
    extraViews.vanished = { presentation: { viewMode: 'tree' } };
    await view(v.handle, extraViews.vanished);
  }
  if (options.supersede !== undefined) {
    // The superseded incarnation's view: written first, older.
    const g = graphs.get(options.supersede)!;
    const o = await open(g.checkout);
    extra.superseded = o.registration.id;
    extraViews.superseded = { tabs: tabsAt(g.root), presentation: { viewMode: 'tree' } };
    await view(o.handle, extraViews.superseded);
    await stopOld();
    // The same path, a new incarnation of its common directory (as a re-clone or restore would leave it).
    execFileSync('mv', [join(g.checkout, '.git'), join(g.checkout, '.git-previous')]);
    execFileSync('cp', ['-a', join(g.checkout, '.git-previous'), join(g.checkout, '.git')]);
    rmSync(join(g.checkout, '.git-previous'), { recursive: true, force: true });
    ok(await old(['--repo', g.checkout, 'ls']), 'old ls after re-incarnation');
    sock = join(home, 'daemon.sock');
    ({ build, pid } = await health(sock));
    daemonPids.add(pid);
    session = (await rpc(sock, build, { op: 'session.open', args: [] })).result.session as string;
  }
  for (const g of graphs.values()) {
    const main = await open(g.checkout);
    let handle = main.handle;
    // Every sibling worktree is the same registration; the last one opened becomes its last checkout.
    for (const alias of g.aliasPaths) handle = (await open(alias)).handle;
    if (!options.lastCheckoutAlias.includes(g.key)) handle = (await open(g.checkout)).handle;
    g.registration = main.registration.id;
    await view(handle, { tabs: tabsAt(g.child), presentation: { viewMode: 'nested', showArchived: true } });
  }
  if (options.supersede !== undefined) expect(graphs.get(options.supersede)!.registration).not.toBe(extra.superseded);
  const openIds = [...[...graphs.values()].map((g) => g.registration), ...(extra.vanished === undefined ? [] : [extra.vanished])];
  const patched = await rpc(sock, build, {
    op: 'state.patch',
    args: [{ open: openIds.map((id) => ({ kind: 'registration', id })), selected: { kind: 'registration', id: graphs.get(options.selected)!.registration }, preferences: { panelWidth: 480, activityOpen: true } }],
    session,
  });
  expect(patched.ok, JSON.stringify(patched)).toBe(true);
  await stopOld();
  expect(daemonPid() === null || !existsSync(join(home, 'daemon.sock'))).toBe(true);
  if (vanished !== null) rmSync(vanished, { recursive: true, force: true });

  const issued = (await adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: `laptop-${name}`, tier: 'read-write' })) as IssuedKey;
  writeFileSync(join(dir, 'key'), issued.token, { mode: 0o600 });
  ok(await ork(['remote', 'profile', 'add', 'htpc', '--origin', origin, '--service-id', service!.managed.serviceId, '--credential', 'fixture-laptop']), 'profile');
  step(`${name}-made-by-old-build`, {
    graphs: [...graphs.values()].map((g) => ({ key: g.key, registration: g.registration, aliases: g.aliasPaths.length, repository: `${g.owner}/${g.name}`, installation: g.installation })),
    extra,
  });
  return { dir, home, env, graphs, old, ork, daemonPid, stopOld, extra, extraViews };
}

/** Capture and import one graph separately, inactive, with its own branch in the shared recovery repository. */
async function captureAndImport(l: Laptop, g: LaptopGraph): Promise<void> {
  g.capture = join(l.dir, `capture-${g.key}`);
  const captured = ok(await l.ork(['handover', 'capture', '--checkout', g.checkout, '--out', g.capture, '--json']), `capture ${g.key}`).json;
  g.sourceHead = captured.source.head;
  const imported = ok(
    await l.ork([
      'admin', 'graphs', 'import-history', `${g.owner}/${g.name}`, '--capture', g.capture, '--host-state', roots.hostState,
      '--recovery-repository', `${RECOVERY_REPO.owner}/${RECOVERY_REPO.name}`, '--recovery-ref', g.recoveryRef, '--json',
    ]),
    `import ${g.key}`,
  ).json;
  expect(imported.registration).toMatchObject({ lifecycle: 'verified', activatedAt: null });
  g.graphId = imported.registration.graphId;
  g.importId = imported.registration.importId;
}

async function fenceAndRoute(l: Laptop, g: LaptopGraph, routeAliases: boolean): Promise<void> {
  g.fence = join(l.dir, `fence-${g.key}.json`);
  ok(await l.ork(['handover', 'fence', '--checkout', g.checkout, '--capture', g.capture, '--service-id', service!.managed.serviceId, '--graph-id', g.graphId, '--import-id', g.importId, '--out', g.fence, '--json']), `fence ${g.key}`);
  ok(await l.ork(['handover', 'route', '--import-id', g.importId, '--profile', 'htpc', '--json']), `route ${g.key}`);
  if (routeAliases) for (const alias of g.aliasPaths) ok(await l.ork(['remote', 'associate', '--profile', 'htpc', '--graph-id', g.graphId, '--checkout', alias, '--pending-activation', '--json']), `associate ${alias}`);
}

const activate = (l: Laptop, g: LaptopGraph, fence = g.fence) => l.ork(['admin', 'graphs', 'activate-import', g.graphId, '--capture', g.capture, '--fence', fence, '--host-state', roots.hostState, '--json']);
const lifecycles = async (l: Laptop): Promise<Record<string, string>> => {
  const listed = ok(await l.ork(['admin', 'graphs', 'list', '--host-state', roots.hostState, '--json']), 'graphs list').json.graphs as Array<{ graphId: string; lifecycle: string }>;
  return Object.fromEntries([...l.graphs.values()].map((g) => [g.key, listed.find((x) => x.graphId === g.graphId)?.lifecycle ?? 'absent']));
};
const store = (l: Laptop) => openClientPersistence(deviceStateRoot(l.home));
const githubMoves = (g: LaptopGraph): string => {
  // Someone writes the graph's data branch on GitHub during the outage: GitHub now holds a commit the capture lacks.
  const work = mkdtempSync(join(box, 'moved-'));
  git(work, 'clone', '-q', '--branch', 'orchestrator', g.github, 'w');
  git(join(work, 'w'), 'commit', '-q', '--allow-empty', '-m', 'written elsewhere during the outage');
  git(join(work, 'w'), 'push', '-q', 'origin', 'orchestrator');
  return refOf(g.github, 'refs/heads/orchestrator')!;
};

describe.skipIf(!READY)('A: one home, three graphs, one outage — import each, fence and route each with every alias, ONE conversion, activate each', () => {
  let l: Laptop;
  const typed = new Map<string, string>();
  let originalDb: { main: string | null; wal: string | null } = { main: null, wal: null };

  beforeAll(async () => {
    l = await makeLaptop(
      'a',
      [
        { key: 'ork', repositoryId: '2001', owner: 'owner', name: 'ork-private', installation: PERSONAL, recoveryRef: 'refs/heads/ork-private', aliases: 2, localAhead: true },
        { key: 'workgraph', repositoryId: '2002', owner: 'tforg', name: 'workgraph', installation: ORG, recoveryRef: 'refs/heads/workgraph', aliases: 3 },
        { key: 'hunt', repositoryId: '2003', owner: 'owner', name: 'side-project', installation: PERSONAL, recoveryRef: 'refs/heads/side-project', aliases: 1 },
      ],
      { supersede: 'hunt', vanished: true, lastCheckoutAlias: ['ork', 'workgraph'], selected: 'workgraph' },
    );
  }, 240_000);

  it("the old window flushes every graph's drafts — including one typed in a sibling worktree — then the daemon stops and each graph is captured", async () => {
    ok(await l.ork(['handover', 'prepare-drafts']), 'prepare-drafts');
    setDraftSaver(() => Promise.reject(Object.assign(new Error('the ork service is not reachable'), { code: 'ORK_UNAVAILABLE' })));
    const checkouts = new Map<string, string>();
    for (const g of l.graphs.values()) {
      setCurrentRepo(g.registration);
      const text = `Typed in the old window for ${g.name}; never reached the daemon.`;
      typed.set(g.key, text);
      observeBody(g.root, '', bodyVersion(''));
      noteEdit(g.root, () => text);
      // The window holds each registration at the checkout it opened: an alias for ork and hunt.
      checkouts.set(g.registration, g.key === 'workgraph' ? g.checkout : g.aliasPaths[0]!);
    }
    setCurrentRepo(null);
    const bridge = new RemoteGraphBridge(
      (request) =>
        new Promise((resolve, reject) => {
          const child = execFile(process.execPath, [CLI, 'remote-graph', 'bridge'], { env: l.env }, (_err, stdout) => {
            children.delete(child);
            const answer = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as { ok?: boolean; result?: unknown; error?: unknown };
            if (answer.ok === true) resolve(answer.result);
            else reject(answer.error);
          });
          children.add(child);
          child.stdin!.end(`${JSON.stringify(request)}\n`);
        }),
    );
    const report = await captureLegacyDrafts({ bridge, buffers: legacyBuffers, checkoutOf: (r) => checkouts.get(r) ?? null, markCaptured, captureId: () => 'multigraph-capture' });
    expect(report).toEqual({ prepared: true, captured: 3, failed: [] });
    for (const g of l.graphs.values()) forgetDrafts(g.registration);
    setDraftSaver(null);
    const listed = ok(await l.ork(['handover', 'drafts', '--json']), 'handover drafts').json.drafts as Array<{ draft: { checkout: string; nodeId: string; text: string } }>;
    expect(listed.map((d) => d.draft.checkout).sort()).toEqual([...checkouts.values()].sort());

    expect(existsSync(join(l.home, 'daemon.sock'))).toBe(false);
    originalDb = { main: sha(localStatePath(l.home)), wal: sha(`${localStatePath(l.home)}-wal`) };
    for (const g of l.graphs.values()) {
      g.capture = join(l.dir, `capture-${g.key}`);
      const r = ok(await l.ork(['handover', 'capture', '--checkout', g.checkout, '--out', g.capture, '--json']), `capture ${g.key}`).json;
      expect(r.source).toMatchObject({ branch: 'orchestrator', graphFormat: 3 });
      g.sourceHead = r.source.head;
      if (g.localAhead) expect(r.github).toMatchObject({ relation: 'local-ahead', localOnlyCommits: 1 });
    }
    step('a-drafts-flushed-and-captured', { drafts: listed.length, captures: [...l.graphs.values()].map((g) => ({ key: g.key, head: g.sourceHead })), originalDb });
  }, 240_000);

  it('imports each graph separately into inactive staging, each with its own branch in ONE shared recovery repository — workgraph through its organisation installation, its recovery through the personal one', async () => {
    for (const g of l.graphs.values()) {
      const imported = ok(
        await l.ork([
          'admin', 'graphs', 'import-history', `${g.owner}/${g.name}`, '--capture', g.capture, '--host-state', roots.hostState,
          '--recovery-repository', `${RECOVERY_REPO.owner}/${RECOVERY_REPO.name}`, '--recovery-ref', g.recoveryRef, '--json',
        ]),
        `import ${g.key}`,
      ).json;
      expect(imported.registration).toMatchObject({ lifecycle: 'verified', activatedAt: null });
      expect(imported.inactive.activated).toBe(false);
      g.graphId = imported.registration.graphId;
      g.importId = imported.registration.importId;
    }
    expect(new Set([...l.graphs.values()].map((g) => g.graphId)).size).toBe(3);
    expect(await lifecycles(l)).toEqual({ ork: 'verified', workgraph: 'verified', hunt: 'verified' });
    const stored = Object.fromEntries(
      [...l.graphs.values()].map((g) => [
        g.key,
        peek(roots, (db) => db.query('select installation_id as g, recovery_repository_id as rr, recovery_installation_id as r, recovery_ref as ref from graph_registration where graph_id = ?').get(g.graphId)),
      ]),
    );
    expect(stored).toEqual({
      ork: { g: PERSONAL, rr: RECOVERY_REPO.repositoryId, r: PERSONAL, ref: 'refs/heads/ork-private' },
      workgraph: { g: ORG, rr: RECOVERY_REPO.repositoryId, r: PERSONAL, ref: 'refs/heads/workgraph' },
      hunt: { g: PERSONAL, rr: RECOVERY_REPO.repositoryId, r: PERSONAL, ref: 'refs/heads/side-project' },
    });
    step('a-imported', { graphs: [...l.graphs.values()].map((g) => ({ key: g.key, graphId: g.graphId, importId: g.importId })), stored });
  }, 120_000);

  it('fences and routes each graph, and associates every sibling worktree pending activation: every checkout answers unavailable, nothing local starts', async () => {
    for (const g of l.graphs.values()) await fenceAndRoute(l, g, true);
    for (const g of l.graphs.values()) {
      for (const checkout of [g.checkout, ...g.aliasPaths]) refused(await l.ork(['--repo', checkout, 'ls', '--json']), 'ORK_UNAVAILABLE', `routed ${checkout} before activation`);
      const status = ok(await l.ork(['handover', 'status', '--import-id', g.importId, '--json']), 'status').json;
      expect(status).toMatchObject({ phase: 'routed', dataBranch: { state: 'fenced' }, route: `remote ${service!.managed.serviceId}/${g.graphId}`, daemon: 'not-retired' });
    }
    expect(existsSync(join(l.home, 'daemon.sock'))).toBe(false);
    step('a-fenced-routed', { associations: [...l.graphs.values()].reduce((n, g) => n + 1 + g.aliasPaths.length, 0) });
  }, 120_000);

  it('ONE conversion maps every graph: open set, selection, a view and the flushed draft of each; the superseded and vanished registrations stay unavailable history; the database is untouched', async () => {
    const owner = l.graphs.get('ork')!;
    const r = ok(await l.ork(['handover', 'convert', '--import-id', owner.importId, '--json']), 'convert').json;
    expect({ main: sha(localStatePath(l.home)), wal: sha(`${localStatePath(l.home)}-wal`) }).toEqual(originalDb);
    expect(r.state).toMatchObject({ open: 3, written: true, selected: { serviceId: service!.managed.serviceId, graphId: l.graphs.get('workgraph')!.graphId } });
    expect(r.views).toEqual({ written: 3, kept: 0 });
    expect(r.drafts).toMatchObject({ converted: 3, unavailable: 0 });
    expect(r.historical).toMatchObject({ registrations: 1, open: 1, views: 2 });
    expect(r.retirement).toMatchObject({ handoverId: owner.importId });

    const s = store(l);
    const plan = readConversionRecord(s, owner.importId)!.plan;
    const hunt = l.graphs.get('hunt')!;
    expect(plan.mapped.map((m) => m.registrationId).sort()).toEqual([...[...l.graphs.values()].map((g) => g.registration), l.extra.superseded!].sort());
    expect(plan.historical.registrations).toEqual([expect.objectContaining({ registrationId: l.extra.vanished, reason: 'unmapped' })]);
    // Two registrations of side-project map to the one graph: the first in registration-ID order wins, the other is kept verbatim.
    const huntViews = [hunt.registration, l.extra.superseded!].sort();
    const huntWinner = plan.views.find((v) => v.ref.graphId === hunt.graphId)!.registrationId;
    expect(huntWinner).toBe(huntViews[0]);
    const kept = plan.historical.views.find((v) => v.reason === 'duplicate-graph')!;
    expect(kept.registrationId).toBe(huntViews[1]);
    const keptView = kept.registrationId === l.extra.superseded ? l.extraViews.superseded : { tabs: tabsAt(hunt.child), presentation: { viewMode: 'nested', showArchived: true } };
    expect(JSON.parse(JSON.stringify({ tabs: kept.tabs, presentation: kept.presentation }))).toMatchObject(keptView as object);
    expect(plan.historical.views.find((v) => v.registrationId === l.extra.vanished)).toBeDefined();

    for (const g of l.graphs.values()) {
      const v = s.readView({ serviceId: service!.managed.serviceId, graphId: g.graphId });
      expect(v.revision, g.key).toBeGreaterThan(0);
      if (g !== hunt || huntWinner === hunt.registration) expect(JSON.stringify(v.view)).toContain(g.child);
    }
    const draftsOn = plan.drafts.map((d) => ({ graphId: d.key.graphId, checkout: d.legacy.checkout }));
    expect(draftsOn).toEqual(expect.arrayContaining([...l.graphs.values()].map((g) => ({ graphId: g.graphId, checkout: g.key === 'workgraph' ? g.checkout : g.aliasPaths[0] }))));

    // One home, one retirement: the other handovers stay routed, unconverted, under the owner's retirement.
    for (const g of l.graphs.values()) {
      const status = ok(await l.ork(['handover', 'status', '--import-id', g.importId, '--json']), 'status').json;
      expect(status).toMatchObject({ phase: g === owner ? 'converted' : 'routed', dataBranch: { state: 'fenced' }, desktopMode: 'direct' });
      expect(status.daemon).toContain(`retired by ${owner.importId}`);
      expect(status.conversion === null).toBe(g !== owner);
    }
    // A rerun of the one conversion is the same conversion.
    const again = ok(await l.ork(['handover', 'convert', '--import-id', owner.importId, '--json']), 'convert again').json;
    expect(again.digest).toBe(r.digest);
    refused(await l.ork(['daemon', 'start', '--json']), 'ORK_DAEMON_RETIRED', 'daemon start');
    step('a-converted-once', { report: r, huntViewWinner: huntWinner === hunt.registration ? 'live-registration' : 'superseded-registration', mapped: plan.mapped.length, historical: r.historical });
  }, 120_000);

  it("activates per graph, each on its own capture and fence only: a sibling's fence refuses; one active graph is served while its siblings stay staging", async () => {
    const [ork, workgraph, hunt] = ['ork', 'workgraph', 'hunt'].map((k) => l.graphs.get(k)!) as [LaptopGraph, LaptopGraph, LaptopGraph];
    const wrong = refused(await activate(l, workgraph, ork.fence), 'ORK_IMPORT_MISMATCH', "workgraph on ork's fence");
    expect(await lifecycles(l)).toEqual({ ork: 'verified', workgraph: 'verified', hunt: 'verified' });
    const first = ok(await activate(l, ork), 'activate ork').json;
    expect(first.registration).toMatchObject({ graphId: ork.graphId, lifecycle: 'active' });
    ok(await l.ork(['--repo', ork.aliasPaths[1]!, 'ls', '--json']), 'ork alias after its activation');
    refused(await l.ork(['--repo', workgraph.checkout, 'ls', '--json']), 'ORK_UNAVAILABLE', 'workgraph while still staging');
    ok(await activate(l, workgraph), 'activate workgraph');
    ok(await activate(l, hunt), 'activate hunt');
    expect(await lifecycles(l)).toEqual({ ork: 'active', workgraph: 'active', hunt: 'active' });
    // A second activation of an active graph changes nothing.
    const repeat = await activate(l, ork);
    step('a-activated', { siblingFence: errorCode(wrong), repeatActivation: { code: repeat.code, error: errorCode(repeat) } });
  }, 120_000);

  it('every checkout and alias reads its own graph directly from the service with the one laptop key; nothing local is elected', async () => {
    const graphs = ok(await l.ork(['remote', 'graphs', 'htpc', '--json']), 'remote graphs').json;
    for (const g of l.graphs.values()) {
      expect(JSON.stringify(graphs)).toContain(g.graphId);
      for (const checkout of [g.checkout, ...g.aliasPaths]) {
        const ls = JSON.stringify(ok(await l.ork(['--repo', checkout, 'ls', '--all', '--json']), `ls ${checkout}`).json);
        expect(ls).toContain(`${g.name} root`);
        for (const other of l.graphs.values()) if (other !== g) expect(ls).not.toContain(`${other.name} root`);
      }
    }
    expect(JSON.stringify(ok(await l.ork(['--repo', l.graphs.get('ork')!.checkout, 'ls', l.graphs.get('ork')!.root, '--json']), 'ork children').json)).toContain('ork-private local only');
    expect(existsSync(join(l.home, 'daemon.sock'))).toBe(false);
    step('a-served', { graphs: graphs.graphs?.map((g: { graphId: string; availability: string }) => ({ graphId: g.graphId, availability: g.availability })) ?? graphs });
  }, 120_000);

  it("reconciles each graph's converted draft explicitly — held under the new generation, never restamped — through the checkout it was typed in", async () => {
    for (const g of l.graphs.values()) {
      const at = g.key === 'workgraph' ? g.checkout : g.aliasPaths[0]!;
      const first = await l.ork(['--repo', at, 'remote', 'draft', 'sync', g.root, '--json']);
      expect(`${first.stdout}${first.stderr}`, g.key).toMatch(/generation/);
      expect(JSON.stringify(ok(await l.ork(['--repo', at, 'remote', 'draft', 'show', g.root, '--json']), 'draft show').json)).toContain(typed.get(g.key)!);
      ok(await l.ork(['--repo', at, 'remote', 'draft', 'rebase', g.root, '--text', typed.get(g.key)!, '--json']), `rebase ${g.key}`);
      ok(await l.ork(['--repo', at, 'remote', 'draft', 'sync', g.root, '--json']), `sync ${g.key}`);
      expect(ok(await l.ork(['--repo', g.checkout, 'body', g.root, '--json']), 'body').json.body).toBe(typed.get(g.key));
    }
    step('a-drafts-reconciled', { graphs: [...l.graphs.keys()] });
  }, 120_000);

  it('each graph checkpoints to its own branch of the shared recovery repository, covering its activated head before the outage is declared over', async () => {
    const covered: Record<string, unknown> = {};
    for (const g of l.graphs.values()) {
      ok(await l.ork(['--repo', g.checkout, 'sync', '--json']), `sync ${g.key}`);
      await service!.checkpointer.settled();
      for (let i = 0; i < 4 && service!.checkpointer.status(g.graphId).state !== 'covered'; i += 1) {
        await service!.checkpointer.runNow();
        await service!.checkpointer.settled();
      }
      const s = service!.checkpointer.status(g.graphId);
      expect(s, `${g.key}: ${JSON.stringify(s)}`).toMatchObject({ state: 'covered', upToDate: true });
      expect(s.lastRecoverable!.revision).toBe(service!.managed.diagnosis().graphs[g.graphId]!.acceptedHead);
      expect(refOf(recoveryRemote, g.recoveryRef)).toBe(s.lastRecoverable!.manifestCommit);
      covered[g.key] = { ref: g.recoveryRef, manifest: s.lastRecoverable!.manifestCommit, revision: s.lastRecoverable!.revision };
    }
    step('a-recovery-covered', { covered });
  }, 180_000);
});

describe.skipIf(!READY)('B: a failure before any activation stops every graph safely, and the original authority resumes', () => {
  let l: Laptop;
  let ownerConversion = '';

  beforeAll(async () => {
    l = await makeLaptop(
      'b',
      [
        { key: 'ork', repositoryId: '2011', owner: 'owner', name: 'ork-b', installation: PERSONAL, recoveryRef: 'refs/heads/ork-b', aliases: 1 },
        { key: 'workgraph', repositoryId: '2012', owner: 'tforg', name: 'workgraph-b', installation: ORG, recoveryRef: 'refs/heads/workgraph-b', aliases: 1 },
        { key: 'hunt', repositoryId: '2013', owner: 'owner', name: 'hunt-b', installation: PERSONAL, recoveryRef: 'refs/heads/hunt-b', aliases: 0 },
      ],
      { lastCheckoutAlias: ['workgraph'], selected: 'ork' },
    );
    for (const g of l.graphs.values()) await captureAndImport(l, g);
    // workgraph's last checkout is its sibling worktree, and that alias is NOT routed before the conversion.
    for (const g of l.graphs.values()) await fenceAndRoute(l, g, false);
  }, 300_000);

  it('an alias left unrouted at conversion loses its mapping for good: the registration, view and open entry become unavailable history, and the conversion cannot be rerun to pick it up', async () => {
    const owner = l.graphs.get('ork')!;
    const workgraph = l.graphs.get('workgraph')!;
    const r = ok(await l.ork(['handover', 'convert', '--import-id', owner.importId, '--json']), 'convert').json;
    ownerConversion = r.digest;
    expect(r.state).toMatchObject({ open: 2 });
    const plan = readConversionRecord(store(l), owner.importId)!.plan;
    expect(plan.historical.registrations).toEqual([expect.objectContaining({ registrationId: workgraph.registration, checkout: workgraph.aliasPaths[0], reason: 'unmapped' })]);
    expect(plan.historical.views.map((v) => v.registrationId)).toContain(workgraph.registration);
    refused(await l.ork(['--repo', workgraph.aliasPaths[0]!, 'ls', '--json']), 'ORK_DAEMON_RETIRED', 'the unrouted alias');
    // Routed late, the alias reaches the graph; but the conversion's plan would now differ, and it is never converted twice.
    ok(await l.ork(['remote', 'associate', '--profile', 'htpc', '--graph-id', workgraph.graphId, '--checkout', workgraph.aliasPaths[0]!, '--pending-activation', '--json']), 'late associate');
    refused(await l.ork(['--repo', workgraph.aliasPaths[0]!, 'ls', '--json']), 'ORK_UNAVAILABLE', 'the late-routed alias');
    const rerun = refused(await l.ork(['handover', 'convert', '--import-id', owner.importId, '--json']), 'ORK_HANDOVER_CONVERTED', 'convert after a late route');
    step('b-unrouted-alias', { historical: r.historical, rerun: errorCode(rerun) });
  }, 120_000);

  it("a second conversion under another graph's import refuses: the home is already retired by the first", async () => {
    const workgraph = l.graphs.get('workgraph')!;
    const s = store(l);
    const before = { state: sha(join(deviceStateRoot(l.home), 'state.json')), retired: sha(join(l.home, 'daemon-retired.json')) };
    const second = await l.ork(['handover', 'convert', '--import-id', workgraph.importId, '--json']);
    expect(second.code).not.toBe(0);
    expect({ state: sha(join(deviceStateRoot(l.home), 'state.json')), retired: sha(join(l.home, 'daemon-retired.json')) }).toEqual(before);
    const status = ok(await l.ork(['handover', 'status', '--import-id', workgraph.importId, '--json']), 'status').json;
    expect(status.phase).toBe('routed');
    const leftover = readConversionRecord(s, workgraph.importId);
    step('b-second-conversion', { code: errorCode(second), message: second.json?.error?.message ?? second.stderr.trim(), workgraphConversionRecordLeft: leftover === null ? null : leftover.status, ownerConversion });
  }, 60_000);

  it('one graph refuses activation (GitHub moved during the outage): it changes nothing, and no graph is active', async () => {
    const hunt = l.graphs.get('hunt')!;
    const moved = githubMoves(hunt);
    const r = await activate(l, hunt);
    expect(r.code).not.toBe(0);
    expect(await lifecycles(l)).toEqual({ ork: 'verified', workgraph: 'verified', hunt: 'verified' });
    step('b-activation-refused', { code: errorCode(r), message: r.json?.error?.message ?? null, githubHead: moved, capturedHead: hunt.sourceHead });
  }, 60_000);

  it('safe stop: abandon every import; resume the conversion owner first (a sibling first refuses, then completes); every checkout returns to the old build', async () => {
    const owner = l.graphs.get('ork')!;
    const proofs = new Map<string, string>();
    for (const g of l.graphs.values()) {
      const out = join(l.dir, `abandon-${g.key}.json`);
      ok(await l.ork(['admin', 'graphs', 'abandon-import', g.graphId, '--host-state', roots.hostState, '--reason', 'rehearsal: safe stop before any activation', '--out', out, '--json']), `abandon ${g.key}`);
      proofs.set(g.key, out);
    }
    const workgraph = l.graphs.get('workgraph')!;
    const early = await l.ork(['handover', 'resume-original', '--import-id', workgraph.importId, '--abandon', proofs.get('workgraph')!, '--json']);
    expect(early.code).not.toBe(0);
    const earlyStatus = ok(await l.ork(['handover', 'status', '--import-id', workgraph.importId, '--json']), 'status').json;
    const resumed: Record<string, unknown> = {};
    for (const key of ['ork', 'workgraph', 'hunt']) {
      const g = l.graphs.get(key)!;
      const r = ok(await l.ork(['handover', 'resume-original', '--import-id', g.importId, '--abandon', proofs.get(key)!, '--json']), `resume ${key}`).json;
      expect(r).toMatchObject({ resumed: true, dataBranch: g.sourceHead });
      expect(r.retirementLifted).toBe(g === owner);
      resumed[key] = { routeRemoved: r.routeRemoved, retirementLifted: r.retirementLifted };
    }
    for (const g of l.graphs.values()) {
      const status = ok(await l.ork(['handover', 'status', '--import-id', g.importId, '--json']), 'status').json;
      expect(status).toMatchObject({ phase: 'resumed-original', dataBranch: { state: 'source-head', head: g.sourceHead }, route: 'local', daemon: 'not-retired', desktopMode: 'legacy' });
      ok(await l.old(['--repo', g.checkout, 'create', 'feature', `${g.name} written after the safe stop`]), `old writes ${g.key}`);
    }
    // The alias associated by hand is not the handover's: it still routes to the abandoned graph.
    const alias = await l.ork(['--repo', workgraph.aliasPaths[0]!, 'ls', '--json']);
    const oldAlias = await l.old(['--repo', workgraph.aliasPaths[0]!, 'ls', '--json']);
    await l.stopOld();
    for (const g of l.graphs.values()) refused(await activate(l, g), 'ORK_OBJECT_CONFLICT', `activate ${g.key} after abandon`);
    step('b-safe-stop', {
      siblingFirst: { code: errorCode(early), message: early.json?.error?.message ?? null, statusAfter: { phase: earlyStatus.phase, dataBranch: earlyStatus.dataBranch, route: earlyStatus.route, daemon: earlyStatus.daemon } },
      resumed,
      manualAliasAfterResume: { compatible: alias.code === 0 ? 'served' : errorCode(alias), oldBuild: oldAlias.code === 0 ? 'served' : `exit ${oldAlias.code}` },
    });
  }, 180_000);
});

describe.skipIf(!READY)('C: partial activation — retry a refused sibling; never abandon one once a sibling is active', () => {
  let l: Laptop;

  beforeAll(async () => {
    l = await makeLaptop(
      'c',
      [
        { key: 'ork', repositoryId: '2021', owner: 'owner', name: 'ork-c', installation: PERSONAL, recoveryRef: 'refs/heads/ork-c', aliases: 1 },
        { key: 'workgraph', repositoryId: '2022', owner: 'tforg', name: 'workgraph-c', installation: ORG, recoveryRef: 'refs/heads/workgraph-c', aliases: 1 },
        { key: 'hunt', repositoryId: '2023', owner: 'owner', name: 'hunt-c', installation: PERSONAL, recoveryRef: 'refs/heads/hunt-c', aliases: 1 },
        { key: 'spare', repositoryId: '2024', owner: 'owner', name: 'spare-c', installation: PERSONAL, recoveryRef: 'refs/heads/spare-c', aliases: 0 },
      ],
      { lastCheckoutAlias: [], selected: 'ork' },
    );
    for (const g of l.graphs.values()) await captureAndImport(l, g);
    for (const g of l.graphs.values()) await fenceAndRoute(l, g, true);
    ok(await l.ork(['handover', 'convert', '--import-id', l.graphs.get('ork')!.importId, '--json']), 'convert');
  }, 300_000);

  it('a sibling refused after the first activation (organisation App access withdrawn) is suspended but keeps its verified import; access restored, an explicit reconnect, then the same activation succeeds', async () => {
    const ork = l.graphs.get('ork')!;
    const workgraph = l.graphs.get('workgraph')!;
    ok(await activate(l, ork), 'activate ork');
    gh.revoke(ORG, workgraph.repositoryId);
    const r = await activate(l, workgraph);
    expect(r.code).not.toBe(0);
    expect(await lifecycles(l)).toMatchObject({ ork: 'active', workgraph: 'verified' });
    ok(await l.ork(['--repo', ork.checkout, 'ls', '--json']), 'ork served meanwhile');
    refused(await l.ork(['--repo', workgraph.checkout, 'ls', '--json']), 'ORK_GRAPH_SUSPENDED', 'workgraph while refused');
    gh.grant(ORG, { repositoryId: workgraph.repositoryId, owner: workgraph.owner, name: workgraph.name, private: true });
    // Positive evidence never reopens a suspension by itself: the retry refuses until the administrator reconnects.
    const retry = refused(await activate(l, workgraph), 'ORK_GRAPH_SUSPENDED', 'activate workgraph while suspended');
    const reconnected = ok(await l.ork(['admin', 'graphs', 'reconnect', workgraph.graphId, '--host-state', roots.hostState, '--json']), 'reconnect workgraph').json;
    expect(await lifecycles(l)).toMatchObject({ workgraph: 'verified' });
    ok(await activate(l, workgraph), 'activate workgraph after reconnect');
    ok(await l.ork(['--repo', workgraph.aliasPaths[0]!, 'ls', '--json']), 'workgraph alias served');
    step('c-retry-access', { refused: errorCode(r), message: r.json?.error?.message ?? null, retryBeforeReconnect: errorCode(retry), reconnected: reconnected.registration ?? reconnected });
  }, 120_000);

  it('a sibling refused because GitHub moved stays verified; once GitHub holds nothing the capture lacks, the same activation succeeds', async () => {
    const hunt = l.graphs.get('hunt')!;
    const moved = githubMoves(hunt);
    const r = await activate(l, hunt);
    expect(r.code).not.toBe(0);
    expect((await lifecycles(l)).hunt).toBe('verified');
    // The foreign commit is taken off GitHub's data branch again (an owner decision, outside Ork).
    git(dirname(hunt.github), '--git-dir', hunt.github, 'update-ref', 'refs/heads/orchestrator', hunt.sourceHead, moved);
    ok(await activate(l, hunt), 'activate hunt after GitHub is back at the captured head');
    step('c-retry-github', { refused: errorCode(r), message: r.json?.error?.message ?? null });
  }, 120_000);

  it('abandoning a graph after a sibling activated strands it: resume-original refuses (the home is retired by the active sibling), nothing serves it and no new attempt can fence', async () => {
    const spare = l.graphs.get('spare')!;
    const out = join(l.dir, 'abandon-spare.json');
    ok(await l.ork(['admin', 'graphs', 'abandon-import', spare.graphId, '--host-state', roots.hostState, '--reason', 'rehearsal: abandoned after a sibling activated', '--out', out, '--json']), 'abandon spare');
    const resume = await l.ork(['handover', 'resume-original', '--import-id', spare.importId, '--abandon', out, '--json']);
    expect(resume.code).not.toBe(0);
    const again = await l.ork(['handover', 'resume-original', '--import-id', spare.importId, '--abandon', out, '--json']);
    expect(again.code).not.toBe(0);
    const status = ok(await l.ork(['handover', 'status', '--import-id', spare.importId, '--json']), 'status').json;
    const ls = await l.ork(['--repo', spare.checkout, 'ls', '--json']);
    expect(ls.code).not.toBe(0);
    refused(await l.ork(['daemon', 'start', '--json']), 'ORK_DAEMON_RETIRED', 'daemon start');
    // Its history is kept: the capture and the source recovery ref.
    expect(existsSync(join(spare.capture, 'history.bundle'))).toBe(true);
    expect(git(spare.checkout, 'rev-parse', `refs/ork-handover/${spare.importId}/source`)).toBe(spare.sourceHead);
    // The documented next attempt cannot get past the incomplete resume.
    ok(await l.ork(['admin', 'graphs', 'release-abandoned', spare.graphId, '--host-state', roots.hostState, '--reason', 'rehearsal: another attempt', '--json']), 'release');
    const capture2 = join(l.dir, 'capture-spare-2');
    const recaptured = await l.ork(['handover', 'capture', '--checkout', spare.checkout, '--out', capture2, '--json']);
    let refence: Run | null = null;
    if (recaptured.code === 0) {
      const imported = ok(await l.ork(['admin', 'graphs', 'import-history', `${spare.owner}/${spare.name}`, '--capture', capture2, '--host-state', roots.hostState, '--json']), 'import again').json;
      refence = await l.ork(['handover', 'fence', '--checkout', spare.checkout, '--capture', capture2, '--service-id', service!.managed.serviceId, '--graph-id', imported.registration.graphId, '--import-id', imported.registration.importId, '--json']);
      expect(refence.code).not.toBe(0);
    }
    // The siblings are untouched.
    expect(await lifecycles(l)).toMatchObject({ ork: 'active', workgraph: 'active', hunt: 'active' });
    for (const key of ['ork', 'workgraph', 'hunt']) ok(await l.ork(['--repo', l.graphs.get(key)!.checkout, 'ls', '--json']), `${key} still served`);
    step('c-stranded', {
      resume: { code: errorCode(resume), message: resume.json?.error?.message ?? null },
      status: { phase: status.phase, dataBranch: status.dataBranch, route: status.route, daemon: status.daemon, desktopMode: status.desktopMode },
      ls: errorCode(ls),
      recapture: recaptured.code === 0 ? 'captured' : errorCode(recaptured),
      refence: refence === null ? null : { code: errorCode(refence), message: refence.json?.error?.message ?? null },
    });
  }, 180_000);
});

describe.skipIf(!READY)('D: a worktree nested inside an associated checkout — the ancestor association already covers it; its own association makes routing ambiguous', () => {
  // The Mac layout: `<ork checkout>/.claude/worktrees/<name>` is a worktree of the same repository, inside the main checkout,
  // and the registration's last checkout. Alias 1 is a sibling beside the checkout; alias 2 is nested inside it.
  const spec = (n: number): GraphSpec => ({ key: 'ork', repositoryId: `${2040 + n}`, owner: 'owner', name: `ork-d${n}`, installation: PERSONAL, recoveryRef: `refs/heads/ork-d${n}`, aliases: 2, nested: [2] });

  it('associated nested and ancestor: routing refuses ORK_REMOTE_AMBIGUOUS before and after activation (fails closed); conversion still maps the registration; --graph and the ancestor work; removing only the nested association clears it', async () => {
    const l = await makeLaptop('d1', [spec(1)], { lastCheckoutAlias: ['ork'], selected: 'ork' });
    const g = l.graphs.get('ork')!;
    const [sibling, nested] = g.aliasPaths as [string, string];
    expect(nested.startsWith(`${g.checkout}/`)).toBe(true);
    await captureAndImport(l, g);
    await fenceAndRoute(l, g, true); // what the Mac did: every alias associated, the nested one included
    const ambiguous = refused(await l.ork(['--repo', nested, 'ls', '--json']), 'ORK_REMOTE_AMBIGUOUS', 'nested before conversion');
    refused(await l.ork(['--repo', sibling, 'ls', '--json']), 'ORK_UNAVAILABLE', 'sibling before activation');
    refused(await l.ork(['--graph', `htpc:${g.graphId}`, 'ls', '--json']), 'ORK_UNAVAILABLE', '--graph before activation');

    // The conversion does not route: it maps by the nearest associated directory, so the ambiguity does not touch it.
    const r = ok(await l.ork(['handover', 'convert', '--import-id', g.importId, '--json']), 'convert').json;
    const plan = readConversionRecord(store(l), g.importId)!.plan;
    expect(plan.mapped).toEqual([expect.objectContaining({ registrationId: g.registration, checkout: nested, graphId: g.graphId })]);
    expect(plan.historical.registrations).toEqual([]);
    expect(r.views).toEqual({ written: 1, kept: 0 });
    expect(r.state).toMatchObject({ open: 1, selected: { graphId: g.graphId } });
    ok(await l.ork(['handover', 'status', '--import-id', g.importId, '--json']), 'status');

    ok(await activate(l, g), 'activate');
    const after = refused(await l.ork(['--repo', nested, 'ls', '--json']), 'ORK_REMOTE_AMBIGUOUS', 'nested after activation');
    for (const at of [g.checkout, sibling]) ok(await l.ork(['--repo', at, 'ls', '--json']), `ls ${at}`);
    ok(await l.ork(['--graph', `htpc:${g.graphId}`, 'ls', '--json']), '--graph after activation');
    expect(existsSync(join(l.home, 'daemon.sock'))).toBe(false);

    // The product's own removal (the store's removeRecord, as resume-original uses it; no CLI command offers it):
    // only the nested record goes, a copy is set aside, and the ancestor then routes the nested path.
    const { dissociateCheckout, listAssociations } = await import('../../cli/src/remote.js');
    const s = store(l);
    const before = listAssociations(s).associations.map((a) => a.checkout).sort();
    expect(dissociateCheckout(s, { checkout: nested, serviceId: service!.managed.serviceId, graphId: g.graphId })).toEqual({ removed: true });
    expect(listAssociations(s).associations.map((a) => a.checkout).sort()).toEqual(before.filter((c) => c !== nested));
    const fixed = JSON.stringify(ok(await l.ork(['--repo', nested, 'ls', '--all', '--json']), 'nested after removal').json);
    expect(fixed).toContain('ork-d1 root');
    for (const at of [g.checkout, sibling]) ok(await l.ork(['--repo', at, 'ls', '--json']), `ls ${at} after removal`);
    step('d1-nested-associated', { ambiguous: ambiguous.json?.error?.message ?? null, afterActivation: errorCode(after), mapped: plan.mapped, historicalRegistrations: plan.historical.registrations.length, associationsBefore: before.length });
  }, 240_000);

  it('nested NOT associated (ancestor and outside siblings only): it answers unavailable through the ancestor, the one conversion maps its registration, and it is served after activation', async () => {
    const l = await makeLaptop('d2', [spec(2)], { lastCheckoutAlias: ['ork'], selected: 'ork' });
    const g = l.graphs.get('ork')!;
    const [sibling, nested] = g.aliasPaths as [string, string];
    await captureAndImport(l, g);
    await fenceAndRoute(l, g, false);
    ok(await l.ork(['remote', 'associate', '--profile', 'htpc', '--graph-id', g.graphId, '--checkout', sibling, '--pending-activation', '--json']), 'associate the outside sibling only');
    for (const at of [g.checkout, sibling, nested]) refused(await l.ork(['--repo', at, 'ls', '--json']), 'ORK_UNAVAILABLE', `${at} before activation`);
    const r = ok(await l.ork(['handover', 'convert', '--import-id', g.importId, '--json']), 'convert').json;
    const plan = readConversionRecord(store(l), g.importId)!.plan;
    expect(plan.mapped).toEqual([expect.objectContaining({ registrationId: g.registration, checkout: nested, graphId: g.graphId })]);
    expect(plan.historical.registrations).toEqual([]);
    expect(r.views).toEqual({ written: 1, kept: 0 });
    ok(await activate(l, g), 'activate');
    for (const at of [g.checkout, sibling, nested]) expect(JSON.stringify(ok(await l.ork(['--repo', at, 'ls', '--all', '--json']), `ls ${at}`).json)).toContain('ork-d2 root');
    step('d2-nested-unassociated', { mapped: plan.mapped, views: r.views });
  }, 240_000);
});

describe.skipIf(!READY || ARTIFACT === null)('the production artifact serves the migrated home', () => {
  it('the headless artifact, started on the same home with an empty environment, serves every active graph to the laptop key', async () => {
    await service!.stop();
    service = null;
    const config = join(box, 'artifact-config.json');
    writeFileSync(
      config,
      JSON.stringify({ version: 1, home: roots.home, hostState: roots.hostState, git: GIT, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, http: { hostname: '127.0.0.1', port: 0 }, health: { hostname: '127.0.0.1', port: 0 } }),
      { mode: 0o600 },
    );
    const child = spawn(process.execPath, [join(ARTIFACT!, 'api/ork-api.mjs'), 'serve', '--config', config], { env: { PATH: '/usr/bin:/bin', HOME: join(box, 'artifact-home'), LANG: 'C.UTF-8' }, cwd: box, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    const lines: Array<Record<string, any>> = [];
    let buffered = '';
    child.stdout!.on('data', (c: Buffer) => {
      buffered += c.toString();
      for (let i = buffered.indexOf('\n'); i >= 0; i = buffered.indexOf('\n')) {
        try {
          lines.push(JSON.parse(buffered.slice(0, i)));
        } catch {
          /* not a record */
        }
        buffered = buffered.slice(i + 1);
      }
    });
    let stderr = '';
    child.stderr!.on('data', (c: Buffer) => (stderr += c.toString()));
    for (let i = 0; i < 300 && !lines.some((x) => x.event === 'started'); i += 1) await new Promise((r) => setTimeout(r, 100));
    const started = lines.find((x) => x.event === 'started');
    expect(started, stderr).toBeDefined();
    net.upstream = `http://127.0.0.1:${started!.ports.http}`;
    const keyFile = join(box, 'a', 'key');
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('ORK_')) env[k] = v;
    Object.assign(env, { ORK_HOME: join(box, 'a', 'home'), ORK_GIT: GIT!, PATH: `${join(box, 'a', 'bin')}:${dirname(GIT!)}:/usr/bin:/bin`, NODE_EXTRA_CA_CERTS: cert, ATC_SESSION_ID: '' });
    expect(existsSync(keyFile)).toBe(true);
    const graphs = ok(await run(CLI, ['remote', 'graphs', 'htpc', '--json'], env), 'remote graphs through the artifact').json;
    const ls: Record<string, boolean> = {};
    for (const key of ['ork', 'workgraph', 'hunt']) {
      const r = ok(await run(CLI, ['--repo', join(box, 'a', key), 'ls', '--all', '--json'], env), `ls ${key} through the artifact`);
      ls[key] = r.code === 0;
    }
    const build = JSON.parse(readFileSync(join(ARTIFACT!, 'ork-build.json'), 'utf8')) as { id: string };
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    step('artifact-serves', { artifactBuild: build.id, graphs: graphs.graphs?.map((g: { graphId: string; availability: string }) => g.availability) ?? graphs, ls, exit: child.exitCode });
  }, 120_000);
});
