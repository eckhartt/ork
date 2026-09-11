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
  ORK_MIGRATION_INCOMPLETE,
  OrkStore,
  artifactBuild,
  homeSocketPath,
  parseServiceDiagnostics,
  readFence,
  serviceFilePath,
  type RepoOpenResult,
  type RpcResponse,
  type SessionOpenResult,
} from '@ork/core';
import { MIGRATION_KILL_POINTS, type MigrationKillPoint } from '../src/state/kill.js';

/**
 * A real SIGKILL inside one repository's conversion, at each boundary decision
 * 9 makes durable (`01M21W89QQ`).
 *
 * Testing gate 10: "Inject failure after every migration checkpoint and after
 * each Git commit before journal publication. Resume must neither lose imports
 * nor clear newly created claims. After conversion but before publication,
 * kill the maintenance host and try opening the repository from another ready
 * home: the durable fence must refuse it."
 *
 * It cannot be faked. A thrown error unwinds through the `finally` that takes
 * the repository out of maintenance; a `process.exit` flushes. Only a process
 * that dies where it stands leaves the fence standing on its own, which is the
 * entire claim the fence makes. So the daemon aims the signal at itself
 * through `ORK_LOCAL_STATE_KILL_AT`, the same declared seam fresh
 * initialization uses.
 *
 * Isolated Ork homes under a temp directory, disposable repositories, always.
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
    'format3Crash.test.ts: no ork-service-host built — run `cargo build --bin ork-service-host` ' +
      'in app/src-tauri, or `bun scripts/bundle-resources.mjs`. Skipping the conversion crash suite.',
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
    ['start', '--repo', repo, '--bun', process.execPath, '--daemon', DAEMON_JS, '--wait-ms', '15000'],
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

function readSafe(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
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

/** A session and a handle on one repository, through a running service. */
async function handleOn(
  socket: string,
  repo: string,
  maintenance = false,
): Promise<{ session: string; handle: string; registration: string }> {
  const opened = ok(await rpc(socket, { op: 'session.open', args: [] })) as SessionOpenResult;
  const repoOpen = ok(
    await rpc(socket, {
      op: 'repo.open',
      args: [{ checkout: repo, ...(maintenance ? { maintenance: true } : {}) }],
      session: opened.session,
    }),
  ) as RepoOpenResult;
  return {
    session: opened.session,
    handle: repoOpen.handle,
    registration: repoOpen.registration.id,
  };
}

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', args, { cwd });
  return stdout.trim();
}

