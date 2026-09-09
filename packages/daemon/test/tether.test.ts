import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore, homeLockPath } from '@ork/core';
import { OrkDaemon } from '../src/server.js';
import { TetherTable } from '../src/tethers.js';

const execFileP = promisify(execFile);

/**
 * The CLI tether surface, tested the way the spec rules: a REAL daemon on the
 * repo's default socket (so the CLI finds it exactly as production does,
 * through the git common dir) and a fake atc socket behind the
 * ORK_ATC_EVENTS_SOCKET seam. Assertions are on what the CLI prints and
 * exits with — the contract the ork-implement skill branches on.
 */

// The built CLI, run the way a worker session runs it.
const CLI = join(import.meta.dirname, '..', '..', 'cli', 'dist', 'main.js');

let dir: string;
let serial = 0;
/**
 * The isolated Ork home every daemon in this file is elected on, and the
 * descriptor standing in for its lock.
 *
 * The daemons here used to be per-repository ones the CLI found through the
 * git common dir. The CLI goes through the elected home service now
 * (`01M21W82GR`), so they are elected — which also means this file names its
 * own home rather than letting an `ork` elect one in the user's.
 */
let home: string;
let homeLockFd: number;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ork-tether-'));
  home = join(dir, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  homeLockFd = openSync(homeLockPath(home), 'a', 0o600);
});

