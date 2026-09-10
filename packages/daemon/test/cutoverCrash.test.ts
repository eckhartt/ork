import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_SERVICE_MAINTENANCE,
  OrkStore,
  artifactBuild,
  assessMigration,
  findMigration,
  homeSocketPath,
  listMigrations,
  parseServiceDiagnostics,
  readFence,
  serviceFilePath,
  type RpcResponse,
  type SessionOpenResult,
} from '@ork/core';
import { CUTOVER_KILL_POINTS, type CutoverKillPoint } from '../src/state/kill.js';

/**
 * A real SIGKILL inside the whole-home cutover, at each checkpoint decision 9
 * makes durable (`01M21W8AJ4`).
 *
 * Testing gate 10 asks for failure "after every migration checkpoint", and the
 * per-repository half of that is proven next door in `format3Crash.test.ts`.
 * This is the other half: the three points the *cutover* passes, which had
 * names and no test. What each of them has to leave behind is a home that
 * comes back in maintenance rather than ready, a record that says how far it
 * got, and a resume that finishes the batch without importing anything twice
 * or clearing a claim taken since.
 *
 * It cannot be faked. The `finally` in the cutover takes the home out of
 * whole-home maintenance and releases every pin; a thrown error runs it and a
 * SIGKILL does not, and the difference between those two is the entire
 * subject. So the daemon aims the signal at itself through the declared
 * `ORK_LOCAL_STATE_KILL_AT` seam, and this suite waits for the process to go
 * away rather than for an answer — an HTTP request over a Unix socket whose
 * server has been SIGKILLed never settles on this runtime.
 */

const execFileP = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const DAEMON_JS = join(here, '../dist/main.js');
const BUILD = artifactBuild().id;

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
    'cutoverCrash.test.ts: no ork-service-host built — run `bun scripts/bundle-resources.mjs`. ' +
      'Skipping the cutover crash suite.',
  );
}

interface HostLine {
  elected: boolean;
  state: string;
  pid: number | null;
}

let box: string;
let n = 0;
const strays: ChildProcess[] = [];

function runHost(home: string, args: string[], env: Record<string, string> = {}): Promise<HostLine | null> {
  return new Promise((resolve) => {
    const child = spawn(HOST!, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(box, 'no-atc.sock'), ...env },
    });
    strays.push(child);
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', () => {});
    child.on('close', () => {
      try {
        resolve(JSON.parse(out.split('\n')[0] ?? '') as HostLine);
      } catch {
        resolve(null);
      }
    });
  });
}

