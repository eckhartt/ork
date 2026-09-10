import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore, homeLockPath } from '@ork/core';
import { OrkDaemon, type DaemonOptions } from '../src/server.js';
import { TETHER_FAULT_ENV } from '../src/state/tethers.js';

const execFileP = promisify(execFile);

/**
 * The tether surface, tested the way the spec rules: a REAL elected daemon on
 * an isolated Ork home, a fake atc socket behind the `ORK_ATC_EVENTS_SOCKET`
 * seam, and the packaged CLI run the way a worker session runs it. Assertions
 * are on what the CLI prints and exits with — the contract the ork-implement
 * skill branches on — and, where the behaviour is not observable from there,
 * on the daemon's own tether table and repository registry.
 *
 * What this file is about since `01M21W88E2`: tethers are **rows in local
 * state**, keyed by the durable agent-session UUID and qualified by
 * registration; both sides are first-wins; verification and the repository pin
 * a verified tether holds are runtime state that a restart does not carry.
 */

// The built CLI, run the way a worker session runs it.
const CLI = join(import.meta.dirname, '..', '..', 'cli', 'dist', 'main.js');

let box: string;
let serial = 0;
const held: number[] = [];

beforeAll(async () => {
  // Realpathed: the daemon canonicalizes every repository it registers, and a
  // fixture comparing common directories has to speak the same names.
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-tether-')));
});

