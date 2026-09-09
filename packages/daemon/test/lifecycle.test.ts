import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore } from '@ork/core';
import { daemonAlive } from '../src/claim.js';

/**
 * Daemon lifetime, exercised with real processes and real kills — the failures
 * this covers (orphaned daemons, sockets outliving the daemon that bound them)
 * only exist between processes, so nothing less would pin them.
 */

const execFileP = promisify(execFile);

// The compiled entry, not the source: these tests spawn the daemon the way the
// chassis does. `npm test` builds first so dist cannot lag behind src.
const DAEMON_JS = join(dirname(fileURLToPath(import.meta.url)), '../dist/main.js');

let box: string;
let repo: string;
let socketPath: string;
let parentJs: string;
const strays: ChildProcess[] = [];

/** Spawn a daemon the way a shell or the chassis would, never via the API. */
function launch(args: string[], stdin: 'pipe' | 'ignore' = 'ignore'): ChildProcess {
  const child = spawn(process.execPath, [DAEMON_JS, '--repo', repo, '--no-ui', ...args], {
    stdio: [stdin, 'pipe', 'pipe'],
  });
  strays.push(child);
  return child;
}

function collect(child: ChildProcess): { out: () => string; err: () => string } {
  let out = '';
  let err = '';
  child.stdout?.on('data', (c: Buffer) => (out += c.toString()));
  child.stderr?.on('data', (c: Buffer) => (err += c.toString()));
  return { out: () => out, err: () => err };
}

const exited = (child: ChildProcess): Promise<number | null> =>
  new Promise((resolve) => child.on('exit', (code) => resolve(code)));

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Poll until true, or throw.
 *
 * The budget is a failure deadline, not an assertion: what these tests prove is
 * that the takeover happens at all, and how long a cold daemon takes to bind is
 * a property of the machine. It is generous because the suite runs its files in
 * parallel and the election tests spawn real hosts and daemons of their own, so
 * a boot that is normally a few hundred milliseconds can be several seconds
 * when the whole suite is in flight.
 */
async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 15000): Promise<number> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await ready()) return Date.now() - start;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

beforeAll(async () => {
  // Short paths on purpose, and worth knowing outside this file: a bound unix
  // socket path has to fit in sun_path, 104 bytes on macOS, and a repo path is
  // most of that budget. Overrun it and the bind fails with EADDRINUSE — which
  // reads exactly like the "another ork daemon is already serving" case this
  // suite exists to pin, on a socket nothing is serving. A generous temp prefix
  // here would make these tests lie about the very thing they check.
  //
  // Resolved, too: the daemon reports its socket by real path and /var/folders
  // is a symlink, so an unresolved repo path fails every path assertion below.
  box = await realpath(await mkdtemp(join(tmpdir(), 'orkl')));
  // Point every daemon this suite spawns (they inherit this env) at an atc
  // socket nothing serves: the takeover tests assert clean stderr, and a
  // developer's real atc would log a connect line into it.
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
  repo = join(box, 'r');
  await mkdir(repo);
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  const store = await OrkStore.init(repo);
  socketPath = join(dirname(store.dataDir), 'ork.sock');

  // Stands in for the chassis: spawns a supervised daemon, holds its stdin,
  // and can be killed outright the way `tauri dev` kills the app.
  parentJs = join(box, 'parent.mjs');
  await writeFile(
    parentJs,
    [
      "import { spawn } from 'node:child_process';",
      'const [js, repo] = process.argv.slice(2);',
      "const child = spawn(process.execPath, [js, '--repo', repo, '--no-ui', '--supervised'], {",
      "  stdio: ['pipe', 'ignore', 'ignore'],",
      '});',
      "process.stdout.write(JSON.stringify({ pid: child.pid }) + '\\n');",
      'setInterval(() => {}, 1 << 30);',
      '',
    ].join('\n'),
  );
});

// Every test here starts from an empty socket path. A daemon left behind by a
// failing test would otherwise be indistinguishable from the bug under test in
// the next one, and the cascade hides which assertion actually broke.
afterEach(async () => {
  for (const child of strays.splice(0)) {
    if (!child.pid || child.exitCode !== null) continue;
    const gone = exited(child);
    child.kill('SIGTERM');
    await Promise.race([gone, new Promise((r) => setTimeout(r, 1000))]);
    if (running(child.pid)) {
      child.kill('SIGKILL');
      await gone;
    }
  }
  await rm(socketPath, { force: true });
});

afterAll(async () => {
  delete process.env.ORK_ATC_EVENTS_SOCKET;
  await rm(box, { recursive: true, force: true });
});

