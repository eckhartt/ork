import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CONTROL_VERSION,
  OrkStore,
  controlRoute,
  homeLockPath,
  parseServiceDiagnostics,
  serviceFilePath,
  homeSocketPath,
  type ControlHealth,
} from '@ork/core';
import { LADDER } from '../src/state/ladder.js';

/**
 * The service lifecycle, with real processes: graceful stop, force-stop, and a
 * service that fails to start (specification `01M21RJYQP`, decision 2 and
 * decision 4; testing gate 3).
 *
 * Everything here is between processes — a marker that has to survive the
 * process that wrote it, a drain that has to outlast the request that asked
 * for it, an identity check against the kernel's own record of a PID — so
 * every service in this file is a daemon the native host really elected, in an
 * isolated `ORK_HOME` under a temp directory. Never the user's `~/.ork`.
 */

const execFileP = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const DAEMON_JS = join(here, '../dist/main.js');
const CLI_JS = join(here, '../../cli/dist/main.js');

/**
 * The native host, newest of cargo's two profiles — the same rule
 * `serviceHostPath()` follows, because a development tree has both and the
 * older one is a host from before whatever change this suite is checking.
 */
function hostBinary(): string | null {
  const built = ['release', 'debug']
    .map((profile) => join(here, '../../../app/src-tauri/target', profile, 'ork-service-host'))
    .filter((path) => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return built[0] ?? null;
}

const HOST = hostBinary();

/**
 * A host that predates this ticket answers nothing useful, and would fail this
 * suite in ways that say nothing about the code under test. Ask it once, out
 * loud.
 */
function hostSpeaksLifecycle(host: string | null): boolean {
  if (host === null) return false;
  const probe = Bun.spawnSync([host, 'proc-start', '--pid', String(process.pid)]);
  return probe.stdout.toString().includes('startTime');
}

const READY = HOST !== null && hostSpeaksLifecycle(HOST);
if (!READY) {
  console.warn(
    'control.test.ts: no ork-service-host that speaks the lifecycle verbs — run ' +
      '`cargo build --bin ork-service-host` in app/src-tauri, or `bun scripts/bundle-resources.mjs`. ' +
      'Skipping the lifecycle suite.',
  );
}

let box: string;
let repo: string;
const strays: ChildProcess[] = [];

async function freshHome(name: string): Promise<string> {
  const home = join(box, name);
  await mkdir(home, { recursive: true });
  return home;
}

interface HostLine {
  ork: string;
  elected: boolean;
  state: string;
  home: string;
  socket: string | null;
  pid: number | null;
  startTime: string | null;
  epoch: string | null;
  stopSequence: number | null;
  stopKind: string | null;
  signal?: string;
  error?: { code: string; message: string };
}

function runHost(
  home: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ line: HostLine | null; code: number | null; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(HOST!, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ORK_HOME: home, ...env },
    });
    strays.push(child);
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.on('close', (code) => {
      let line: HostLine | null = null;
      try {
        line = JSON.parse(out.split('\n')[0] ?? '') as HostLine;
      } catch {
        line = null;
      }
      resolve({ line, code, err });
    });
  });
}

const start = (home: string, extra: string[] = [], env: NodeJS.ProcessEnv = {}) =>
  runHost(
    home,
    ['start', '--repo', repo, '--bun', process.execPath, '--daemon', DAEMON_JS, ...extra],
    env,
  );

