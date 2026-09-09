import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore, artifactBuild, homeOf } from '@ork/core';
import { daemonAlive } from '../src/claim.js';

/**
 * The startup contract of the built entries: exactly one JSON line on stdout,
 * exit code to match, typed error codes the chassis can branch on. Spawned the
 * way the chassis spawns them — node against dist — because the contract lives
 * on the process boundary, not in the API; `npm test` builds first so dist
 * cannot lag behind src.
 */

const execFileP = promisify(execFile);

/**
 * The build every entry names on its one stdout line. These entries and this
 * suite are artifacts of the same checkout build, so the value is exact rather
 * than a matcher — an entry that named another build would be a bundler bug.
 */
const BUILD = artifactBuild().id;

const DIST = join(dirname(fileURLToPath(import.meta.url)), '../dist');
const DAEMON_JS = join(DIST, 'main.js');
const INIT_JS = join(DIST, 'init.js');

// Short paths on purpose — see lifecycle.test.ts: the repo path is most of the
// sun_path budget, and the one daemon here that binds must really bind.
let box: string;
let nonRepo: string;
let plainDir: string;
let bareRepo: string;
let servingRepo: string;
let freshRepo: string;
let hostRepo: string;
let socketPath: string;
const strays: ChildProcess[] = [];

async function gitRepo(name: string): Promise<string> {
  const repo = join(box, name);
  await mkdir(repo);
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  return repo;
}

/** Run an entry to completion, the way the chassis would, and keep everything. */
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
  nonRepo = join(box, 'n');
  await mkdir(nonRepo);
  // A second plain directory: `nonRepo` has to stay one for the refusals.
  plainDir = join(box, 'p');
  await mkdir(plainDir);
  bareRepo = await gitRepo('g');
  freshRepo = await gitRepo('f');
  hostRepo = await gitRepo('h');
  servingRepo = await gitRepo('v');
  const store = await OrkStore.init(servingRepo);
  socketPath = join(dirname(store.dataDir), 'ork.sock');
});

afterEach(async () => {
  for (const child of strays.splice(0)) {
    if (!child.pid || child.exitCode !== null) continue;
    const gone = exited(child);
    child.kill('SIGTERM');
    await Promise.race([gone, new Promise((r) => setTimeout(r, 1000))]);
    child.kill('SIGKILL');
  }
  await rm(socketPath, { force: true });
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe('daemon startup contract', () => {
  it('reports the not-a-repository code against a plain directory', async () => {
    const { code, out, err } = await run(DAEMON_JS, ['--repo', nonRepo, '--no-ui']);
    expect(code).toBe(1);
    expect(line(out)).toEqual({
      ork: 'daemon',
      build: BUILD,
      error: { code: 'ORK_NO_REPO', message: expect.stringContaining(nonRepo) },
    });
    // The prose line survives for the chassis to forward.
    expect(err.trim()).toMatch(/^ork-daemon: /);
  }, 15000);

  it('reports the not-initialized code against a repo without a graph', async () => {
    const { code, out } = await run(DAEMON_JS, ['--repo', bareRepo, '--no-ui']);
    expect(code).toBe(1);
    expect(line(out)).toEqual({
      ork: 'daemon',
      build: BUILD,
      error: { code: 'ORK_NOT_INITIALIZED', message: expect.stringContaining('ork init') },
    });
  }, 15000);

  it('prints the hello line, shape unchanged, against a valid repo', async () => {
    const child = spawn(process.execPath, [DAEMON_JS, '--repo', servingRepo, '--no-ui'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    strays.push(child);
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    await until('hello on stdout', () => out.includes('\n'));
    // Exact, not matchObject: the failure line must not have leaked into the
    // hello, and the hello must not have grown keys the chassis never agreed
    // to. `ui` is explicitly null under --no-ui, and that is part of the shape;
    // `build` is this artifact's build ID, which every entry now names, and
    // `home` is the canonical ork home it belongs to — the value a client
    // compares an explicit ORK_SOCKET against.
    expect(line(out)).toEqual({
      ork: 'daemon',
      pid: child.pid,
      socket: socketPath,
      ui: null,
      build: BUILD,
      home: homeOf(),
    });

    child.kill('SIGTERM');
    expect(await exited(child)).toBe(0);
  }, 15000);

  it('falls back to the generic ORK_DAEMON code when the failure carries no typed one', async () => {
    const live = spawn(process.execPath, [DAEMON_JS, '--repo', servingRepo, '--no-ui'], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    strays.push(live);
    await until('the daemon to serve', () => daemonAlive(socketPath));

    const { code, out, err } = await run(DAEMON_JS, ['--repo', servingRepo, '--no-ui']);
    expect(code).toBe(1);
    expect(line(out)).toEqual({
      ork: 'daemon',
      build: BUILD,
      error: {
        code: 'ORK_DAEMON',
        message: `another ork daemon is already serving ${socketPath}`,
      },
    });
    expect(err.trim()).toBe(`ork-daemon: another ork daemon is already serving ${socketPath}`);

    live.kill('SIGTERM');
    await exited(live);
  }, 20000);
});

describe('one-shot initializer', () => {
  it('creates the graph in a fresh repo and is a no-op the second time', async () => {
    const first = await run(INIT_JS, ['--repo', freshRepo]);
    expect(first.code).toBe(0);
    expect(line(first.out)).toEqual({ ork: 'init', ok: true, build: BUILD });
    // Really initialized: the daemon's own gate now passes.
    await expect(OrkStore.open(freshRepo)).resolves.toBeTruthy();

    const again = await run(INIT_JS, ['--repo', freshRepo]);
    expect(again.code).toBe(0);
    expect(line(again.out)).toEqual({ ork: 'init', ok: true, build: BUILD });
  }, 15000);

  it('reports the typed failure against a plain directory', async () => {
    const { code, out } = await run(INIT_JS, ['--repo', nonRepo]);
    expect(code).toBe(1);
    expect(line(out)).toEqual({
      ork: 'init',
      build: BUILD,
      ok: false,
      error: { code: 'ORK_NO_REPO', message: expect.stringContaining(nonRepo) },
    });
  }, 15000);

  it('makes the repository too, when told it may', async () => {
    const { code, out } = await run(INIT_JS, ['--repo', plainDir, '--create-repo']);
    expect(code).toBe(0);
    expect(line(out)).toEqual({ ork: 'init', ok: true, build: BUILD });
    // Both acts, in the order the offer names them: a repository of its own,
    // and the graph on it.
    const { stdout } = await execFileP('git', ['rev-parse', '--show-toplevel'], { cwd: plainDir });
    expect(stdout.trim()).toBe(plainDir);
    await expect(OrkStore.open(plainDir)).resolves.toBeTruthy();
  }, 20000);

  it('leaves a folder that is already inside a repository as it found it', async () => {
    // The flag is permission to make a repository where there is none, never
    // to nest one: the graph belongs to the repo the folder is already in.
    const inside = join(hostRepo, 'sub');
    await mkdir(inside);
    const before = await execFileP('git', ['rev-parse', 'HEAD'], { cwd: hostRepo });

    const { code, out } = await run(INIT_JS, ['--repo', inside, '--create-repo']);
    expect(code).toBe(0);
    expect(line(out)).toEqual({ ork: 'init', ok: true, build: BUILD });
    expect(existsSync(join(inside, '.git'))).toBe(false);
    expect((await execFileP('git', ['rev-parse', 'HEAD'], { cwd: hostRepo })).stdout).toBe(
      before.stdout,
    );
    await expect(OrkStore.open(hostRepo)).resolves.toBeTruthy();
  }, 20000);
});
