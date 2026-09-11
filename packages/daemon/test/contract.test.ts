import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOME_LOCK_SLOT, artifactBuild, homeLockPath, homeSocketPath } from '@ork/core';
import { daemonAlive } from './fixtures/alive.js';

/**
 * The startup contract of the built daemon entry: exactly one JSON line on
 * stdout, an exit code to match, and typed error codes. Spawned the way the
 * native service host spawns it — the runtime against `dist` — because the
 * contract lives on the process boundary, not in the API; the test script
 * builds first so `dist` cannot lag behind `src`.
 *
 * There is one shape of daemon and one entry. The per-repository daemon the
 * chassis used to spawn is gone, and so is the one-shot `ork-init` beside it:
 * a graph is created through the service, by `repo.open --init`
 * (specification `01M21RJYQP`, decision 1), which `cli.test.ts` covers.
 */

const execFileP = promisify(execFile);

/**
 * The build every entry names on its one stdout line. This entry and this
 * suite are artifacts of the same checkout build, so the value is exact rather
 * than a matcher — an entry that named another build would be a bundler bug.
 */
const BUILD = artifactBuild().id;

const DIST = join(dirname(fileURLToPath(import.meta.url)), '../dist');
const DAEMON_JS = join(DIST, 'main.js');

let box: string;
let repo: string;
const strays: ChildProcess[] = [];
const held: number[] = [];

async function gitRepo(name: string): Promise<string> {
  const made = join(box, name);
  await mkdir(made);
  await execFileP('git', ['init', '-b', 'main'], { cwd: made });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: made },
  );
  return made;
}

/**
 * A home nobody else owns, with its lock file open — the descriptor the host
 * would have won and handed down.
 *
 * The `flock` itself is the host's business; what the daemon checks is that the
 * slot it was told about holds *that file*, which is what a spawn that dropped
 * the descriptor would fail.
 */
async function home(name: string): Promise<{ dir: string; fd: number }> {
  const dir = join(box, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(homeLockPath(dir), 'a', 0o600);
  held.push(fd);
  return { dir, fd };
}

/** Run an entry to completion and keep everything it said. */
function run(js: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [js, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    strays.push(child);
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

/** The one JSON line an entry printed — asserting on the way that it is one. */
function line(out: string): any {
  const lines = out.trim().split('\n');
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]);
}

const exited = (child: ChildProcess): Promise<number | null> =>
  new Promise((resolve) => child.on('exit', (code) => resolve(code)));

async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await ready()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'orkc')));
  repo = await gitRepo('v');
}, 60_000);

afterEach(async () => {
  for (const child of strays.splice(0)) {
    if (!child.pid || child.exitCode !== null) continue;
    const gone = exited(child);
    child.kill('SIGTERM');
    await Promise.race([gone, new Promise((r) => setTimeout(r, 1000))]);
    child.kill('SIGKILL');
  }
});

afterAll(async () => {
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('daemon startup contract', () => {
  it('refuses to serve a home it was handed no lock on', async () => {
    // The whole of what the cutover removed, in one refusal: a daemon that has
    // won nothing cannot serve a graph. It used to be a supported shape — one
    // repository, a socket beside it, no lock, nothing excluding a second of
    // it — and it is what a stale caller would still be trying.
    const { dir } = await home('nolock');
    const { code, out, err } = await run(DAEMON_JS, ['--home', dir, '--repo', repo, '--no-ui']);
    expect(code).toBe(1);
    expect(line(out)).toEqual({
      ork: 'daemon',
      build: BUILD,
      error: {
        code: 'ORK_NO_HOME_LOCK',
        message: expect.stringContaining('--home-lock-fd'),
      },
    });
    // The prose line survives on stderr, where the host's log keeps it.
    expect(err.trim()).toMatch(/^ork-daemon: /);
  }, 20_000);

  it('refuses when the slot it was told holds something else', async () => {
    // A spawn that lost the descriptor on the way. There is no recovering from
    // it: this process would believe it owned a home it does not.
    const { dir } = await home('wrongslot');
    const { code, out } = await run(DAEMON_JS, ['--home', dir, '--home-lock-fd', '2', '--no-ui']);
    expect(code).toBe(1);
    expect(line(out).error.code).toBe('ORK_DAEMON');
  }, 20_000);

  it('prints one hello line, and no credential on it', async () => {
    const { dir, fd } = await home('serving');
    const child = spawn(
      process.execPath,
      [DAEMON_JS, '--home', dir, '--home-lock-fd', String(HOME_LOCK_SLOT), '--repo', repo, '--no-ui'],
      // The lock descriptor in the slot the host uses, exactly as the host
      // hands it over: the position in this array *is* the child's descriptor
      // number.
      { stdio: ['ignore', 'pipe', 'pipe', fd] },
    );
    strays.push(child);
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    await until('hello on stdout', () => out.includes('\n'), 20_000);
    // Exact, not matchObject: the failure line must not have leaked into the
    // hello, and the hello must not have grown a key nothing agreed to.
    //
    // There is no `ui` on it, and that is the point. The host points this
    // process's stdout at `<home>/daemon.log` and walks away, so a bearer here
    // would be a credential on disk for as long as the log is (specification
    // `01M21RJYQP`, decision 4; testing gate 13). The chassis asks for the
    // endpoint over the private socket instead, through the CLI.
    const hello = line(out);
    expect(hello).toEqual({
      ork: 'daemon',
      pid: child.pid,
      socket: homeSocketPath(dir),
      build: BUILD,
      home: dir,
    });
    expect(Object.keys(hello)).not.toContain('ui');

    await until('the socket to answer', () => daemonAlive(homeSocketPath(dir)), 20_000);
    child.kill('SIGTERM');
    expect(await exited(child)).toBe(0);
  }, 40_000);
});
