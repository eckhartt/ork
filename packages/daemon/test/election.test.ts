import { Database } from 'bun:sqlite';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  OrkStore,
  daemonLogPath,
  homeLockPath,
  homeSocketPath,
  localStatePath,
  parseServiceDiagnostics,
  serviceFilePath,
} from '@ork/core';
import { daemonAlive } from './fixtures/alive.js';
import { assertHoldsLock } from '../src/server.js';

/**
 * The election, with the real native host and real daemons.
 *
 * What is under test is a thing that only exists between processes: one Ork
 * home has exactly one owner, the owner is decided by a kernel advisory lock
 * rather than by a socket file or a health probe, and the descriptor holding
 * that lock survives the host that took it (specification `01M21RJYQP`,
 * decision 2; runtime ruling `01M21P31YA`, "Locks"). Nothing short of racing
 * actual processes pins any of it.
 *
 * Every daemon here is spawned by the host, on this suite's own runtime, into
 * an isolated `ORK_HOME` under a temp directory — never the user's `~/.ork`.
 */

const execFileP = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

/** The compiled daemon entry, the way the host launches it. */
const DAEMON_JS = join(here, '../dist/main.js');

/**
 * The native host, wherever cargo left it. `bun run build` does not build
 * Rust, so a checkout that has never run `cargo build` or
 * `scripts/bundle-resources.mjs` has none — and this suite says so out loud
 * rather than passing quietly. The packaged gate is
 * `scripts/smoke-resources.mjs`, which always builds it.
 *
 * The *newest* of the two profiles, not a fixed preference between them: a
 * development tree routinely has both, and the older one is a host from before
 * whatever change this suite is being run to check. (An artifact set has
 * exactly one host, so `@ork/core`'s own resolution has no such question to
 * answer.)
 */
function hostBinary(): string | null {
  const built = ['release', 'debug']
    .map((profile) => join(here, '../../../app/src-tauri/target', profile, 'ork-service-host'))
    .filter((path) => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return built[0] ?? null;
}

const HOST = hostBinary();
if (HOST === null) {
  console.warn(
    'election.test.ts: no ork-service-host built — run `cargo build --bin ork-service-host` ' +
      'in app/src-tauri, or `bun scripts/bundle-resources.mjs`. Skipping the election suite.',
  );
}

let box: string;
let repo: string;
const strays: ChildProcess[] = [];

/** A fresh, empty Ork home of this test's own. Never `~/.ork`. */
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
  build: string | null;
  repo: string | null;
  log: string | null;
  error?: { code: string; message: string };
}