const start = (home: string, repo: string, env: Record<string, string> = {}) =>
  runHost(
    home,
    ['start', '--repo', repo, '--bun', process.execPath, '--daemon', DAEMON_JS, '--wait-ms', '20000'],
    env,
  );

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function readSafe(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

async function stopService(home: string): Promise<void> {
  const doc = parseServiceDiagnostics(readSafe(serviceFilePath(home)));
  if (doc === null) return;
  try {
    process.kill(doc.pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  for (let i = 0; i < 400 && running(doc.pid); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

function rpc(socketPath: string, body: Record<string, unknown>): Promise<RpcResponse> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-ork-build': BUILD,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()) as RpcResponse);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const ok = (response: RpcResponse): unknown => {
  expect(response.ok, JSON.stringify(response)).toBe(true);
  return (response as { ok: true; result: unknown }).result;
};

const refusal = (response: RpcResponse): { code: string; message: string } => {
  expect(response.ok, JSON.stringify(response)).toBe(false);
  return (response as { ok: false; error: { code: string; message: string } }).error;
};

async function session(socket: string): Promise<string> {
  return (ok(await rpc(socket, { op: 'session.open', args: [] })) as SessionOpenResult).session;
}

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
  });
  return stdout.trim();
}

/** A format-2 repository with a claim and a layout document on it. */
async function legacyRepo(name: string, width: number): Promise<{ repo: string; dataDir: string }> {
  const repo = join(box, `${name}-${(n += 1)}`);
  await mkdir(repo, { recursive: true });
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await gitIn(repo, 'commit', '--allow-empty', '-m', 'init');
  const store = await OrkStore.init(repo);
  const node = await store.createNode({ type: 'feature', title: 'claimed before the cutover' });
  await store.acquireClaim(node.fm.id, 'an-old-worker');
  await mkdir(join(store.dataDir, 'layout'), { recursive: true });
  await writeFile(
    join(store.dataDir, 'layout', 'main.json'),
    JSON.stringify({ split: { width } }, null, 2) + '\n',
  );
  await writeFile(join(store.dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
  await gitIn(store.dataDir, 'add', '-A');
  await gitIn(store.dataDir, 'commit', '--quiet', '-m', 'chore: from before the cutover');
  return { repo, dataDir: store.dataDir };
}

/**
 * Ask a home to cut over, and wait for it to die rather than for an answer.
 *
 * The request never settles: this runtime leaves an HTTP request over a Unix
 * socket whose server was SIGKILLed hanging forever, and the request timeout
 * option does not fire on it.
 */
async function cutOverAndDie(socket: string, id: string, recents: string, pid: number): Promise<void> {
  void rpc(socket, { op: 'cutover.start', args: [{ recents }], session: id }).catch(() => {});
  for (let waited = 0; waited < 40_000 && running(pid); waited += 25) {
    await new Promise((done) => setTimeout(done, 25));
  }
  expect(running(pid), 'the daemon was supposed to kill itself at the named point').toBe(false);
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-cutover-crash-')));
}, 120_000);

afterEach(() => {
  for (const child of strays.splice(0)) child.kill('SIGKILL');
});

afterAll(async () => {
  // A resumed daemon asked to drain while its home is about to be deleted can
  // outlive the run, so the sweep reads each home's diagnostics for a PID and
  // ends it — the same belt-and-braces the packaged smoke script keeps.
  const pids: number[] = [];
  for (const entry of readdirSync(box, { withFileTypes: true, recursive: true })) {
    if (entry.name !== 'service.json' || !entry.isFile()) continue;
    try {
      const pid = JSON.parse(readFileSync(join(entry.parentPath, entry.name), 'utf8')).pid;
      if (typeof pid === 'number' && pid > 0) pids.push(pid);
    } catch {
      /* a home whose diagnostics were never written has nothing to end */
    }
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  for (let waited = 0; waited < 2000 && pids.some((pid) => running(pid)); waited += 50) {
    await new Promise((done) => setTimeout(done, 50));
  }
  for (const pid of pids) {
    if (running(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
  await rm(box, { recursive: true, force: true });
});

/** How far the record must say it got, after a crash at each point. */
const RECORD_AFTER: Record<CutoverKillPoint, string> = {
  'cutover-prepared': 'prepared',
  'cutover-staged': 'staged',
  'cutover-published': 'published',
};

describe.skipIf(HOST === null)('a SIGKILL inside the cutover leaves a home that can be finished', () => {
  it.each(CUTOVER_KILL_POINTS)(
    'stops at %s, comes back in maintenance, and resumes without losing an import or a claim',
    async (point) => {
      const home = join(box, `home-${point}`);
      await mkdir(home, { recursive: true, mode: 0o700 });
      // Alpha is the most recently opened, so its 512px panel is the seed —
      // and the seed is decided at `staged`, from documents the conversions
      // then strip. A resume that recomputed it would find beta's default.
      const alpha = await legacyRepo(`crash-alpha-${point}`, 512);
      const beta = await legacyRepo(`crash-beta-${point}`, 999);
      const recents = join(box, `recents-${point}.json`);
      await writeFile(
        recents,
        JSON.stringify({
          version: 1,
          repos: [
            { path: alpha.repo, name: 'alpha', lastOpened: '2026-09-05T12:00:00.000Z' },
            { path: beta.repo, name: 'beta', lastOpened: '2026-09-01T12:00:00.000Z' },
          ],
        }) + '\n',
      );

      const first = await start(home, alpha.repo, { ORK_LOCAL_STATE_KILL_AT: point });
      expect(first?.state).toBe('ready');
      const socket = homeSocketPath(home);
      await cutOverAndDie(socket, await session(socket), recents, first!.pid!);

      // What the crash left: a record that says how far it got, written and
      // fsynced before the phase it names by a process that then died without
      // unwinding.
      const record = listMigrations(home).find((entry) => entry.kind === 'cutover');
      expect(record, `no cutover record under ${home} after ${point}`).toBeDefined();
      expect(record!.state).toBe(RECORD_AFTER[point]);
      expect(record!.finished).toBe(false);

      // Work created since the crash, where there is a converted graph to
      // create it on. A resume that repeated its claim clearing would take it
      // away, and decision 9 says in as many words that it must not.
      let claimedSince: string | null = null;
      if (point === 'cutover-published') {
        const store = await OrkStore.open(alpha.repo);
        const node = await store.createNode({ type: 'feature', title: 'work created since' });
        await store.acquireClaim(node.fm.id, 'a-new-worker');
        claimedSince = node.fm.id;
      }

      // The home comes back in maintenance, not ready-with-half-a-conversion,
      // and every ordinary request says so.
      const again = await start(home, alpha.repo);
      expect(again?.state).toBe('maintenance');
      const resumeSocket = homeSocketPath(home);
      const id = await session(resumeSocket);
      const denied = refusal(await rpc(resumeSocket, { op: 'state.read', args: [], session: id }));
      expect(denied.code).toBe(ORK_SERVICE_MAINTENANCE);
      expect(denied.message).toMatch(/ork migrate resume/);

      // And the manifest answers about it without asking that service anything.
      const assessment = await assessMigration({ home, migration: findMigration(home, record!.id) });
      expect(assessment.verdict).toBe('resumable');

      // The resume: the same operation, run again.
      const report = ok(
        await rpc(resumeSocket, { op: 'cutover.start', args: [{ recents }], session: id }),
      ) as {
        state: string;
        resumed: boolean;
        published: { registrations: number; views: number } | null;
        seed: { preferences: { panelWidth: number } };
      };
      expect(report.state).toBe('ready');
      expect(report.resumed).toBe(true);

      // Nothing was imported twice and nothing was lost: two registrations,
      // two views, and alpha's 512px panel — the seed decided at `staged`,
      // out of a document that no longer holds it.
      const state = ok(
        await rpc(resumeSocket, { op: 'state.read', args: [], session: id }),
      ) as { preferences: { panelWidth: number } };
      expect(state.preferences.panelWidth).toBe(512);
      if (report.published !== null) {
        expect(report.published.registrations).toBe(2);
        expect(report.published.views).toBe(2);
      }

      // Both branches are converted, unfenced, and the claim taken since the
      // crash is still there.
      for (const repo of [alpha, beta]) {
        expect(JSON.parse(await readFile(join(repo.dataDir, 'manifest.json'), 'utf8')).format).toBe(3);
        expect(readFence(await realpath(join(repo.repo, '.git'))).kind).toBe('none');
      }
      if (claimedSince !== null) {
        const reopened = await OrkStore.open(alpha.repo);
        const node = await reopened.getNode(claimedSince);
        expect((node.fm.meta as Record<string, unknown> | undefined)?.claimed).toBe('a-new-worker');
      }
      expect(listMigrations(home).find((entry) => entry.kind === 'cutover')?.finished).toBe(true);
      await stopService(home);
    },
    240_000,
  );
});