describe('supervised lifetime', () => {
  it('exits when the process holding its stdin is SIGKILLed', async () => {
    const parent = spawn(process.execPath, [parentJs, DAEMON_JS, repo], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    strays.push(parent);
    const line = await new Promise<string>((resolve) => {
      parent.stdout!.once('data', (c: Buffer) => resolve(c.toString()));
    });
    const daemonPid = (JSON.parse(line) as { pid: number }).pid;
    await until('the supervised daemon to serve', () => daemonAlive(socketPath));

    // No SIGTERM, no shutdown request, no chance to run an exit handler — the
    // parent simply ceases, exactly as it does under `tauri dev` + Ctrl-C.
    process.kill(parent.pid!, 'SIGKILL');

    const took = await until('the daemon to notice and exit', () => !running(daemonPid), 3000);
    expect(took).toBeLessThan(1000); // measures ~4ms; the bound is the promise, not the cost
    // Gone *gracefully*: an exit that ran stop() takes its socket with it.
    expect(existsSync(socketPath)).toBe(false);
  }, 15000);

  it('leaves a standalone daemon alone when stdin is closed', async () => {
    // No --supervised, stdin at /dev/null: EOF is immediate and must mean
    // nothing at all. This is the flag being opt-in, pinned.
    const child = launch([]);
    const io = collect(child);
    await until('hello on stdout', () => io.out().includes('"ork":"daemon"'));
    await new Promise((r) => setTimeout(r, 250));

    expect(running(child.pid!)).toBe(true);
    expect(await daemonAlive(socketPath)).toBe(true);
    expect(JSON.parse(io.out())).toMatchObject({ ork: 'daemon', socket: socketPath });

    child.kill('SIGTERM');
    expect(await exited(child)).toBe(0);
    expect(existsSync(socketPath)).toBe(false);
  }, 15000);

  it('exits on a closed stdin only when asked to be supervised', async () => {
    const child = launch(['--supervised']);
    expect(await exited(child)).toBe(0);
    expect(existsSync(socketPath)).toBe(false);
  }, 15000);
});

describe('socket takeover', () => {
  it('takes over the socket a SIGKILLed daemon left behind', async () => {
    const dead = launch([]);
    const io = collect(dead);
    await until('the first daemon to serve', () => daemonAlive(socketPath));
    process.kill(dead.pid!, 'SIGKILL');
    await exited(dead);
    // The file outlives the process that bound it; that is the whole problem.
    expect(existsSync(socketPath)).toBe(true);
    expect(await daemonAlive(socketPath)).toBe(false);

    const heir = launch([]);
    const heirIo = collect(heir);
    await until('the successor to serve', () => daemonAlive(socketPath));
    // Serving and having *said* so are two different moments: the hello is
    // written after the listen, so the socket answers first and the line
    // arrives on this process's pipe some time after that. Waiting for the
    // socket alone and then parsing the pipe is a race that only shows up when
    // the machine is busy.
    await until('the successor to say hello', () => heirIo.out().includes('\n'));
    expect(heirIo.err()).toBe('');
    expect(JSON.parse(heirIo.out())).toMatchObject({ pid: heir.pid, socket: socketPath });
    expect(io.err()).toBe('');

    heir.kill('SIGTERM');
    await exited(heir);
  }, 20000);

  it('refuses while a daemon is genuinely serving', async () => {
    const live = launch([]);
    await until('the daemon to serve', () => daemonAlive(socketPath));

    const second = launch([]);
    const io = collect(second);
    expect(await exited(second)).toBe(1);
    expect(io.err().trim()).toBe(`ork-daemon: another ork daemon is already serving ${socketPath}`);
    expect(await daemonAlive(socketPath)).toBe(true);

    live.kill('SIGTERM');
    await exited(live);
  }, 20000);

  it('leaves exactly one winner when daemons race for a dead socket', async () => {
    const dead = launch([]);
    await until('the first daemon to serve', () => daemonAlive(socketPath));
    process.kill(dead.pid!, 'SIGKILL');
    await exited(dead);
    expect(existsSync(socketPath)).toBe(true);

    // Started in one tick, all of them past existsSync before any has bound:
    // the window the old unlink-then-bind path could not survive.
    const racers = Array.from({ length: 6 }, () => launch([]));
    const io = racers.map(collect);
    const codes: (number | null | undefined)[] = new Array(racers.length).fill(undefined);
    racers.forEach((child, i) => void exited(child).then((code) => (codes[i] = code)));

    await until(
      'all but one racer to give up',
      () => codes.filter((c) => c !== undefined).length === racers.length - 1,
      15000,
    );

    const winners = racers.filter((_, i) => codes[i] === undefined);
    expect(winners).toHaveLength(1);
    expect(await daemonAlive(socketPath)).toBe(true);
    expect(JSON.parse(io[racers.indexOf(winners[0])].out())).toMatchObject({
      pid: winners[0].pid,
      socket: socketPath,
    });

    // Every loser lost cleanly: the message a live daemon earns, not a stray
    // ENOENT from two processes unlinking the same stale file.
    racers.forEach((child, i) => {
      if (child === winners[0]) return;
      expect(codes[i]).toBe(1);
      expect(io[i].err().trim()).toBe(
        `ork-daemon: another ork daemon is already serving ${socketPath}`,
      );
    });

    winners[0].kill('SIGTERM');
    await exited(winners[0]);
    expect(existsSync(socketPath)).toBe(false);
  }, 30000);
});