/** A format-2 repository with one claimed ticket on it. */
async function legacyRepo(name: string): Promise<{ repo: string; dataDir: string; node: string }> {
  const repo = join(box, `${name}-${(n += 1)}`);
  await mkdir(repo, { recursive: true });
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  const store = await OrkStore.init(repo);
  const node = await store.createNode({ type: 'feature', title: 'claimed before the cutover' });
  await store.acquireClaim(node.fm.id, 'an-old-worker');
  await writeFile(join(store.dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
  await gitIn(store.dataDir, 'add', '-A');
  await gitIn(
    store.dataDir,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '--quiet',
    '-m',
    'chore: from before the cutover',
  );
  return { repo, dataDir: store.dataDir, node: node.fm.id };
}

/**
 * Ask a daemon to convert, and wait for it to die rather than for an answer.
 *
 * The request never settles: this runtime leaves an HTTP request over a Unix
 * socket whose server was SIGKILLed hanging forever, and the request timeout
 * option does not fire on it. So the signal that the crash happened is the
 * process going away, and that is what is waited on.
 */
async function convertAndDie(socket: string, session: string, handle: string, pid: number): Promise<void> {
  void rpc(socket, { op: 'migration.start', args: [], session, handle }).catch(() => {});
  for (let waited = 0; waited < 30_000 && running(pid); waited += 25) {
    await new Promise((done) => setTimeout(done, 25));
  }
  expect(running(pid), 'the daemon was supposed to kill itself at the named point').toBe(false);
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-fmt3-crash-')));
}, 120_000);

afterEach(() => {
  for (const child of strays.splice(0)) child.kill('SIGKILL');
});

afterAll(async () => {
  // Every service this suite elected lives under `box`, and a graceful stop is
  // not enough for all of them: a resumed daemon asked to drain while its home
  // is about to be deleted can outlive the run, and three were found idling
  // after one. So the sweep reads each home's diagnostics for a PID and ends
  // it — the same belt-and-braces the packaged smoke script keeps.
  const pids = [];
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
    if (!running(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  await rm(box, { recursive: true, force: true });
});

/** What the fence must say after a crash at each point, or null for gone. */
const FENCE_AFTER: Record<MigrationKillPoint, string | null> = {
  'migration-prepared': 'prepared',
  'migration-backed-up': 'backed-up',
  // The commit exists and the fence has not moved: the resume must recognize
  // the commit by its marker rather than replan and refuse its own work.
  'migration-committed': 'backed-up',
  'migration-converted': 'graph-converted',
  'migration-published': 'published',
  'migration-pre-fence-removal': 'published',
  'migration-fence-removed': null,
};

describe.skipIf(HOST === null)('a SIGKILL inside a conversion leaves the fence, and a resume finishes it', () => {
  it.each(MIGRATION_KILL_POINTS)(
    'fences at %s, refuses every ordinary opener, and resumes to a converted repository',
    async (point) => {
      const home = join(box, `home-${point}`);
      await mkdir(home, { recursive: true });
      const legacy = await legacyRepo(`repo-${point}`);
      const commonDir = await realpath(join(legacy.repo, '.git'));

      const first = await start(home, legacy.repo, { ORK_LOCAL_STATE_KILL_AT: point });
      expect(first?.state).toBe('ready');
      const socket = homeSocketPath(home);
      const held = await handleOn(socket, legacy.repo);
      await convertAndDie(socket, held.session, held.handle, first!.pid!);

      // What the crash left on disk. The fence is the whole mechanism: it was
      // written and fsynced before the phase it names, by a process that then
      // died without unwinding.
      const expectedPhase = FENCE_AFTER[point];
      const reading = readFence(commonDir);
      if (expectedPhase === null) {
        expect(reading.kind, `${point} is after the fence is removed`).toBe('none');
      } else {
        expect(reading.kind, `${point} must leave a fence`).toBe('fence');
        expect(reading.kind === 'fence' && reading.fence.phase).toBe(expectedPhase);
        expect(reading.kind === 'fence' && reading.fence.home).toBe(home);

        // Another ready home cannot have the repository, whatever the phase
        // says — `published` included, which is the row that would otherwise
        // look finished.
        const other = join(box, `other-${point}`);
        await mkdir(other, { recursive: true });
        const elsewhere = await start(other, legacy.repo);
        expect(elsewhere?.state).toBe('ready');
        const otherSocket = homeSocketPath(other);
        const session = (ok(
          await rpc(otherSocket, { op: 'session.open', args: [] }),
        ) as SessionOpenResult).session;
        const denied = refusal(
          await rpc(otherSocket, { op: 'repo.open', args: [{ checkout: legacy.repo }], session }),
        );
        expect(denied.code).toBe(ORK_MIGRATION_INCOMPLETE);
        expect(denied.message).toContain(home);
        // And it cannot resume it either: only the owning home may.
        expect(
          refusal(
            await rpc(otherSocket, {
              op: 'repo.open',
              args: [{ checkout: legacy.repo, maintenance: true }],
              session,
            }),
          ).code,
        ).toBe(ORK_MIGRATION_INCOMPLETE);
        await stopService(other);
      }

      // Work created since the crash: a claim taken on the converted graph.
      // A resume that repeated its claim clearing would take this away, and
      // decision 9 says in as many words that it must not.
      let claimedSince: string | null = null;
      if (point === 'migration-converted' || point === 'migration-published') {
        const store = await OrkStore.open(legacy.repo);
        const node = await store.createNode({ type: 'feature', title: 'work created since' });
        await store.acquireClaim(node.fm.id, 'a-new-worker');
        claimedSince = node.fm.id;
      }
      const headBefore = await gitIn(legacy.dataDir, 'rev-parse', 'HEAD');

      // The resume, by the owning home, with no seam set.
      const again = await start(home, legacy.repo);
      expect(again?.state).toBe('ready');
      const resumeSocket = homeSocketPath(home);
      if (expectedPhase !== null) {
        const resumed = await handleOn(resumeSocket, legacy.repo, true);
        const result = ok(
          await rpc(resumeSocket, {
            op: 'migration.start',
            args: [],
            session: resumed.session,
            handle: resumed.handle,
          }),
        ) as { commit: string | null; recognized: boolean; resumed: boolean };
        expect(result.resumed).toBe(true);
        if (point === 'migration-converted' || point === 'migration-published' || point === 'migration-pre-fence-removal') {
          // The commit was already made. It is *recognized* by its marker and
          // its recorded diff, not made a second time.
          expect(result.recognized).toBe(true);
          expect(await gitIn(legacy.dataDir, 'rev-parse', 'HEAD')).toBe(headBefore);
        }
      }

      // Whatever the point, the repository ends up converted, admitted and
      // fence-free, and whatever was claimed since is still claimed.
      expect(readFence(commonDir).kind).toBe('none');
      const manifest = JSON.parse(await readFile(join(legacy.dataDir, 'manifest.json'), 'utf8'));
      expect(manifest.format).toBe(3);
      const after = await handleOn(resumeSocket, legacy.repo);
      const snapshot = ok(
        await rpc(resumeSocket, {
          op: 'snapshot',
          args: [],
          session: after.session,
          handle: after.handle,
        }),
      ) as { nodes: { fm: { id: string; meta?: Record<string, unknown> } }[] };
      const nodeById = (id: string): Record<string, unknown> | undefined => {
        const found = snapshot.nodes.find((node) => node.fm.id === id);
        expect(found, `node ${id} is missing from the converted graph`).toBeDefined();
        return found!.fm.meta;
      };
      expect(nodeById(legacy.node)?.claimed).toBeUndefined();
      expect(nodeById(legacy.node)?.claimToken).toBeUndefined();
      if (claimedSince !== null) {
        // The claim taken after the crash is untouched: a resume recognizes
        // the conversion, it does not run the claim clearing again.
        expect(nodeById(claimedSince)?.claimed).toBe('a-new-worker');
        expect(nodeById(claimedSince)?.claimToken).toMatch(/^[0-9a-f]{64}$/);
      }
      await stopService(home);
    },
    300_000,
  );
});