afterAll(async () => {
  closeSync(homeLockFd);
  await rm(dir, { recursive: true, force: true });
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/**
 * Run the CLI. ATC_SESSION_ID and ORK_SOCKET are stripped by default — the
 * developer running this suite may themselves be inside an atc-hosted worker
 * session, and an inherited id would make these tests dirty exactly the way
 * the tether guard exists to prevent.
 */
function ork(
  args: string[],
  opts: { cwd: string; env?: Record<string, string> },
): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd: opts.cwd,
        env: { ...process.env, ATC_SESSION_ID: '', ORK_SOCKET: '', ORK_HOME: home, ...opts.env },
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

async function orkJson(args: string[], opts: { cwd: string; env?: Record<string, string> }) {
  const result = await ork([...args, '--json'], opts);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(join(dir, 'repo-'));
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
  return repo;
}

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
  const sockPath = path ?? join(dir, `atc-${serial++}.sock`);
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

/** Start a daemon with its atc listener pointed at `atcPath`. */
async function startDaemon(repo: string, atcPath: string): Promise<OrkDaemon> {
  const before = process.env.ORK_ATC_EVENTS_SOCKET;
  process.env.ORK_ATC_EVENTS_SOCKET = atcPath;
  try {
    const daemon = await OrkDaemon.start({
      repoRoot: repo,
      home,
      homeLockFd,
      ui: false,
      atcResolvePollMs: 25,
      atcResolveDeadlineMs: 500,
    });
    return daemon;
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

describe('ork tether over a live daemon and a fake atc', () => {
  let repo: string;
  let atc: FakeAtc;
  let daemon: OrkDaemon;
  const nodes: Record<string, string> = {};

  beforeAll(async () => {
    repo = await makeRepo();
    atc = await fakeAtc([
      added('a1', { agentSessionID: 'uuid-1' }),
      added('a2', { agentSessionID: 'uuid-2' }),
      added('a3'), // hook not reported in yet
      added('a4'), // hook never reports — the timeout case
      added('a5', { agentSessionID: 'uuid-5' }),
    ]);
    daemon = await startDaemon(repo, atc.path);
    await until('atc snapshot', () => daemon.atc.sessions.size === 5);
    for (const name of ['Alpha slice', 'Beta slice', 'Gamma slice', 'Worktree slice']) {
      const made = await orkJson(['create', 'feature', name], { cwd: repo });
      nodes[name] = made.id;
    }
  }, 20_000);

  afterAll(async () => {
    await daemon.stop();
    await atc.close();
  });

  it('tethers from $ATC_SESSION_ID and lists it with the session state', async () => {
    const tethered = await orkJson(['tether', nodes['Alpha slice']], {
      cwd: repo,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(tethered.node).toBe(nodes['Alpha slice']);
    expect(tethered.agentSessionID).toBe('uuid-1');
    expect(tethered.noop).toBe(false);

    const listed = await orkJson(['tethers'], { cwd: repo });
    expect(listed.atc).toBe('connected');
    const entry = listed.tethers.find((t: any) => t.node === nodes['Alpha slice']);
    expect(entry).toMatchObject({
      agentSessionID: 'uuid-1',
      state: 'running',
      lastMsg: 'working',
      verified: true,
      title: 'Alpha slice',
    });

    // The human-readable listing carries title, short id and state.
    const plain = await ork(['tethers'], { cwd: repo });
    expect(plain.stdout).toContain('Alpha slice');
    expect(plain.stdout).toContain('running');

    // Persisted, versioned, beside the socket — machine-local, never a node
    // file. Beside the *home's* socket now that the daemon is the elected one,
    // which is also where the shared-daemon design puts it: one table per home
    // and one atc listener, not one per repository (`01M21RJYQP`, decision 8).
    const file = JSON.parse(await readFile(join(home, 'tethers.json'), 'utf8'));
    expect(file.v).toBe(1);
    expect(file.tethers).toContainEqual(
      expect.objectContaining({ agentSessionID: 'uuid-1', node: nodes['Alpha slice'] }),
    );
  });

  it('works from a linked git worktree — the regression the spec requires', async () => {
    const wt = join(dir, `wt-${serial++}`);
    await execFileP('git', ['worktree', 'add', wt, '-b', 'wt-branch'], { cwd: repo });
    cleanups.push(async () => {
      await execFileP('git', ['worktree', 'remove', '--force', wt], { cwd: repo });
    });

    const tethered = await orkJson(['tether', nodes['Worktree slice']], {
      cwd: wt,
      env: { ATC_SESSION_ID: 'a5' },
    });
    expect(tethered.agentSessionID).toBe('uuid-5');

    // And the listing reaches the same host daemon from the worktree too.
    const listed = await orkJson(['tethers'], { cwd: wt });
    expect(listed.tethers.map((t: any) => t.node)).toContain(nodes['Worktree slice']);
  });

  it('refuses a second node with ORK_TETHERED naming the held node, moves with --retether, no-ops on the same node', async () => {
    // uuid-1 holds Alpha from the first test. A different node is refused …
    const refused = await ork(['tether', nodes['Beta slice'], '--json'], {
      cwd: repo,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(refused.code).toBe(1);
    const error = JSON.parse(refused.stdout).error;
    expect(error.code).toBe('ORK_TETHERED');
    expect(error.message).toContain(nodes['Alpha slice'].slice(0, 10).toLowerCase());
    expect(error.message).toContain('Alpha slice');
    expect(error.message).toContain('--retether');

    // … the same node is a no-op success, so worker restarts are safe …
    const again = await orkJson(['tether', nodes['Alpha slice']], {
      cwd: repo,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(again.noop).toBe(true);

    // … and --retether is the explicit escape that moves it.
    const moved = await orkJson(['tether', nodes['Beta slice'], '--retether'], {
      cwd: repo,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(moved.moved).toBe(true);
    const listed = await orkJson(['tethers'], { cwd: repo });
    const mine = listed.tethers.filter((t: any) => t.agentSessionID === 'uuid-1');
    expect(mine).toHaveLength(1);
    expect(mine[0].node).toBe(nodes['Beta slice']);
  });

  it('node side is last-wins: a new session displaces the holder, who is then free', async () => {
    // uuid-2 takes Beta from uuid-1 — silently, the newest worker wins.
    await orkJson(['tether', nodes['Beta slice']], { cwd: repo, env: { ATC_SESSION_ID: 'a2' } });
    const listed = await orkJson(['tethers'], { cwd: repo });
    const beta = listed.tethers.filter((t: any) => t.node === nodes['Beta slice']);
    expect(beta).toHaveLength(1);
    expect(beta[0].agentSessionID).toBe('uuid-2');

    // The displaced session holds nothing, so it tethers elsewhere WITHOUT --retether.
    const free = await orkJson(['tether', nodes['Gamma slice']], {
      cwd: repo,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(free.agentSessionID).toBe('uuid-1');
    expect(free.noop).toBe(false);
  });

  it('untether clears the node whoever holds it, and is idempotent', async () => {
    const cleared = await orkJson(['untether', nodes['Beta slice']], { cwd: repo });
    expect(cleared.cleared).toBe(1);
    const listed = await orkJson(['tethers'], { cwd: repo });
    expect(listed.tethers.map((t: any) => t.node)).not.toContain(nodes['Beta slice']);

    // The close-out step must be safe to run against a node nothing holds.
    const again = await orkJson(['untether', nodes['Beta slice']], { cwd: repo });
    expect(again.cleared).toBe(0);
  });

  it('--session polls until the hook reports, then tethers', async () => {
    const pending = ork(['tether', nodes['Worktree slice'], '--session', 'a3', '--retether', '--json'], {
      cwd: repo,
    });
    // The hook reports in while the daemon is polling.
    setTimeout(() => {
      atc.conns[0].write(
        line({ ev: 'SessionState', session: descriptor('a3', { agentSessionID: 'uuid-3' }) }),
      );
    }, 150);
    const result = await pending;
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).agentSessionID).toBe('uuid-3');
  });

  it('--session fails with ORK_ATC_TIMEOUT when the hook never reports', async () => {
    const result = await ork(['tether', nodes['Gamma slice'], '--session', 'a4', '--json'], {
      cwd: repo,
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_ATC_TIMEOUT');
  });

  it('a stale id fails immediately with ORK_NO_ATC_SESSION', async () => {
    const started = Date.now();
    const result = await ork(['tether', nodes['Gamma slice'], '--json'], {
      cwd: repo,
      env: { ATC_SESSION_ID: 'minted-before-the-restart' },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_NO_ATC_SESSION');
    // Immediately: a stale id can never become resolvable, so no polling.
    expect(Date.now() - started).toBeLessThan(450 + 2000); // CLI startup, not the 500ms deadline plus slack
  });

  it('an unknown ref fails as it does everywhere', async () => {
    const result = await ork(['tether', 'no-such-node-anywhere', '--json'], {
      cwd: repo,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_NOT_FOUND');
  });
});

describe('tether lifecycle: exits, disconnects, daemon restarts', () => {
  let repo: string;
  let node1: string;
  let node9: string;
  let nodeX: string;

  beforeAll(async () => {
    repo = await makeRepo();
    // The tether table belongs to the home, not to a repository, so the rows
    // the describe above left would still bind `uuid-1`. Clear it while
    // nothing holds it open — this describe is about the lifecycle from empty.
    await rm(join(home, 'tethers.json'), { force: true });
  }, 20_000);

  it('clears the tether when the session exits, keeps-but-unverifies while atc is down, and survives a daemon restart', async () => {
    const atc = await fakeAtc([
      added('a1', { agentSessionID: 'uuid-1' }),
      added('a2', { agentSessionID: 'uuid-2' }),
      added('a9', { agentSessionID: 'uuid-9' }),
    ]);
    const daemon = await startDaemon(repo, atc.path);
    let stopped = false;
    cleanups.push(async () => {
      if (!stopped) await daemon.stop();
    });
    await until('snapshot', () => daemon.atc.sessions.size === 3);

    node1 = (await orkJson(['create', 'feature', 'Longest lived'], { cwd: repo })).id;
    node9 = (await orkJson(['create', 'feature', 'Orphaned by restart'], { cwd: repo })).id;
    nodeX = (await orkJson(['create', 'feature', 'Killed under me'], { cwd: repo })).id;
    await orkJson(['tether', node1], { cwd: repo, env: { ATC_SESSION_ID: 'a1' } });
    await orkJson(['tether', node9], { cwd: repo, env: { ATC_SESSION_ID: 'a9' } });
    await orkJson(['tether', nodeX], { cwd: repo, env: { ATC_SESSION_ID: 'a2' } });

    // The session dies: state:"exited" arrives, and the reconcile clears it.
    atc.conns[0].write(
      line({ ev: 'SessionState', session: descriptor('a2', { agentSessionID: 'uuid-2', state: 'exited' }) }),
    );
    await until('exited tether cleared', () => daemon.tethers.get('uuid-2') === undefined);
    expect(daemon.tethers.list().map((t) => t.node).sort()).toEqual([node1, node9].sort());

    // atc goes away entirely: the table is KEPT, but nothing can verify it.
    await atc.close();
    await until('lost', () => daemon.atc.connection === 'lost');
    const unverified = await orkJson(['tethers'], { cwd: repo });
    expect(unverified.atc).toBe('lost');
    expect(unverified.tethers).toHaveLength(2);
    for (const entry of unverified.tethers) {
      expect(entry.verified).toBe(false);
      expect(entry.state).toBeNull();
      expect(entry.lastMsg).toBeNull();
    }
    const plain = await ork(['tethers'], { cwd: repo });
    expect(plain.stdout).toContain('unverified');

    // Losing atc cleared nothing — and neither does restarting the daemon.
    await daemon.stop();
    stopped = true;

    // atc comes back first, with a smaller fleet: uuid-9's session is gone.
    const atc2 = await fakeAtc([added('a1b', { agentSessionID: 'uuid-1' })], atc.path);
    cleanups.push(atc2.close);
    const daemon2 = await startDaemon(repo, atc2.path);
    cleanups.push(() => daemon2.stop());

    // Preserved from tethers.json, then reconciled against the next snapshot.
    expect(daemon2.tethers.list().map((t) => t.node).sort()).toEqual([node1, node9].sort());
    await until('restart reconcile', () => daemon2.tethers.list().length === 1);
    expect(daemon2.tethers.get('uuid-1')?.node).toBe(node1);

    const listed = await orkJson(['tethers'], { cwd: repo });
    expect(listed.atc).toBe('connected');
    expect(listed.tethers).toHaveLength(1);
    expect(listed.tethers[0]).toMatchObject({ node: node1, verified: true, state: 'running' });
  }, 30_000);
});

describe('tether error codes without a service or without atc', () => {
  let repo: string;
  let node: string;

  beforeAll(async () => {
    repo = await makeRepo();
    const daemon = await startDaemon(repo, join(dir, `atc-setup-${serial++}.sock`));
    try {
      node = (await orkJson(['create', 'feature', 'Unreachable'], { cwd: repo })).id;
    } finally {
      await daemon.stop();
    }
    // The tether table belongs to the home, not to a repository, so the rows
    // the describes above left behind would still be here. This one is about
    // an *empty* table; clear it while nothing is holding it open.
    await rm(join(home, 'tethers.json'), { force: true });
  }, 20_000);

  /**
   * There is no ORK_NO_DAEMON any more, and that is the change rather than a
   * gap: the CLI has no non-socket client left to fall back to
   * (`01M21W82GR`), so "no daemon owns this repo" is not a state a command can
   * observe — it either reaches a service or fails saying why it could not.
   * A dead `ORK_SOCKET` is the cheapest way to be sure of the second, and it
   * is refused by name rather than treated as permission to do something else.
   */
  it('every tether command fails, by name, when the service it is pointed at is not there', async () => {
    const dead = join(dir, `dead-${serial++}.sock`);
    for (const args of [
      ['tether', node],
      ['untether', node],
      ['tethers'],
    ]) {
      const result = await ork([...args, '--json'], {
        cwd: repo,
        env: { ATC_SESSION_ID: 'a1', ORK_SOCKET: dead },
      });
      expect(result.code, args.join(' ')).toBe(1);
      expect(JSON.parse(result.stdout).error.code, args.join(' ')).toBe(
        'ORK_SOCKET_OVERRIDE_STALE',
      );
    }
  });

  it('fails ORK_NO_ATC when the daemon holds no atc connection, and ORK_NO_ATC_SESSION when no session is named', async () => {
    const daemon = await startDaemon(repo, join(dir, `atc-${serial++}.sock`)); // nothing listens
    cleanups.push(() => daemon.stop());

    const noAtc = await ork(['tether', node, '--json'], {
      cwd: repo,
      env: { ATC_SESSION_ID: 'a1' },
    });
    expect(noAtc.code).toBe(1);
    expect(JSON.parse(noAtc.stdout).error.code).toBe('ORK_NO_ATC');

    // $ATC_SESSION_ID absent (and empty counts as absent) with no --session.
    const noSession = await ork(['tether', node, '--json'], { cwd: repo });
    expect(noSession.code).toBe(1);
    expect(JSON.parse(noSession.stdout).error.code).toBe('ORK_NO_ATC_SESSION');

    // untether and tethers still work — housekeeping needs no atc.
    const cleared = await orkJson(['untether', node], { cwd: repo });
    expect(cleared.cleared).toBe(0);
    const listed = await orkJson(['tethers'], { cwd: repo });
    expect(listed.atc).toBe('never');
    expect(listed.tethers).toEqual([]);
  });
});

describe('TetherTable persistence', () => {
  it('starts empty on a corrupt file and rewrites it whole on the next tether', async () => {
    const path = join(dir, `tethers-${serial++}.json`);
    await writeFile(path, 'not json {', 'utf8');
    const table = new TetherTable(path);
    await table.load();
    expect(table.list()).toEqual([]);
    await table.tether('uuid-1', 'node-1', false);
    const doc = JSON.parse(await readFile(path, 'utf8'));
    expect(doc.v).toBe(1);
    expect(doc.tethers).toHaveLength(1);
  });

  it('keeps well-formed rows and drops malformed ones on load', async () => {
    const path = join(dir, `tethers-${serial++}.json`);
    await writeFile(
      path,
      JSON.stringify({
        v: 1,
        tethers: [
          { agentSessionID: 'uuid-1', node: 'node-1', createdAt: '2026-01-01T00:00:00Z' },
          { agentSessionID: '', node: 'node-2' },
          { node: 'node-3' },
          'garbage',
        ],
      }),
      'utf8',
    );
    const table = new TetherTable(path);
    await table.load();
    expect(table.list()).toEqual([
      { agentSessionID: 'uuid-1', node: 'node-1', createdAt: '2026-01-01T00:00:00Z' },
    ]);
  });
});
