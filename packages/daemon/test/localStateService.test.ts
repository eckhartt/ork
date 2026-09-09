import { Database } from 'bun:sqlite';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  artifactBuild,
  ORK_LOCAL_STATE_UNAVAILABLE,
  OrkStore,
  controlRoute,
  homeLockPath,
  homeSocketPath,
  localStatePath,
  parseServiceDiagnostics,
  serviceFilePath,
  type ControlHealth,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';
import { LADDER, LEDGER_TABLE } from '../src/state/ladder.js';
import { wholeHomeProgress } from '../src/state/progress.js';

/**
 * Local state as the service surface sees it: a fresh home reaching ready
 * through maintenance, health naming the ledger steps, a control request
 * answered inside whole-home work, and a local-state failure after ready that
 * changes no service state.
 *
 * The elected daemons here are in process, holding a descriptor on the real
 * lock file: the daemon checks that the slot it was handed *is* the lock file
 * (it cannot check that a `flock` is held — no process can), and everything
 * under test is inside one process, so a spawned one would only make the
 * timing unobservable. The crash suite and the last test in this file spawn
 * real processes, where that is the point.
 *
 * Isolated homes under a temp directory, always. Never `~/.ork`.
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

let box: string;
let repo: string;
let n = 0;
const opened: OrkDaemon[] = [];
const held: number[] = [];
const strays: ChildProcess[] = [];

/** One ordinary RPC, as this build, so the admission verdict is what answers. */
function rpc(socketPath: string, op: string): Promise<{ ok: boolean; error?: { code: string } } | null> {
  return new Promise((resolve) => {
    const body = JSON.stringify({ op, args: [] });
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        timeout: 5000,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-ork-build': artifactBuild().id,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.end(body);
  });
}

function control<T>(socketPath: string, path: string): Promise<{ status: number; body: T } | null> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, path, method: 'GET', timeout: 5000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) as T });
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

/** An elected home: the lock file exists and we hold a descriptor on it. */
async function electedHome(name: string): Promise<{ home: string; lockFd: number }> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  return { home, lockFd };
}

async function elect(home: string, lockFd: number, extra: Record<string, unknown> = {}): Promise<OrkDaemon> {
  const daemon = await OrkDaemon.start({ repoRoot: repo, ui: false, home, homeLockFd: lockFd, ...extra });
  opened.push(daemon);
  return daemon;
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-ls-svc-')));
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
}, 120_000);

afterEach(() => {
  for (const child of strays.splice(0)) child.kill('SIGKILL');
});