/** Run the host and read its one JSON line. */
function runHost(home: string, args: string[]): Promise<{ line: HostLine | null; code: number | null; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(HOST!, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ORK_HOME: home },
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

const start = (home: string, extra: string[] = []) =>
  runHost(home, [
    'start',
    '--repo',
    repo,
    '--bun',
    process.execPath,
    '--daemon',
    DAEMON_JS,
    ...extra,
  ]);

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const at = Date.now();
  while (Date.now() - at < ms) {
    if (await ready()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

/** Stop whatever owns `home`, so the next test starts from nothing. */
async function stopService(home: string): Promise<void> {
  const doc = parseServiceDiagnostics(await readFile(serviceFilePath(home), 'utf8').catch(() => ''));
  if (doc === null) return;
  try {
    process.kill(doc.pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  await until('the owner to exit', () => !running(doc.pid), 8000).catch(() => {});
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'orke')));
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

describe.skipIf(HOST === null)('the native service host elects one owner', () => {
  it('yields exactly one owner when cold starters race, and tells the losers where it is', async () => {
    const home = await freshHome('race');
    try {
      // Four simultaneous cold starts. Exactly one may win the lock; every
      // other one has to end up describing that winner rather than starting a
      // second service of its own.
      const results = await Promise.all([0, 1, 2, 3].map(() => start(home)));
      const winners = results.filter((r) => r.line?.elected === true);
      expect(winners).toHaveLength(1);

      const pids = new Set(results.map((r) => r.line?.pid));
      expect(pids.size, `every starter must name one owner, saw ${[...pids].join()}`).toBe(1);

      for (const result of results) {
        expect(result.line?.state).toBe('ready');
        expect(result.line?.socket).toBe(homeSocketPath(home));
        expect(result.code).toBe(0);
      }
      // And it is genuinely serving, not merely recorded as ready.
      expect(await daemonAlive(homeSocketPath(home))).toBe(true);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('binds a 0600 socket in an owner-only home and records who owns it', async () => {
    const home = await freshHome('modes');
    try {
      const { line } = await start(home);
      expect(line?.state).toBe('ready');

      expect(statSync(home).mode & 0o777).toBe(0o700);
      expect(statSync(homeSocketPath(home)).mode & 0o777).toBe(0o600);
      expect(statSync(homeLockPath(home)).mode & 0o777).toBe(0o600);
      expect(statSync(serviceFilePath(home)).mode & 0o777).toBe(0o600);

      const doc = parseServiceDiagnostics(await readFile(serviceFilePath(home), 'utf8'));
      expect(doc).not.toBeNull();
      expect(doc!.state).toBe('ready');
      expect(doc!.pid).toBe(line!.pid);
      expect(doc!.home).toBe(home);
      expect(doc!.socket).toBe(homeSocketPath(home));
      expect(doc!.repo).toBe(repo);
      expect(doc!.build).toBeTruthy();
      // A process start time, not the time the file happened to be written:
      // with the PID it is what identifies this process rather than whatever
      // later reuses its number.
      expect(Date.parse(doc!.startedAt)).toBeGreaterThan(0);
      expect(Date.parse(doc!.startedAt)).toBeLessThanOrEqual(Date.now() + 1000);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('outlives the process that started it, in a session of its own', async () => {
    const home = await freshHome('outlive');
    // A starter that spawns the host detached and exits at once — a shell
    // running `ork daemon start`, in one file.
    const starterJs = join(box, 'starter.mjs');
    await writeFile(
      starterJs,
      [
        "import { spawn } from 'node:child_process';",
        'const [host, daemon, repo, bun] = process.argv.slice(2);',
        "const child = spawn(host, ['start', '--repo', repo, '--bun', bun, '--daemon', daemon], {",
        "  detached: true, stdio: ['ignore', 'ignore', 'ignore'],",
        '});',
        'child.unref();',
        "process.stdout.write(JSON.stringify({ host: child.pid }) + '\\n');",
        '',
      ].join('\n'),
    );
    try {
      const starter = spawn(process.execPath, [starterJs, HOST!, DAEMON_JS, repo, process.execPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ORK_HOME: home },
      });
      strays.push(starter);
      let out = '';
      starter.stdout.on('data', (c: Buffer) => (out += c.toString()));
      await until('the starter to exit', () => starter.exitCode !== null);
      const { host: hostPid } = JSON.parse(out.split('\n')[0]) as { host: number };
      expect(starter.exitCode).toBe(0);

      // The starter is gone. The service comes up anyway, and keeps serving.
      await until('the service to come up', () => existsSync(serviceFilePath(home)), 20000);
      await until('the socket to answer', () => daemonAlive(homeSocketPath(home)), 20000);

      const doc = parseServiceDiagnostics(await readFile(serviceFilePath(home), 'utf8'))!;
      expect(running(doc.pid)).toBe(true);

      // Its own session and process group, not the starter's — which is what
      // stops a terminal hang-up or a job-control signal from taking it with
      // them. Nothing was registered with the system to bring it back, either:
      // it is an ordinary child inside this login session.
      const pgid = await execFileP('ps', ['-o', 'pgid=', '-p', String(doc.pid)]);
      expect(pgid.stdout.trim()).not.toBe(String(process.pid));
      expect(pgid.stdout.trim()).not.toBe(String(hostPid));
      const sess = await execFileP('ps', ['-o', 'sess=', '-p', String(doc.pid)]);
      expect(sess.stdout.trim()).not.toBe('');
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('replaces a stale socket left by a killed owner, and never takes a live one', async () => {
    const home = await freshHome('stale');
    try {
      const first = await start(home);
      const firstPid = first.line!.pid!;
      const socket = homeSocketPath(home);
      const staleIno = statSync(socket).ino;

      // A live owner is never displaced: a second starter loses the lock and
      // reports the first, whatever the socket file looks like.
      const joined = await start(home);
      expect(joined.line?.elected).toBe(false);
      expect(joined.line?.pid).toBe(firstPid);
      expect(statSync(socket).ino).toBe(staleIno);

      // SIGKILL: no stop(), so the socket file outlives the process that bound
      // it. The lock goes with the process, which is what makes the next
      // election legitimate — the file being there proves nothing either way.
      process.kill(firstPid, 'SIGKILL');
      await until('the owner to die', () => !running(firstPid));
      expect(existsSync(socket)).toBe(true);

      const second = await start(home);
      expect(second.line?.elected).toBe(true);
      expect(second.line?.state).toBe('ready');
      expect(second.line?.pid).not.toBe(firstPid);
      expect(statSync(socket).ino).not.toBe(staleIno);
      expect(await daemonAlive(socket)).toBe(true);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('holds the home through a socket path far past the 104-byte sun_path field', async () => {
    // The runtime binds and connects past `sun_path` (runtime ruling
    // `01M21P31YA`), so a deep home is served rather than refused. The old
    // length check would have refused this outright.
    const deep = join(box, 'l'.repeat(60), 'o'.repeat(60), 'ng');
    await mkdir(deep, { recursive: true });
    const home = await realpath(deep);
    expect(Buffer.byteLength(homeSocketPath(home))).toBeGreaterThan(104);
    try {
      const { line, code } = await start(home);
      expect(line?.state, JSON.stringify(line)).toBe('ready');
      expect(code).toBe(0);
      expect(await daemonAlive(homeSocketPath(home))).toBe(true);
    } finally {
      await stopService(home);
    }
  }, 60000);

  it('reports a stopped home from status without starting anything', async () => {
    const home = await freshHome('status');
    const before = await runHost(home, ['status']);
    expect(before.line?.state).toBe('stopped');
    expect(before.line?.elected).toBe(false);
    expect(before.code).toBe(1);
    expect(existsSync(homeSocketPath(home))).toBe(false);

    try {
      const started = await start(home);
      const after = await runHost(home, ['status']);
      expect(after.line?.state).toBe('ready');
      expect(after.line?.pid).toBe(started.line?.pid);
      expect(after.line?.socket).toBe(homeSocketPath(home));
      expect(after.code).toBe(0);
    } finally {
      await stopService(home);
    }

    // And after the owner has gone, the lock is free again and status says so
    // — from the lock, not from the leftover diagnostics, which still read
    // `stopped` only because this owner exited cleanly enough to say so.
    const ended = await runHost(home, ['status']);
    expect(ended.line?.state).toBe('stopped');
  }, 60000);

  it('two homes are two services, and neither is the other', async () => {
    const one = await freshHome('two-a');
    const two = await freshHome('two-b');
    try {
      const a = await start(one);
      const b = await start(two);
      expect(a.line?.elected).toBe(true);
      expect(b.line?.elected).toBe(true);
      expect(a.line?.pid).not.toBe(b.line?.pid);
      expect(a.line?.socket).toBe(homeSocketPath(one));
      expect(b.line?.socket).toBe(homeSocketPath(two));
    } finally {
      await stopService(one);
      await stopService(two);
    }
  }, 60000);

  it('records the daemon\'s own output where a failed start can be read', async () => {
    const home = await freshHome('log');
    // A local state that is somebody else's: the daemon refuses to initialize
    // over it, writes its failure and exits, and the host reports what it
    // observed instead of hanging.
    //
    // It used to be a `--repo` that was not a repository. That stopped being a
    // failure when repositories started opening through the shared daemon
    // (`01M21W82GR`): the elected service opens none at start and `--repo` is
    // only a hint it records, so a bad one is ignored rather than fatal. This
    // is the same plumbing under a failure that is still real.
    const foreign = new Database(localStatePath(home), { create: true });
    foreign.exec('create table someone_elses (a text)');
    foreign.close();
    const { line, code } = await runHost(home, [
      'start',
      '--repo',
      repo,
      '--bun',
      process.execPath,
      '--daemon',
      DAEMON_JS,
      // The test seam. Production keeps the specification's ten seconds; a
      // suite watching for a start that will never come should not spend them,
      // and the wait is not what is under test here.
      '--wait-ms',
      '1500',
    ]);
    expect(code).toBe(1);
    expect(line?.error?.code).toBe('ORK_SERVICE_STARTING');
    // Not disturbed, and pointed at the evidence: the daemon's own line landed
    // in the home's log, which is readable with no daemon and no database.
    expect(line?.log).toBe(daemonLogPath(home));
    const log = await readFile(daemonLogPath(home), 'utf8');
    expect(log).toContain('ORK_LOCAL_STATE_UNAVAILABLE');
  }, 60000);
});

describe.skipIf(HOST === null)('an elected daemon refuses to serve a home it has not won', () => {
  it('will not start when the descriptor slot it was told holds nothing', async () => {
    const home = await freshHome('nolock');
    // The daemon launched by hand with the flag but no inherited descriptor:
    // it believes it is the elected owner of a home it never won, and that is
    // the one thing it must not do.
    const child = spawn(
      process.execPath,
      [DAEMON_JS, '--repo', repo, '--no-ui', '--home', home, '--home-lock-fd', '9'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    strays.push(child);
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    expect(code).toBe(1);
    const line = JSON.parse(out.split('\n')[0]) as { error?: { message: string } };
    expect(line.error?.message).toContain('--home-lock-fd 9');
    expect(existsSync(homeSocketPath(home))).toBe(false);
  }, 30000);
});

describe('assertHoldsLock', () => {
  it('accepts the slot only when it is the home lock file, open', () => {
    const home = mkdtempSync(join(tmpdir(), 'ork-lock-'));
    try {
      const lock = openSync(homeLockPath(home), 'w');
      expect(() => assertHoldsLock(lock, home)).not.toThrow();
      // Some other open file in the slot is not the lock, whatever it is.
      const other = openSync(join(home, 'daemon.log'), 'w');
      expect(() => assertHoldsLock(other, home)).toThrow(/is not .*service\.lock/);
      closeSync(other);
      closeSync(lock);
      // A closed slot names no descriptor at all.
      expect(() => assertHoldsLock(lock, home)).toThrow(/names no open descriptor/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