/** One request against the control surface, over the private socket. */
function control<T>(input: {
  socketPath: string;
  path: string;
  method?: 'GET' | 'POST';
  body?: unknown;
  timeoutMs?: number;
}): Promise<{ status: number; body: T } | null> {
  const payload = input.body === undefined ? null : JSON.stringify(input.body);
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath: input.socketPath,
        path: input.path,
        method: input.method ?? 'GET',
        timeout: input.timeoutMs ?? 5000,
        headers: payload === null ? {} : { 'content-type': 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as T });
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 20000): Promise<void> {
  const at = Date.now();
  while (Date.now() - at < ms) {
    if (await ready()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

const diagnostics = (home: string) =>
  parseServiceDiagnostics(readFileSync(serviceFilePath(home), 'utf8'));

/** Stop whatever owns `home`, however it has to be done. */
async function stopService(home: string): Promise<void> {
  const doc = parseServiceDiagnostics(await readFile(serviceFilePath(home), 'utf8').catch(() => ''));
  if (doc === null || doc.pid <= 0) return;
  try {
    process.kill(doc.pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
  await until('the owner to exit', () => !running(doc.pid), 8000).catch(() => {});
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'orkl')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
  repo = join(box, 'r');
  await mkdir(repo);
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
}, 60000);

afterEach(() => {
  for (const child of strays.splice(0)) child.kill('SIGKILL');
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe.skipIf(!READY)('control-v1 health', () => {
  it('answers every field the specification names, in a shape a client can act on', async () => {
    const home = await freshHome('health');
    try {
      const { line } = await start(home);
      expect(line?.state).toBe('ready');
      const answer = await control<ControlHealth>({
        socketPath: homeSocketPath(home),
        path: controlRoute('health'),
      });
      expect(answer?.status).toBe(200);
      const health = answer!.body;
      // Decision 4's list, field by field. Every one of them is here because a
      // client branches on it: the control version to know what it is reading,
      // the epoch to stop the right service, the build and the installation to
      // resolve a mismatch, the PID and start time to identify the process, the
      // home to check an ORK_SOCKET override against, the formats to refuse
      // incompatible data, the marker to decide about restarting, and the
      // pending counts to watch a drain.
      expect(health.ok).toBe(true);
      expect(health.control).toBe(CONTROL_VERSION);
      expect(health.epoch).toMatch(/^[0-9a-f]{32}$/);
      expect(health.build).toBeTruthy();
      expect(health.state).toBe('ready');
      expect(health.pid).toBe(line!.pid);
      expect(Date.parse(health.startedAt)).toBeGreaterThan(0);
      expect(health.startTime).toMatch(/^\d+\.\d{6}$/);
      expect(health.home).toBe(home);
      expect(health.installation).toBe(DAEMON_JS);
      expect(health.graphFormat).toBeGreaterThanOrEqual(2);
      // The ledger step names this build knows — the schema version itself,
      // now that local state has landed (`01M21W8154`).
      expect(health.localStateSchema).toEqual([...LADDER]);
      expect(health.stop).toBeNull();
      expect(health.pending).toEqual({ operations: 0, commits: 0 });
      expect(health.socket).toBe(homeSocketPath(home));
      expect(health.repo).toBe(repo);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('records the kernel\'s own start time for the owner, not an uptime guess', async () => {
    const home = await freshHome('identity');
    try {
      const { line } = await start(home);
      const doc = diagnostics(home)!;
      // The same question, asked of the kernel a second time: the value the
      // daemon recorded at election has to be the value a force-stop will read
      // back, or the identity check is theatre.
      const asked = await runHost(home, ['proc-start', '--pid', String(line!.pid)]);
      expect(asked.code).toBe(0);
      expect(doc.startTime).toBe(asked.line?.startTime);
      // And it is a real instant, close to now — which is what catches a
      // `kinfo_proc` field read from the wrong offset.
      expect(Number(doc.startTime!.split('.')[0]) * 1000).toBeGreaterThan(Date.now() - 120_000);
      expect(Number(doc.startTime!.split('.')[0]) * 1000).toBeLessThanOrEqual(Date.now() + 1000);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('refuses a control version it does not speak, and names the installation to use', async () => {
    const home = await freshHome('version');
    try {
      await start(home);
      const answer = await control<{ ok: false; error: { code: string; message: string; details: Record<string, unknown> } }>({
        socketPath: homeSocketPath(home),
        path: '/control/v2/health',
      });
      expect(answer?.status).toBe(400);
      expect(answer?.body.error.code).toBe('ORK_CONTROL_VERSION');
      // A pointer to the running installation, not just a refusal: the caller's
      // way out is to use that installation's own controls.
      expect(answer?.body.error.message).toContain(DAEMON_JS);
      expect(answer?.body.error.details.installation).toBe(DAEMON_JS);
      expect(answer?.body.error.details.supported).toEqual([CONTROL_VERSION]);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('answers health and stop while the service is starting, and while it is draining', async () => {
    // Two of the four states have a listener but are not `ready`. `draining` is
    // reached below in the ordinary way; `starting` cannot be reached over a
    // socket that is bound at the end of starting, so it is set directly here —
    // what is under test is that the controls do not consult the state at all,
    // and that is exactly what this asks.
    const { OrkDaemon } = await import('../src/server.js');
    const home = join(box, `starting-${Date.now()}`);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const lockFd = openSync(homeLockPath(home), 'a', 0o600);
    const daemon = await OrkDaemon.start({
      repoRoot: repo,
      ui: false,
      home,
      homeLockFd: lockFd,
      socketPath: join(box, 'starting.sock'),
    });
    try {
      (daemon as unknown as { state: string }).state = 'starting';
      const health = await control<ControlHealth>({
        socketPath: daemon.socketPath,
        path: controlRoute('health'),
      });
      expect(health?.status).toBe(200);
      expect(health?.body.state).toBe('starting');
      // And an ordinary request in that state is refused, which is the other
      // half of "controls answer in every state": they are not ordinary.
      const refused = await rpcAsThisBuild(daemon.socketPath, 'info');
      expect(refused?.body.error?.code).toBe('ORK_SERVICE_STARTING');
      // The stop answers too — accepted, because the controls do not consult
      // the state either: `starting` has a listener, and a stop asked for in it
      // is a stop.
      const stop = await control<{ ok: boolean; accepted: boolean }>({
        socketPath: daemon.socketPath,
        path: controlRoute('stop'),
        method: 'POST',
        body: { epoch: health?.body.epoch },
      });
      expect(stop?.body.ok).toBe(true);
      expect(stop?.body.accepted).toBe(true);
    } finally {
      closeSync(lockFd);
      await daemon.stop();
    }
  }, 60000);

  it('keeps a stop accepted during whole-home maintenance when the maintenance is left', async () => {
    // A stop is irreversible. One accepted while the cutover holds the home
    // moves the live state to `draining`; the cutover finishing must not put
    // it back to `ready` and reopen ordinary admission under a drain.
    const { OrkDaemon } = await import('../src/server.js');
    const home = join(box, `stop-in-maintenance-${Date.now()}`);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const lockFd = openSync(homeLockPath(home), 'a', 0o600);
    const daemon = await OrkDaemon.start({
      repoRoot: repo,
      ui: false,
      home,
      homeLockFd: lockFd,
      socketPath: join(box, 'stop-in-maintenance.sock'),
    });
    // One accepted operation, held open, so the drain has something to wait
    // for and the state stays at `draining` for the whole of this.
    let release!: () => void;
    const held = (
      daemon as unknown as { accept: (work: () => Promise<unknown>) => Promise<unknown> }
    ).accept(
      () =>
        new Promise((done) => {
          release = () => done({ ok: true, result: null });
        }),
    );
    try {
      const leave = daemon.enterWholeHomeMaintenance();
      const health = await control<ControlHealth>({
        socketPath: daemon.socketPath,
        path: controlRoute('health'),
      });
      expect(health?.body.state).toBe('maintenance');
      const stop = await control<{ ok: boolean; accepted: boolean; state: string }>({
        socketPath: daemon.socketPath,
        path: controlRoute('stop'),
        method: 'POST',
        body: { epoch: health?.body.epoch, by: 'the suite' },
      });
      expect(stop?.body.accepted).toBe(true);
      expect(stop?.body.state).toBe('draining');

      leave();
      const after = await control<ControlHealth>({
        socketPath: daemon.socketPath,
        path: controlRoute('health'),
      });
      expect(after?.body.state).toBe('draining');
      const refused = await rpcAsThisBuild(daemon.socketPath, 'info');
      expect(refused?.body.error?.code).toBe('ORK_DRAINING');
    } finally {
      release();
      await held.catch(() => undefined);
      closeSync(lockFd);
      await daemon.stop();
    }
  }, 60000);
});

describe.skipIf(!READY)('graceful stop', () => {
  it('records the marker first, drains, releases its locks, and lets a fresh client start a new epoch', async () => {
    const home = await freshHome('drain');
    const first = await start(home);
    expect(first.line?.state).toBe('ready');
    const socket = homeSocketPath(home);
    const before = (await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') }))!.body;

    const stop = await control<{ ok: boolean; accepted: boolean; stop: { sequence: number; kind: string }; state: string }>({
      socketPath: socket,
      path: controlRoute('stop'),
      method: 'POST',
      body: { epoch: before.epoch, by: 'the suite' },
    });
    expect(stop?.status).toBe(200);
    expect(stop?.body.accepted).toBe(true);
    expect(stop?.body.state).toBe('draining');
    // The marker is on disk by the time the answer arrives — that ordering is
    // the contract, not an implementation detail: no intentional stop is ever
    // reported without its durable marker.
    expect(diagnostics(home)?.stop).toMatchObject({ sequence: 1, kind: 'graceful', by: 'the suite' });

    await until('the owner to exit', () => !running(first.line!.pid!));
    // The locks are released with the process, and the host says so from the
    // lock rather than from the leftover document.
    const observed = await runHost(home, ['status']);
    expect(observed.line?.state).toBe('stopped');
    expect(observed.line?.stopSequence).toBe(1);

    // A fresh client may start again, and gets a new epoch — nothing carries
    // one forward. The marker, which is history, does carry forward.
    const second = await start(home);
    try {
      expect(second.line?.state).toBe('ready');
      const after = (await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') }))!.body;
      expect(after.epoch).not.toBe(before.epoch);
      expect(after.stop).toMatchObject({ sequence: 1, kind: 'graceful' });
    } finally {
      await stopService(home);
    }
  }, 90000);

  it('refuses a stale epoch rather than stopping whatever is running now', async () => {
    const home = await freshHome('epoch');
    try {
      await start(home);
      const socket = homeSocketPath(home);
      const refused = await control<{ ok: boolean; error: { code: string; message: string } }>({
        socketPath: socket,
        path: controlRoute('stop'),
        method: 'POST',
        body: { epoch: 'deadbeefdeadbeefdeadbeefdeadbeef' },
      });
      expect(refused?.status).toBe(409);
      expect(refused?.body.error.code).toBe('ORK_CONTROL_EPOCH');
      // And nothing happened: no marker, still ready, still serving.
      expect(diagnostics(home)?.stop).toBeNull();
      const health = await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') });
      expect(health?.body.state).toBe('ready');
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('refuses a stop that names no epoch at all', async () => {
    const home = await freshHome('no-epoch');
    try {
      await start(home);
      const socket = homeSocketPath(home);
      const refused = await control<{ ok: boolean; error: { code: string; message: string } }>({
        socketPath: socket,
        path: controlRoute('stop'),
        method: 'POST',
        body: { by: 'the suite' },
      });
      expect(refused?.status).toBe(409);
      expect(refused?.body.error.code).toBe('ORK_CONTROL_EPOCH');
      expect(refused?.body.error.message).toMatch(/named no epoch/);
      expect(diagnostics(home)?.stop).toBeNull();
      const health = await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') });
      expect(health?.body.state).toBe('ready');
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('rejects a stop it cannot record, and goes on accepting work', async () => {
    const home = await freshHome('unwritable');
    try {
      const { line } = await start(home);
      const socket = homeSocketPath(home);
      const epoch = (await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') }))!.body.epoch;
      // The home read-only: the marker's temp file cannot be created, so the
      // sequence cannot be persisted.
      chmodSync(home, 0o500);
      try {
        const refused = await control<{ ok: boolean; error: { code: string; message: string } }>({
          socketPath: socket,
          path: controlRoute('stop'),
          method: 'POST',
          body: { epoch },
        });
        expect(refused?.status).toBe(409);
        expect(refused?.body.error.code).toBe('ORK_CONTROL_STORAGE');
        expect(refused?.body.error.message).toContain('still accepting work');
      } finally {
        chmodSync(home, 0o700);
      }
      // Admission is unchanged: the service is ready and takes an ordinary
      // request, which is the half of this rule that matters — a stop that
      // could not be recorded must not half-close the service.
      const health = await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') });
      expect(health?.body.state).toBe('ready');
      const info = await rpcAsThisBuild(socket, 'info', [], undefined, await admit(socket));
      expect(info?.body.ok, JSON.stringify(info?.body.error)).toBe(true);
      expect(running(line!.pid!)).toBe(true);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('turns a client that arrives during the drain away with ORK_DRAINING', async () => {
    const home = await freshHome('draining');
    try {
      const { line } = await start(home, [], slowSync());
      const socket = homeSocketPath(home);
      const epoch = (await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') }))!.body.epoch;
      // A genuinely slow accepted operation to drain: a sync whose ssh takes
      // seconds. It is not awaited — the point is that it is still running.
      await addSlowRemote();
      const slow = rpcAsThisBuild(socket, 'sync', [], 180_000, await admit(socket));
      await until('the sync to be accepted', async () => {
        const health = await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') });
        return (health?.body.pending.operations ?? 0) > 0;
      });
      const stop = await control<{ ok: boolean; state: string }>({
        socketPath: socket,
        path: controlRoute('stop'),
        method: 'POST',
        body: { epoch },
      });
      expect(stop?.body.state).toBe('draining');

      const late = await rpcAsThisBuild(socket, 'info');
      expect(late?.body.error?.code).toBe('ORK_DRAINING');
      expect(late?.body.error?.message).toContain('released its locks');
      // And the accepted one is not cancelled: the owner is still there while
      // it runs, and only leaves once it is done.
      expect(running(line!.pid!)).toBe(true);
      await slow;
      await until('the owner to exit', () => !running(line!.pid!), 60000);
    } finally {
      await stopService(home);
    }
  }, 120000);

  it('reports drain progress every five seconds on a genuinely slow operation', async () => {
    // The one test that spends the real cadence rather than a seam: the
    // specification's five seconds, on an operation that really does take
    // longer than that, through the real `ork daemon stop`.
    const home = await freshHome('progress');
    try {
      const { line } = await start(home, [], slowSync());
      const socket = homeSocketPath(home);
      await addSlowRemote();
      const slow = rpcAsThisBuild(socket, 'sync', [], 180_000, await admit(socket));
      await until('the sync to be accepted', async () => {
        const health = await control<ControlHealth>({ socketPath: socket, path: controlRoute('health') });
        return (health?.body.pending.operations ?? 0) > 0;
      });

      const cli = spawn(process.execPath, [CLI_JS, 'daemon', 'stop'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ORK_HOME: home },
      });
      strays.push(cli);
      let out = '';
      let err = '';
      cli.stdout.on('data', (c: Buffer) => (out += c.toString()));
      cli.stderr.on('data', (c: Buffer) => (err += c.toString()));
      const code = await new Promise<number | null>((resolve) => cli.on('close', resolve));
      await slow;

      expect(code, `${out}${err}`).toBe(0);
      expect(err, `stderr was ${JSON.stringify(err)}`).toMatch(/draining \d+s: \d+ operation\(s\)/);
      // The first report is the five-second one, not one at zero.
      const seconds = [...err.matchAll(/draining (\d+)s:/g)].map((m) => Number(m[1]));
      expect(seconds.length).toBeGreaterThan(0);
      expect(seconds[0]).toBeGreaterThanOrEqual(5);
      expect(out).toContain('intentional stop #1');
      expect(running(line!.pid!)).toBe(false);
    } finally {
      await stopService(home);
    }
  }, 180000);
});

describe.skipIf(!READY)('force-stop', () => {
  it('records the marker first, verifies the process, and signals its group', async () => {
    const home = await freshHome('force');
    try {
      const { line } = await start(home);
      const before = diagnostics(home)!;
      const forced = await runHost(home, ['force-stop', '--by', 'the suite']);
      expect(forced.code, JSON.stringify(forced.line)).toBe(0);
      expect(forced.line?.signal).toBeTruthy();
      expect(forced.line?.state).toBe('stopped');
      const after = diagnostics(home)!;
      expect(after.stop).toMatchObject({ sequence: 1, kind: 'force', by: 'the suite' });
      expect(before.stop).toBeNull();
      expect(running(line!.pid!)).toBe(false);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('refuses when it cannot record the marker, and signals nothing', async () => {
    const home = await freshHome('force-unwritable');
    try {
      const { line } = await start(home);
      // The diagnostics file made unreplaceable, which is what a storage
      // failure looks like from here: it still reads — so the target could be
      // verified — and the marker still cannot be written. The refusal has to
      // come from the recording, before anything is signalled.
      await execFileP('chflags', ['uchg', serviceFilePath(home)]);
      let forced;
      try {
        forced = await runHost(home, ['force-stop']);
      } finally {
        await execFileP('chflags', ['nouchg', serviceFilePath(home)]);
      }
      expect(forced.line?.error?.code).toBe('ORK_CONTROL_STORAGE');
      expect(forced.line?.signal).toBeUndefined();
      // Untouched: the operator repairs the storage or ends it by hand.
      expect(running(line!.pid!)).toBe(true);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('refuses a PID whose start time is not the one recorded', async () => {
    const home = await freshHome('force-reuse');
    try {
      const { line } = await start(home);
      // The diagnostics rewritten with a start time one second off — which is
      // exactly what a reused PID looks like: the number is live, and the
      // process wearing it is not the one that was recorded.
      const doc = diagnostics(home)!;
      await writeFile(
        serviceFilePath(home),
        JSON.stringify({ ...doc, startTime: '1.000001' }, null, 2) + '\n',
      );
      const forced = await runHost(home, ['force-stop']);
      expect(forced.line?.error?.code).toBe('ORK_FORCE_IDENTITY');
      expect(forced.line?.error?.message).toContain('reused');
      expect(forced.line?.signal).toBeUndefined();
      expect(running(line!.pid!)).toBe(true);
      // The marker was written first, and stands: the operator asked for a
      // stop, and an open UI must not restart across that ask.
      expect(diagnostics(home)?.stop).toMatchObject({ kind: 'force', sequence: 1 });
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('works from a CLI of another build, because it speaks no RPC', async () => {
    const home = await freshHome('force-mismatch');
    try {
      const { line } = await start(home);
      const socket = homeSocketPath(home);
      // Proof that the builds really differ: an ordinary request naming
      // another build is refused by the running service…
      const refused = await control<{ ok: boolean; error: { code: string } }>({
        socketPath: socket,
        path: '/rpc?build=another-build-entirely',
        method: 'POST',
        body: { op: 'info', args: [] },
      });
      expect(refused?.status).toBe(409);
      expect(refused?.body.error.code).toBe('ORK_BUILD_MISMATCH');
      // …and the control health answers that same caller anyway, because the
      // controls are the mismatch-compatible surface.
      const health = await control<ControlHealth>({
        socketPath: socket,
        path: `${controlRoute('health')}?build=another-build-entirely`,
      });
      expect(health?.status).toBe(200);
      // Force-stop does not go near the socket at all: it is the host, the
      // diagnostics and a signal, so the caller's build cannot matter.
      const forced = await runHost(home, ['force-stop']);
      expect(forced.code).toBe(0);
      expect(running(line!.pid!)).toBe(false);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('is a no-op on a home nobody owns, and records nothing', async () => {
    const home = await freshHome('force-empty');
    const forced = await runHost(home, ['force-stop']);
    expect(forced.line?.state).toBe('stopped');
    expect(forced.code).toBe(0);
    expect(existsSync(serviceFilePath(home))).toBe(false);
  }, 60000);
});

describe.skipIf(!READY)('a service that cannot finish starting', () => {
  it('records a startup-failure marker with its reason, and releases its locks', async () => {
    const home = await freshHome('startup-failure');
    // A socket that cannot be bound: a directory sitting on the name. The
    // daemon holds the elected lock at that point, so this is the specification's
    // case exactly — it must record why, let go, and exit.
    await mkdir(homeSocketPath(home));
    const { line, code } = await start(home, ['--wait-ms', '4000']);
    expect(code).toBe(1);
    expect(line?.state).not.toBe('ready');

    const doc = diagnostics(home);
    expect(doc?.stop?.kind).toBe('startup-failure');
    expect(doc?.stop?.reason).toBeTruthy();
    expect(doc?.state).toBe('stopped');
    // And the locks are gone with the process: the host, which decides from
    // the lock and nothing else, calls the home stopped.
    const observed = await runHost(home, ['status']);
    expect(observed.line?.state).toBe('stopped');
    expect(observed.line?.stopKind).toBe('startup-failure');
  }, 60000);
});

// ── fixtures ─────────────────────────────────────────────────────────────

/**
 * A remote whose ssh takes seconds to answer. Nothing is stubbed: git really
 * runs the command in `GIT_SSH_COMMAND`, so `sync` is a genuinely slow real
 * operation rather than a sleep standing in for one.
 */
function slowSync(): NodeJS.ProcessEnv {
  return { GIT_SSH_COMMAND: "sh -c 'sleep 3'" };
}

async function addSlowRemote(): Promise<void> {
  await execFileP('git', ['remote', 'remove', 'origin'], { cwd: repo }).catch(() => {});
  await execFileP('git', ['remote', 'add', 'origin', 'ssh://git@localhost/nowhere'], { cwd: repo });
}

/**
 * An ordinary request naming this suite's own build, so only admission can
 * refuse it.
 *
 * The envelope is optional because admission is checked *before* the session
 * is: a request that arrives while the service is draining is turned away with
 * ORK_DRAINING whether or not it holds one, and that ordering is part of what
 * these tests prove. A request that has to actually run carries a session and
 * a handle from `admit`.
 */
async function rpcAsThisBuild(
  socketPath: string,
  op: string,
  args: unknown[] = [],
  timeoutMs?: number,
  envelope: { session?: string; handle?: string } = {},
) {
  const { artifactBuild } = await import('@ork/core');
  return control<{ ok: boolean; result?: unknown; error?: { code: string; message: string } }>({
    socketPath,
    path: `/rpc?build=${encodeURIComponent(artifactBuild().id)}`,
    method: 'POST',
    body: { op, args, ...envelope },
    timeoutMs,
  });
}

/**
 * A logical session and a handle on this suite's repository — what every
 * ordinary graph request on the elected service needs (specification
 * `01M21RJYQP`, decision 4).
 */
async function admit(socketPath: string): Promise<{ session: string; handle: string }> {
  const opened = await rpcAsThisBuild(socketPath, 'session.open');
  const session = (opened?.body.result as { session: string }).session;
  const held = await rpcAsThisBuild(socketPath, 'repo.open', [{ checkout: repo }], undefined, {
    session,
  });
  expect(held?.body.ok, JSON.stringify(held?.body.error)).toBe(true);
  return { session, handle: (held.body.result as { handle: string }).handle };
}