afterAll(async () => {
  for (const fd of held) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** Every home's lock descriptor, so a restart on the same home reuses it. */
const locks = new Map<string, number>();

/**
 * An isolated Ork home, with its lock already held on this process's behalf.
 *
 * One per describe, because the tether table belongs to the home now: a suite
 * that shared one would be asserting against rows another block left behind.
 */
async function freshHome(name: string): Promise<string> {
  const home = join(box, `home-${name}-${(serial += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const fd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(fd);
  locks.set(home, fd);
  return home;
}

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/**
 * Run the CLI. `ATC_SESSION_ID` and `ORK_SOCKET` are stripped by default — the
 * developer running this suite may themselves be inside an atc-hosted worker
 * session, and an inherited id would make these tests dirty exactly the way
 * the tether guard exists to prevent.
 */
function ork(
  args: string[],
  opts: { cwd: string; home: string; env?: Record<string, string> },
): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd: opts.cwd,
        env: {
          ...process.env,
          ATC_SESSION_ID: '',
          ORK_SOCKET: '',
          ORK_HOME: opts.home,
          ...opts.env,
        },
      },
      (err, stdout, stderr) => {
        resolvePromise({
          stdout,
          stderr,
          code: err ? ((err as { code?: number }).code ?? 1) : 0,
        });
      },
    );
  });
}

async function orkJson(
  args: string[],
  opts: { cwd: string; home: string; env?: Record<string, string> },
) {
  const result = await ork([...args, '--json'], opts);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

async function makeRepo(name: string): Promise<string> {
  const repo = join(box, `${name}-${(serial += 1)}`);
  await mkdir(repo, { recursive: true });
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
  return repo;
}

const commonOf = (repo: string): string => join(repo, '.git');

/** A line as atc 2.0.0 writes it (protocol v3, full descriptor). */
function descriptor(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: `s-${id}`,
    cwd: '/tmp',
    state: 'running',
    unread: false,
    lastMsg: 'working',
    agent: 'claude',
    pinned: false,
    lastAttachedAt: 0,
    repoRoot: '/tmp',
    namedBy: 'auto',
    createdAt: 0,
    kind: 'pty',
    alive: true,
    canEject: false,
    ...extra,
  };
}

function line(msg: Record<string, unknown>): string {
  return JSON.stringify({ v: 3, ...msg }) + '\n';
}

function added(id: string, extra: Record<string, unknown> = {}): string {
  return line({ ev: 'SessionAdded', session: descriptor(id, extra) });
}

interface FakeAtc {
  path: string;
  conns: net.Socket[];
  close(): Promise<void>;
}

async function fakeAtc(snapshot: string[], path?: string): Promise<FakeAtc> {
  const sockPath = path ?? join(box, `atc-${(serial += 1)}.sock`);
  const conns: net.Socket[] = [];
  const server = net.createServer((conn) => {
    conns.push(conn);
    conn.on('error', () => {});
    for (const l of snapshot) conn.write(l);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });
  return {
    path: sockPath,
    conns,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of conns) c.destroy();
        server.close(() => resolve());
      }),
  };
}

/** Start an elected daemon on `home` with its atc listener pointed at `atcPath`. */
async function startDaemon(
  home: string,
  atcPath: string,
  opts: Partial<DaemonOptions> = {},
): Promise<OrkDaemon> {
  const before = process.env.ORK_ATC_EVENTS_SOCKET;
  process.env.ORK_ATC_EVENTS_SOCKET = atcPath;
  try {
    return await OrkDaemon.start({
      home,
      homeLockFd: locks.get(home)!,
      ui: false,
      atcResolvePollMs: 25,
      atcResolveDeadlineMs: 500,
      ...opts,
    });
  } finally {
    if (before === undefined) delete process.env.ORK_ATC_EVENTS_SOCKET;
    else process.env.ORK_ATC_EVENTS_SOCKET = before;
  }
}

async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

/** The eviction clock, under the suite's control rather than the wall's. */
function clock() {
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  return {
    schedule: (run: () => void, ms: number): (() => void) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    /** Fire every timer still armed. */
    fire(): number {
      let fired = 0;
      for (const timer of [...timers]) {
        if (timer.cancelled) continue;
        timer.cancelled = true;
        timer.run();
        fired += 1;
      }
      return fired;
    },
  };
}

describe('tethers are repository-qualified, and both sides are first-wins', () => {
  let home: string;
  let repoA: string;
  let repoB: string;
  let atc: FakeAtc;
  let daemon: OrkDaemon;
  let regA: string;
  const nodes: Record<string, string> = {};

  beforeAll(async () => {
    home = await freshHome('qualified');
    repoA = await makeRepo('alpha');
    repoB = await makeRepo('beta');
    atc = await fakeAtc([
      added('a1', { agentSessionID: 'uuid-1' }),
      added('a2', { agentSessionID: 'uuid-2' }),
      added('a3'), // hook not reported in yet
      added('a4'), // hook never reports — the timeout case
      added('a5', { agentSessionID: 'uuid-5' }),
    ]);
    daemon = await startDaemon(home, atc.path);
    await until('atc snapshot', () => daemon.atc.sessions.size === 5);
    for (const [name, repo] of [
      ['A1', repoA],
      ['A2', repoA],
      ['B1', repoB],
      ['B2', repoB],
      ['W1', repoA],
    ] as const) {
      nodes[name] = (await orkJson(['create', 'feature', `Slice ${name}`], { cwd: repo, home })).id;
    }
    // Which registration each repository is: taken from the daemon rather than
    // guessed, because the registration ID is random and opaque by design.
    regA = daemon.registry.contextFor(commonOf(repoA))!.registration.id;
  }, 90_000);

  afterAll(async () => {
    await daemon.stop();
    await atc.close();
  });

  it('tethers in repository A and names the registration the handle carried', async () => {
    const tethered = await orkJson(['tether', nodes.A1!], {
      cwd: repoA,
      home,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(tethered.node).toBe(nodes.A1);
    expect(tethered.agentSessionID).toBe('uuid-1');
    expect(tethered.noop).toBe(false);
    expect(tethered.registration).toBe(regA);
    // Verified on acquisition: the session was resolved against a connected
    // listener's current map, which is what verification means.
    expect(tethered.verified).toBe(true);

    const listed = await orkJson(['tethers'], { cwd: repoA, home });
    expect(listed.atc).toBe('connected');
    const entry = listed.tethers.find((t: any) => t.node === nodes.A1);
    expect(entry).toMatchObject({
      agentSessionID: 'uuid-1',
      registration: regA,
      state: 'running',
      lastMsg: 'working',
      verified: true,
      unusable: null,
      title: 'Slice A1',
    });
    // The repository is named on every row: the listing spans the home.
    expect(entry.repo.length).toBeGreaterThan(0);

    // Persisted where a tether now lives: a row in this home's local state,
    // machine-local and never on the data branch.
    const rows = await daemon.localState!.tethers();
    expect(rows).toContainEqual(
      expect.objectContaining({ agentSessionID: 'uuid-1', node: nodes.A1, registration: regA }),
    );
  });

  it('works from a linked git worktree — one repository, one registration', async () => {
    const wt = join(box, `wt-${(serial += 1)}`);
    await execFileP('git', ['worktree', 'add', wt, '-b', 'wt-branch'], { cwd: repoA });
    cleanups.push(async () => {
      await execFileP('git', ['worktree', 'remove', '--force', wt], { cwd: repoA });
    });

    const tethered = await orkJson(['tether', nodes.W1!], {
      cwd: wt,
      home,
      env: { ATC_SESSION_ID: 'a5' },
    });
    expect(tethered.agentSessionID).toBe('uuid-5');
    expect(tethered.registration).toBe(regA);

    // The same registration from the main checkout, so the same binding: a
    // linked worktree is the same repository and shares one set of tethers.
    const mine = await orkJson(['tether', nodes.W1!], {
      cwd: repoA,
      home,
      env: { ATC_SESSION_ID: 'a5' },
    });
    expect(mine.noop).toBe(true);
    expect(mine.registration).toBe(regA);
  }, 30_000);

  it('refuses this session a second repository without --retether, and moves it with one', async () => {
    // uuid-1 holds A1. The same session tethering in repository B is the
    // subagent case the guard exists for, across repositories this time.
    const refused = await ork(['tether', nodes.B1!, '--json'], {
      cwd: repoB,
      home,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(refused.code).toBe(1);
    const error = JSON.parse(refused.stdout).error;
    expect(error.code).toBe('ORK_TETHERED');
    expect(error.message).toContain(nodes.A1!.slice(0, 10).toLowerCase());
    expect(error.message).toContain('--retether');

    // Nothing moved.
    const before = await orkJson(['tethers'], { cwd: repoA, home });
    const mineBefore = before.tethers.filter((t: any) => t.agentSessionID === 'uuid-1');
    expect(mineBefore).toHaveLength(1);
    expect(mineBefore[0].node).toBe(nodes.A1);

    // …and --retether is the explicit escape that moves it, across the
    // repository boundary as well as within one.
    const moved = await orkJson(['tether', nodes.B1!, '--retether'], {
      cwd: repoB,
      home,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(moved.moved).toBe(true);
    expect(moved.node).toBe(nodes.B1);
    expect(moved.registration).not.toBe(regA);
    const listed = await orkJson(['tethers'], { cwd: repoB, home });
    const mine = listed.tethers.filter((t: any) => t.agentSessionID === 'uuid-1');
    expect(mine).toHaveLength(1);
    expect(mine[0].node).toBe(nodes.B1);
  }, 30_000);

  it('repeats an identical binding as a no-op success', async () => {
    const again = await orkJson(['tether', nodes.B1!], {
      cwd: repoB,
      home,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(again.noop).toBe(true);
    expect(again.moved).toBe(false);
    expect(again.verified).toBe(true);
  });

  it('refuses a retether onto a node another session holds, and preserves both bindings', async () => {
    // uuid-2 takes A2 for itself, so there are two bindings to preserve.
    await orkJson(['tether', nodes.A2!], { cwd: repoA, home, env: { ATC_SESSION_ID: 'a2' } });

    // Node side is FIRST-wins: uuid-1 holds B1, and uuid-2 asking for it —
    // explicitly, with the escape that moves its own binding — is refused.
    const refused = await ork(['tether', nodes.B1!, '--retether', '--json'], {
      cwd: repoB,
      home,
      env: { ATC_SESSION_ID: 'a2' },
    });
    expect(refused.code).toBe(1);
    const error = JSON.parse(refused.stdout).error;
    expect(error.code).toBe('ORK_TETHER_HELD');
    expect(error.message).toContain('--retether does not take it');

    // Both bindings stand: the transaction rolled back rather than half-writing.
    const listed = await orkJson(['tethers'], { cwd: repoB, home });
    const byNode = Object.fromEntries(listed.tethers.map((t: any) => [t.agentSessionID, t.node]));
    expect(byNode['uuid-1']).toBe(nodes.B1);
    expect(byNode['uuid-2']).toBe(nodes.A2);
  }, 30_000);

  it('lists the whole home, and names another repository rather than resolving into it', async () => {
    const listed = await orkJson(['tethers'], { cwd: repoA, home });
    const registrations = new Set(listed.tethers.map((t: any) => t.registration));
    expect(registrations.size).toBeGreaterThan(1);
    // A title is resolved only for the repository this client opened: a node
    // ID resolved against the wrong graph would be a confident wrong answer,
    // and two clones hold matching IDs.
    for (const row of listed.tethers) {
      if (row.registration === regA) continue;
      expect(row.title).toBeNull();
    }
  });

  it('untether clears only the named repository, is idempotent, and leaves the claim intact', async () => {
    const claimed = await orkJson(['claim', nodes.A2!, '--owner', 'somebody'], {
      cwd: repoA,
      home,
    });
    expect(claimed.owner).toBe('somebody');

    const cleared = await orkJson(['untether', nodes.A2!], { cwd: repoA, home });
    expect(cleared.cleared).toBe(1);
    expect(cleared.registration).toBe(regA);

    const listed = await orkJson(['tethers'], { cwd: repoA, home });
    expect(listed.tethers.map((t: any) => t.node)).not.toContain(nodes.A2);
    // uuid-1's tether in the other repository is untouched.
    expect(listed.tethers.map((t: any) => t.node)).toContain(nodes.B1);

    // The claim is graph ownership and has an independent lifetime.
    const info = await orkJson(['claim', nodes.A2!], { cwd: repoA, home });
    expect(info.owner).toBe('somebody');

    // The close-out step must be safe to run against a node nothing holds.
    const again = await orkJson(['untether', nodes.A2!], { cwd: repoA, home });
    expect(again.cleared).toBe(0);
  }, 30_000);

  it('resolves an inherited atc counter to the durable UUID, polling while the hook reports', async () => {
    const pending = ork(['tether', nodes.B2!, '--session', 'a3', '--json'], { cwd: repoB, home });
    // The hook reports in while the daemon is polling.
    setTimeout(() => {
      atc.conns[0]!.write(
        line({ ev: 'SessionState', session: descriptor('a3', { agentSessionID: 'uuid-3' }) }),
      );
    }, 150);
    const result = await pending;
    expect(result.code, result.stdout + result.stderr).toBe(0);
    // Only the UUID is persisted: the counter never reaches a row.
    expect(JSON.parse(result.stdout).agentSessionID).toBe('uuid-3');
    const rows = await daemon.localState!.tethers();
    expect(rows.map((r) => r.agentSessionID)).toContain('uuid-3');
    expect(rows.map((r) => r.agentSessionID)).not.toContain('a3');
  }, 30_000);

  it('fails with ORK_ATC_TIMEOUT when the hook never reports', async () => {
    const result = await ork(['tether', nodes.A1!, '--session', 'a4', '--json'], {
      cwd: repoA,
      home,
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_ATC_TIMEOUT');
  });

  it('fails a restarted atc id immediately with ORK_NO_ATC_SESSION', async () => {
    const started = Date.now();
    const result = await ork(['tether', nodes.A1!, '--json'], {
      cwd: repoA,
      home,
      env: { ATC_SESSION_ID: 'minted-before-the-restart' },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_NO_ATC_SESSION');
    // Immediately: a stale id can never become resolvable, so no polling.
    expect(Date.now() - started).toBeLessThan(450 + 3000);
  });

  it('fails an unknown ref as it does everywhere', async () => {
    const result = await ork(['tether', 'no-such-node-anywhere', '--json'], {
      cwd: repoA,
      home,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_NOT_FOUND');
  });
});

describe('reconciling against the atc snapshot', () => {
  it('removes nothing on a partial snapshot, removes an absent session on a settled one', async () => {
    const home = await freshHome('settle');
    const repo = await makeRepo('settle');
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    cleanups.push(atc.close);
    const daemon = await startDaemon(home, atc.path);
    cleanups.push(() => daemon.stop());
    await until('snapshot', () => daemon.atc.sessions.size === 1);

    const node = (await orkJson(['create', 'feature', 'Held by a ghost'], { cwd: repo, home })).id;
    await orkJson(['tether', node], { cwd: repo, home, env: { ATC_SESSION_ID: 'a1' } });

    // atc restarts with a fleet that no longer contains uuid-1. The moment the
    // first upsert of the new connection lands, the table is a *partial*
    // snapshot: nothing may be removed against it.
    await atc.close();
    await until('lost', () => daemon.atc.connection === 'lost');
    const atc2 = await fakeAtc([added('b9', { agentSessionID: 'uuid-9' })], atc.path);
    cleanups.push(atc2.close);
    await until('reconnected snapshot', () => daemon.atc.agentSessions.has('uuid-9'), 8000);
    expect(
      daemon.tethers.list().map((t) => t.node),
      'a partial snapshot must remove nothing',
    ).toEqual([node]);

    // …and once it settles — 250 ms of quiet on a connected listener — the
    // absent session's tether goes.
    await until('settled reconcile', () => daemon.tethers.list().length === 0, 8000);
    expect((await daemon.localState!.tethers()).length).toBe(0);
  }, 90_000);

  it('keeps every entry while atc is down, unverified', async () => {
    const home = await freshHome('unverified');
    const repo = await makeRepo('unverified');
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    cleanups.push(atc.close);
    const daemon = await startDaemon(home, atc.path);
    cleanups.push(() => daemon.stop());
    await until('snapshot', () => daemon.atc.sessions.size === 1);

    const node = (await orkJson(['create', 'feature', 'Kept, not trusted'], { cwd: repo, home })).id;
    await orkJson(['tether', node], { cwd: repo, home, env: { ATC_SESSION_ID: 'a1' } });

    await atc.close();
    await until('lost', () => daemon.atc.connection === 'lost');

    const listed = await orkJson(['tethers'], { cwd: repo, home });
    expect(listed.atc).toBe('lost');
    expect(listed.tethers).toHaveLength(1);
    expect(listed.tethers[0]).toMatchObject({ node, verified: false, state: null, lastMsg: null });
    const plain = await ork(['tethers'], { cwd: repo, home });
    expect(plain.stdout).toContain('unverified');
  }, 90_000);

  it('removes a live exit in one transaction', async () => {
    const home = await freshHome('exit');
    const repo = await makeRepo('exit');
    const atc = await fakeAtc([
      added('a1', { agentSessionID: 'uuid-1' }),
      added('a2', { agentSessionID: 'uuid-2' }),
    ]);
    cleanups.push(atc.close);
    const daemon = await startDaemon(home, atc.path);
    cleanups.push(() => daemon.stop());
    await until('snapshot', () => daemon.atc.sessions.size === 2);

    const stays = (await orkJson(['create', 'feature', 'Stays'], { cwd: repo, home })).id;
    const goes = (await orkJson(['create', 'feature', 'Goes'], { cwd: repo, home })).id;
    await orkJson(['tether', stays], { cwd: repo, home, env: { ATC_SESSION_ID: 'a1' } });
    await orkJson(['tether', goes], { cwd: repo, home, env: { ATC_SESSION_ID: 'a2' } });

    atc.conns[0]!.write(
      line({
        ev: 'SessionState',
        session: descriptor('a2', { agentSessionID: 'uuid-2', state: 'exited' }),
      }),
    );
    await until('exited tether removed', () => daemon.tethers.get('uuid-2') === undefined, 8000);
    expect(daemon.tethers.list().map((t) => t.node)).toEqual([stays]);

    // Durable, not merely forgotten: a fresh read of the table agrees.
    expect((await daemon.localState!.tethers()).map((r) => r.node)).toEqual([stays]);
  }, 90_000);

  it('marks unverified, reports, and reconciles after storage recovery when the removal fails', async () => {
    const home = await freshHome('fault');
    const repo = await makeRepo('fault');
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    cleanups.push(atc.close);
    const daemon = await startDaemon(home, atc.path, { tetherRetryMs: 100 });
    cleanups.push(() => daemon.stop());
    await until('snapshot', () => daemon.atc.sessions.size === 1);

    const node = (
      await orkJson(['create', 'feature', 'Exits under a bad disk'], { cwd: repo, home })
    ).id;
    await orkJson(['tether', node], { cwd: repo, home, env: { ATC_SESSION_ID: 'a1' } });
    expect(daemon.tethers.get('uuid-1')?.verified).toBe(true);

    // The reported failure, captured where the daemon reports it.
    const said: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      said.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return write(chunk as string, ...(rest as []));
    }) as typeof process.stderr.write;
    cleanups.push(() => {
      process.stderr.write = write;
    });

    process.env[TETHER_FAULT_ENV] = '1';
    cleanups.push(() => {
      delete process.env[TETHER_FAULT_ENV];
    });
    atc.conns[0]!.write(
      line({
        ev: 'SessionState',
        session: descriptor('a1', { agentSessionID: 'uuid-1', state: 'exited' }),
      }),
    );

    // The row could not go, so it stays — but it is unverified from the moment
    // the failure is seen, and nothing presents it as live presence again.
    await until('the failure was reported', () => daemon.tethers.reconcilePending, 8000);
    expect(daemon.tethers.get('uuid-1')?.verified).toBe(false);
    expect(said.join('')).toContain('could not remove');
    const listed = await orkJson(['tethers'], { cwd: repo, home });
    expect(listed.tethers).toHaveLength(1);
    expect(listed.tethers[0].verified).toBe(false);

    // Storage recovers, and the retry — nothing announces a well disk, so the
    // reconcile asks again — finishes what it owed.
    delete process.env[TETHER_FAULT_ENV];
    await until('retry after recovery', () => daemon.tethers.list().length === 0, 10_000);
    expect(daemon.tethers.reconcilePending).toBe(false);
    expect((await daemon.localState!.tethers()).length).toBe(0);
  }, 90_000);
});

describe('a verified tether pins its repository', () => {
  it('holds the context across eviction, gives it back on untether', async () => {
    const evictions = clock();
    const home = await freshHome('pins');
    const repo = await makeRepo('pins');
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    cleanups.push(atc.close);
    const daemon = await startDaemon(home, atc.path, { evictionSchedule: evictions.schedule });
    cleanups.push(() => daemon.stop());
    await until('snapshot', () => daemon.atc.sessions.size === 1);

    const node = (await orkJson(['create', 'feature', 'Pinned by a worker'], { cwd: repo, home })).id;
    await orkJson(['tether', node], { cwd: repo, home, env: { ATC_SESSION_ID: 'a1' } });
    const context = daemon.registry.contextFor(commonOf(repo));
    expect(context, 'the tether holds the repository open').not.toBeNull();
    expect(context!.pins).toBe(1);

    // Every eviction timer this registry armed fires, and none of them may
    // take a tethered repository away.
    evictions.fire();
    expect(daemon.registry.contextFor(commonOf(repo))).toBe(context);
    expect(context!.closed).toBe(false);

    // Removing the tether lets eviction proceed.
    await orkJson(['untether', node], { cwd: repo, home });
    expect(context!.pins).toBe(0);
    evictions.fire();
    await until('evicted', () => daemon.registry.contextFor(commonOf(repo)) === null, 8000);
  }, 90_000);

  it('drops the pin when atc goes, and loads the repository again when a snapshot returns', async () => {
    const evictions = clock();
    const home = await freshHome('reconnect');
    const repo = await makeRepo('reconnect');
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    const daemon = await startDaemon(home, atc.path, { evictionSchedule: evictions.schedule });
    cleanups.push(() => daemon.stop());
    await until('snapshot', () => daemon.atc.sessions.size === 1);

    const node = (await orkJson(['create', 'feature', 'Across a reconnect'], { cwd: repo, home })).id;
    await orkJson(['tether', node], { cwd: repo, home, env: { ATC_SESSION_ID: 'a1' } });
    expect(daemon.registry.contextFor(commonOf(repo))!.pins).toBe(1);

    // atc goes away: unverified, and an unverified tether does not pin — so
    // the repository becomes evictable, and is evicted.
    await atc.close();
    await until('lost', () => daemon.atc.connection === 'lost');
    expect(daemon.tethers.get('uuid-1')?.verified).toBe(false);
    expect(daemon.registry.contextFor(commonOf(repo))!.pins).toBe(0);
    evictions.fire();
    await until('evicted', () => daemon.registry.contextFor(commonOf(repo)) === null, 8000);

    // atc comes back with that session still in the fleet. Nothing holds a
    // handle on this repository any more — the CLI exited long ago — and the
    // settled snapshot loads it anyway, which is what the pin is for.
    const atc2 = await fakeAtc([added('a1b', { agentSessionID: 'uuid-1' })], atc.path);
    cleanups.push(atc2.close);
    await until(
      'the tether reloaded its repository',
      () => daemon.registry.contextFor(commonOf(repo)) !== null,
      10_000,
    );
    expect(daemon.tethers.get('uuid-1')?.verified).toBe(true);
    expect(daemon.registry.contextFor(commonOf(repo))!.pins).toBe(1);
  }, 90_000);
  it('leaves a tether whose repository is gone in place, unusable and pinning nothing', async () => {
    const evictions = clock();
    const home = await freshHome('unusable');
    const repo = await makeRepo('unusable');
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    const daemon = await startDaemon(home, atc.path, { evictionSchedule: evictions.schedule });
    cleanups.push(() => daemon.stop());
    await until('snapshot', () => daemon.atc.sessions.size === 1);

    const node = (await orkJson(['create', 'feature', 'Whose repo vanished'], { cwd: repo, home })).id;
    await orkJson(['tether', node], { cwd: repo, home, env: { ATC_SESSION_ID: 'a1' } });

    // Put the context away first — a live context is pinned as it stands, and
    // what this is about is an acquisition that cannot happen at all.
    await atc.close();
    await until('lost', () => daemon.atc.connection === 'lost');
    evictions.fire();
    await until('evicted', () => daemon.registry.contextFor(commonOf(repo)) === null, 8000);
    await rm(repo, { recursive: true, force: true });

    // The snapshot returns and verifies the session: the tether is real, and
    // the repository it names is not there to be opened. "Repository identity
    // failures make tethers unusable for follow without retargeting them" —
    // so the row stays, the reason is reported, and nothing is pinned.
    const atc2 = await fakeAtc([added('a1b', { agentSessionID: 'uuid-1' })], atc.path);
    cleanups.push(atc2.close);
    await until(
      'the unusable verdict',
      () => daemon.tethers.get('uuid-1')?.unusable !== null,
      10_000,
    );
    expect(daemon.tethers.get('uuid-1')?.node).toBe(node);
    expect(daemon.registry.contextFor(commonOf(repo))).toBeNull();
    expect((await daemon.localState!.tethers()).map((r) => r.node)).toEqual([node]);
  }, 90_000);
});

describe('tethers survive a daemon restart', () => {
  it('comes back unverified, pinning nothing, until a settled snapshot says otherwise', async () => {
    const evictions = clock();
    const home = await freshHome('restart');
    const repo = await makeRepo('restart');
    const atc = await fakeAtc([
      added('a1', { agentSessionID: 'uuid-1' }),
      added('a9', { agentSessionID: 'uuid-9' }),
    ]);
    cleanups.push(atc.close);
    const daemon = await startDaemon(home, atc.path);
    await until('snapshot', () => daemon.atc.sessions.size === 2);

    const kept = (await orkJson(['create', 'feature', 'Longest lived'], { cwd: repo, home })).id;
    const orphan = (await orkJson(['create', 'feature', 'Orphaned by restart'], { cwd: repo, home }))
      .id;
    await orkJson(['tether', kept], { cwd: repo, home, env: { ATC_SESSION_ID: 'a1' } });
    await orkJson(['tether', orphan], { cwd: repo, home, env: { ATC_SESSION_ID: 'a9' } });
    await daemon.stop();
    await atc.close();

    // atc comes back first, with a smaller fleet: uuid-9's session is gone.
    const atc2 = await fakeAtc([added('a1b', { agentSessionID: 'uuid-1' })], atc.path);
    cleanups.push(atc2.close);
    const daemon2 = await startDaemon(home, atc2.path, { evictionSchedule: evictions.schedule });
    cleanups.push(() => daemon2.stop());

    // Read back from the database — both of them — every one unverified and
    // holding no pin, before anything has been able to check.
    expect(daemon2.tethers.list().map((t) => t.node).sort()).toEqual([kept, orphan].sort());
    expect(daemon2.tethers.list().every((t) => !t.verified)).toBe(true);
    expect(daemon2.registry.contextFor(commonOf(repo))).toBeNull();

    // Then the settled snapshot: the survivor is verified, the orphan goes.
    await until('restart reconcile', () => daemon2.tethers.list().length === 1, 8000);
    expect(daemon2.tethers.get('uuid-1')?.node).toBe(kept);
    expect(daemon2.tethers.get('uuid-1')?.verified).toBe(true);

    const listed = await orkJson(['tethers'], { cwd: repo, home });
    expect(listed.atc).toBe('connected');
    expect(listed.tethers).toHaveLength(1);
    expect(listed.tethers[0]).toMatchObject({ node: kept, verified: true, state: 'running' });
  }, 90_000);
});

describe('tether error codes without a service or without atc', () => {
  let home: string;
  let repo: string;
  let node: string;

  beforeAll(async () => {
    home = await freshHome('refusals');
    repo = await makeRepo('refusals');
    const daemon = await startDaemon(home, join(box, `atc-setup-${(serial += 1)}.sock`));
    try {
      node = (await orkJson(['create', 'feature', 'Unreachable'], { cwd: repo, home })).id;
    } finally {
      await daemon.stop();
    }
  }, 90_000);

  /**
   * There is no ORK_NO_DAEMON any more, and that is the change rather than a
   * gap: the CLI has no non-socket client left to fall back to
   * (`01M21W82GR`), so "no daemon owns this repo" is not a state a command can
   * observe — it either reaches a service or fails saying why it could not.
   */
  it('every tether command fails, by name, when the service it is pointed at is not there', async () => {
    const dead = join(box, `dead-${(serial += 1)}.sock`);
    for (const args of [['tether', node], ['untether', node], ['tethers']]) {
      const result = await ork([...args, '--json'], {
        cwd: repo,
        home,
        env: { ATC_SESSION_ID: 'a1', ORK_SOCKET: dead },
      });
      expect(result.code, args.join(' ')).toBe(1);
      expect(JSON.parse(result.stdout).error.code, args.join(' ')).toBe('ORK_SOCKET_OVERRIDE_STALE');
    }
  }, 30_000);

  it('fails ORK_NO_ATC without a connection, and ORK_NO_ATC_SESSION when no session is named', async () => {
    const daemon = await startDaemon(home, join(box, `atc-${(serial += 1)}.sock`)); // nothing listens
    cleanups.push(() => daemon.stop());

    const noAtc = await ork(['tether', node, '--json'], {
      cwd: repo,
      home,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(noAtc.code).toBe(1);
    expect(JSON.parse(noAtc.stdout).error.code).toBe('ORK_NO_ATC');

    // $ATC_SESSION_ID absent (and empty counts as absent) with no --session.
    const noSession = await ork(['tether', node, '--json'], { cwd: repo, home });
    expect(noSession.code).toBe(1);
    expect(JSON.parse(noSession.stdout).error.code).toBe('ORK_NO_ATC_SESSION');

    // untether and tethers still work — housekeeping needs no atc.
    const cleared = await orkJson(['untether', node], { cwd: repo, home });
    expect(cleared.cleared).toBe(0);
    const listed = await orkJson(['tethers'], { cwd: repo, home });
    expect(listed.atc).toBe('never');
    expect(listed.tethers).toEqual([]);
  }, 60_000);
});
