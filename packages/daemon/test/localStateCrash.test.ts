import { Database } from 'bun:sqlite';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_STATE_FILE, OrkStore, localStatePath, parseServiceDiagnostics, serviceFilePath } from '@ork/core';
import { KILL_POINTS, type KillPoint } from '../src/state/kill.js';
import { LADDER, LEDGER_TABLE } from '../src/state/ladder.js';
import { SCHEMA_TABLES } from '../src/state/schema.js';
import type { LocalStateRecord } from '../src/state/record.js';

/**
 * Fresh initialization, interrupted by a real SIGKILL at each of the seven
 * points the specification names, with real daemons under the real host.
 *
 * Testing gate 7 asks for exactly this and it cannot be faked: a thrown error
 * unwinds and a `process.exit` flushes, and neither is what a crash does. The
 * daemon aims the signal at itself through `ORK_LOCAL_STATE_KILL_AT`, a
 * declared test seam (`src/state/kill.ts`), because the points are a `rename`
 * and an `fsync` apart and nothing outside the process can aim at them.
 *
 * What must hold afterwards is not "it did not crash". It is that the next
 * start reconciles *by file presence*, reaches ready, and leaves a database
 * whose reopened ledger equals the ladder and whose application tables are
 * there — "integrity or file existence alone does not pass".
 *
 * Isolated Ork homes under a temp directory, always. Never `~/.ork`.
 */

const execFileP = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const DAEMON_JS = join(here, '../dist/main.js');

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
    'localStateCrash.test.ts: no ork-service-host built — run `cargo build --bin ork-service-host` ' +
      'in app/src-tauri, or `bun scripts/bundle-resources.mjs`. Skipping the crash suite.',
  );
}

interface HostLine {
  elected: boolean;
  state: string;
  pid: number | null;
  error?: { code: string; message: string };
}

let box: string;
let repo: string;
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

const start = (home: string, env: Record<string, string> = {}, waitMs = '9000') =>
  runHost(
    home,
    ['start', '--repo', repo, '--bun', process.execPath, '--daemon', DAEMON_JS, '--wait-ms', waitMs],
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

/** The one unfinished-or-finished record a home holds, if any. */
function record(home: string): LocalStateRecord | null {
  const root = join(home, 'migrations');
  if (!existsSync(root)) return null;
  const dirs = readdirSync(root);
  if (dirs.length === 0) return null;
  return JSON.parse(readFileSync(join(root, dirs[0]!, 'local-state.json'), 'utf8')) as LocalStateRecord;
}

/** Whether the published database is a database, with the ladder and the tables. */
function published(home: string): { ledger: string[]; tables: string[] } {
  const db = new Database(localStatePath(home), { readwrite: true, create: false });
  try {
    return {
      ledger: db
        .query<{ name: string }, []>(`select name from ${LEDGER_TABLE} order by timestamp`)
        .all()
        .map((r) => r.name),
      tables: db
        .query<{ name: string }, []>("select name from sqlite_master where type = 'table' order by name")
        .all()
        .map((r) => r.name),
    };
  } finally {
    db.close();
  }
}

const staging = (home: string): string[] =>
  readdirSync(home).filter((f) => f.startsWith(`${LOCAL_STATE_FILE}.`) && f.endsWith('.building'));

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-ls-crash-')));
  repo = join(box, 'r');
  await mkdir(repo);
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
}, 120_000);

afterEach(() => {
  for (const child of strays.splice(0)) child.kill('SIGKILL');
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

/** Which of the two files a crash at each point must leave behind. */
const AFTER_RENAME: readonly KillPoint[] = ['renamed', 'pre-parent-fsync', 'published'];

describe.skipIf(HOST === null)('a SIGKILL inside fresh initialization is reconciled by the next start', () => {
  it.each(KILL_POINTS)(
    'reaches ready with the ladder and the application tables after a crash at %s',
    async (point) => {
      const home = join(box, `k-${point}`);
      await mkdir(home, { recursive: true });

      // The crash. The daemon kills itself at the named point, so the host's
      // wait ends with a home that is not ready.
      const killed = await start(home, { ORK_LOCAL_STATE_KILL_AT: point }, '4000');
      expect(killed?.state, `a crash at ${point} must not reach ready`).not.toBe('ready');
      expect(killed?.pid === null || !running(killed!.pid!)).toBe(true);

      // What it left behind is what the next start has to reconcile from.
      const live = existsSync(localStatePath(home));
      const before = record(home);
      expect(before, 'the initial record is durable before any live mutation').not.toBeNull();
      expect(before!.kind).toBe('fresh');
      expect(before!.completedAt, 'an interrupted record is unfinished').toBeNull();
      if (AFTER_RENAME.includes(point)) {
        expect(live, `${point} is after the rename`).toBe(true);
        expect(staging(home), 'the rename moves the file, it does not copy it').toEqual([]);
      } else {
        expect(live, `${point} is before the rename, so no live file may exist`).toBe(false);
      }

      // The next start, with no seam set at all.
      const again = await start(home);
      expect(again?.state, `a start after a crash at ${point} must reach ready`).toBe('ready');

      const found = published(home);
      expect(found.ledger, 'the reopened ledger must equal the ladder').toEqual([...LADDER]);
      for (const table of SCHEMA_TABLES) expect(found.tables).toContain(table);
      expect(found.tables).toContain(LEDGER_TABLE);

      const after = record(home);
      expect(after!.completedAt, 'the record is marked complete').not.toBeNull();
      expect(readdirSync(join(home, 'migrations')), 'one migration, resumed, not a second').toHaveLength(1);
      expect(staging(home), 'no staged file is left behind').toEqual([]);

      await stopService(home);
    },
    120_000,
  );
});