afterAll(async () => {
  for (const daemon of opened.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('an elected daemon opens this home\'s local state before it admits anything', () => {
  it('builds a fresh home, reaches ready, and names the ledger steps in health', async () => {
    const { home, lockFd } = await electedHome('fresh');
    const daemon = await elect(home, lockFd);

    expect(existsSync(localStatePath(home))).toBe(true);
    expect(daemon.localState?.ledger).toEqual([...LADDER]);
    expect(daemon.localState?.initialized).toBe(true);

    const answer = await control<ControlHealth>(homeSocketPath(home), controlRoute('health'));
    expect(answer?.status).toBe(200);
    expect(answer!.body.state).toBe('ready');
    // "the local-state schema, as the set of ledger step names this build
    // knows" — no longer the empty ladder it was before this ticket.
    expect(answer!.body.localStateSchema).toEqual([...LADDER]);
    expect(answer!.body.localStateSchema.length).toBeGreaterThan(0);

    const doc = parseServiceDiagnostics(readFileSync(serviceFilePath(home), 'utf8'));
    expect(doc?.state).toBe('ready');
  }, 60_000);

  it('answers a health request queued mid-batch before the next batch begins, in maintenance', async () => {
    const { home, lockFd } = await electedHome('batched');
    const socket = homeSocketPath(home);
    const batches = 300;

    // Started, not awaited: what is under test is what the service does while
    // it is still doing whole-home work.
    const starting = OrkDaemon.start({
      repoRoot: repo,
      ui: false,
      home,
      homeLockFd: lockFd,
      localStateBatches: batches,
    });

    let polling = true;
    const seen: string[] = [];
    const refusals: string[] = [];
    const poll = (async () => {
      while (polling) {
        const answer = await control<ControlHealth>(socket, controlRoute('health'));
        if (answer?.status === 200) {
          seen.push(answer.body.state);
          // An ordinary request during whole-home work is turned away by
          // name — decision 4's ORK_SERVICE_MAINTENANCE, not "starting".
          if (answer.body.state === 'maintenance') {
            const turned = await rpc(socket, 'info');
            if (turned?.ok === false && turned.error) refusals.push(turned.error.code);
          }
        }
        await new Promise((r) => setTimeout(r, 1));
      }
    })();

    const daemon = await starting;
    opened.push(daemon);
    polling = false;
    await poll;

    // The state the specification says a fresh initialization runs under, seen
    // from outside while it ran.
    expect(seen, `states observed: ${[...new Set(seen)].join()}`).toContain('maintenance');
    expect(refusals.length, 'no ordinary request was tried during maintenance').toBeGreaterThan(0);
    expect(new Set(refusals), `refusal codes during maintenance: ${[...new Set(refusals)].join()}`).toEqual(
      new Set(['ORK_SERVICE_MAINTENANCE']),
    );

    // And the batch boundaries really were where the answers got in: a stamp
    // strictly inside the run is a health request answered between two
    // batches rather than after all of them.
    const stamps = wholeHomeProgress.healthAnsweredAt;
    expect(stamps.length, 'no control health was answered during whole-home work').toBeGreaterThan(0);
    expect(
      stamps.some((batch) => batch > 0 && batch < batches),
      `health answered at batches ${stamps.join()} of ${batches}`,
    ).toBe(true);

    expect(daemon.localState?.ledger).toEqual([...LADDER]);
  }, 120_000);

  it('answers ORK_LOCAL_STATE_UNAVAILABLE after ready without changing the service state', async () => {
    const { home, lockFd } = await electedHome('after-ready');
    const daemon = await elect(home, lockFd);
    const before = daemon.controlHealth().state;
    expect(before).toBe('ready');

    // A real local-state failure: the table an application query needs is gone
    // out from under it.
    await daemon.localState!.db.schema.dropTable('registrations').execute();

    await expect(daemon.localState!.registrations()).rejects.toMatchObject({
      code: ORK_LOCAL_STATE_UNAVAILABLE,
    });
    expect(daemon.localState!.unavailable).not.toBeNull();

    // "A local-state failure after ready does not change the service state."
    const health = daemon.controlHealth();
    expect(health.state).toBe('ready');
    expect(health.localStateSchema).toEqual([...LADDER]);
    const answer = await control<ControlHealth>(homeSocketPath(home), controlRoute('health'));
    expect(answer?.body.state).toBe('ready');
  }, 60_000);
});

describe('a home held in maintenance by a failed migration stays up and says why', () => {
  it('names the phase and the error in control health, and refuses ordinary requests', async () => {
    const { home, lockFd } = await electedHome('held');
    // A home at the empty ledger — the shorter ledger this build can express —
    // whose upgrade cannot get past its first step, because the table that
    // step builds is already there under a name the ladder did not put it in.
    const db = new Database(localStatePath(home), { create: true });
    db.exec(
      `create table ${LEDGER_TABLE} (name varchar(255) not null primary key, timestamp varchar(255) not null)`,
    );
    db.exec('create table registrations (id text primary key)');
    db.close();
    // A registrations table with no ledger row is refused as foreign; with the
    // ledger table present and empty it is a strict prefix, so the upgrade runs
    // and its one step collides with the table already there.
    const daemon = await elect(home, lockFd);

    // "maintenance fails or is interrupted → maintenance, across restarts,
    // until explicit recovery": the service is up, and it is not ready.
    expect(daemon.state).toBe('maintenance');
    expect(daemon.localState, 'no local state was opened').toBeNull();

    const answer = await control<ControlHealth>(homeSocketPath(home), controlRoute('health'));
    expect(answer?.status).toBe(200);
    expect(answer!.body.state).toBe('maintenance');
    const hold = answer!.body.localStateMigration;
    expect(hold, 'health names the migration holding this home').not.toBeNull();
    expect(hold!.kind).toBe('upgrade');
    expect(hold!.phase).toBe('applying');
    expect(hold!.error.length).toBeGreaterThan(0);
    expect(hold!.migration.length).toBeGreaterThan(0);

    // Ordinary requests are turned away by name while it is held.
    const turned = await rpc(homeSocketPath(home), 'info');
    expect(turned?.ok).toBe(false);
    expect(turned?.error?.code).toBe('ORK_SERVICE_MAINTENANCE');

    // And the backup taken before that step is on disk, intact, with the
    // record naming it and the reason it stopped.
    const dirs = readdirSync(join(home, 'migrations'));
    const record = JSON.parse(
      readFileSync(join(home, 'migrations', dirs[0]!, 'local-state.json'), 'utf8'),
    ) as { backup: { file: string } | null; error: string | null; completedAt: string | null };
    expect(record.backup, 'the backup was taken before the step that failed').not.toBeNull();
    expect(existsSync(join(home, 'migrations', dirs[0]!, record.backup!.file))).toBe(true);
    expect(record.error).not.toBeNull();
    expect(record.completedAt).toBeNull();
  }, 60_000);
});

describe.skipIf(HOST === null)('a spawned service refuses a foreign local state and says why', () => {
  it('records a startup-failure marker naming ORK_LOCAL_STATE_UNAVAILABLE, and preserves the file', async () => {
    const home = join(box, 'foreign');
    await mkdir(home, { recursive: true });
    const foreign = localStatePath(home);
    // Somebody else's SQLite database, with tables and no ork ledger.
    const other = new Database(foreign, { create: true });
    other.exec('create table their_table (a text)');
    other.exec("insert into their_table values ('theirs')");
    other.close();
    const before = readFileSync(foreign);

    const line = await new Promise<Record<string, unknown> | null>((resolve) => {
      const child = spawn(
        HOST!,
        ['start', '--repo', repo, '--bun', process.execPath, '--daemon', DAEMON_JS, '--wait-ms', '6000'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(box, 'no-atc.sock') },
        },
      );
      strays.push(child);
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString()));
      child.stderr.on('data', () => {});
      child.on('close', () => {
        try {
          resolve(JSON.parse(out.split('\n')[0] ?? '') as Record<string, unknown>);
        } catch {
          resolve(null);
        }
      });
    });

    expect(line?.state).not.toBe('ready');

    const doc = parseServiceDiagnostics(readFileSync(serviceFilePath(home), 'utf8'));
    expect(doc?.stop?.kind).toBe('startup-failure');
    expect(doc?.stop?.reason).toContain(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(doc?.stop?.reason).toContain('their_table');

    // Never initialized over: the same bytes, and their table still in it.
    expect(readFileSync(foreign).equals(before)).toBe(true);
    const still = new Database(foreign, { readonly: true, create: false });
    try {
      expect(still.query<{ a: string }, []>('select a from their_table').all()).toEqual([{ a: 'theirs' }]);
      expect(
        still
          .query<{ name: string }, []>(`select name from sqlite_master where name = '${LEDGER_TABLE}'`)
          .all(),
      ).toEqual([]);
    } finally {
      still.close();
    }
  }, 60_000);
});
