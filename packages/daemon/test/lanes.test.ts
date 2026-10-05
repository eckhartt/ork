import { execFile, execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_HANDLE_INVALID,
  ORK_REPO_FAILED,
  ORK_REPO_OWNED_ELSEWHERE,
  ORK_REPO_UNAVAILABLE,
  OrkStore,
  artifactBuild,
  homeLockPath,
  homeSocketPath,
  repoLockPath,
  type RepoOpenResult,
  type RpcResponse,
  type ServerEvent,
  type SessionOpenResult,
} from '@ork/core';
import { OrkDaemon, type DaemonOptions } from '../src/server.js';
import { repoLockHeld } from '../src/repo/lock.js';

/**
 * Independent repository lanes, pins and eviction (`01M21W83YT`).
 *
 * The whole of this ticket is about what one repository can do to another, so
 * almost everything here holds two repositories at once and asks what the
 * second one can still do. Three fixtures make that askable:
 *
 * - **A `git` that blocks until a file appears**, on this suite's PATH and
 *   delegating to the real one for everything it is not asked to hold. It is
 *   how a credential prompt or a stalled sync is held still long enough to
 *   check on somebody else, rather than raced.
 * - **An eviction clock the test owns.** The scheduler is injected, so the
 *   thirty seconds are never spent and, more importantly, the instant a pin
 *   and an eviction contend is a thing this file chooses. "Exercise
 *   pin/eviction races using controlled time, not wall-clock sleeps"
 *   (specification `01M21RJYQP`, testing gate 2).
 * - **No UI session anywhere near the eviction tests.** The same gate: a
 *   count-only subscription pins every repository the UI has open, so an
 *   eviction race is a CLI-only scenario and a fixture with a window in it
 *   would be testing nothing.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;
/** The real git, resolved before this suite puts its own on PATH. */
const REAL_GIT = execFileSync('/usr/bin/env', ['sh', '-c', 'command -v git'], {
  encoding: 'utf8',
}).trim();

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held: number[] = [];
const sockets: WebSocket[] = [];
/** Every gate this suite opened, so a failing test cannot leave git blocked. */
const gates: string[] = [];

function rpc(socketPath: string, body: Record<string, unknown>): Promise<RpcResponse> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        timeout: 60_000,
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
    req.on('timeout', () => req.destroy(new Error('rpc timeout')));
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

/**
 * The eviction clock, owned by the test.
 *
 * `fire` runs the timers that are still armed. `dequeued` runs one whether or
 * not it was cancelled, which is the race that matters: a timer callback the
 * event loop had already taken off the queue cannot be cancelled, so the
 * standing down has to happen inside the callback.
 */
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
    get armed(): number {
      return timers.filter((timer) => !timer.cancelled).length;
    },
    /** The delays this registry asked for, in order. */
    get delays(): number[] {
      return timers.map((timer) => timer.ms);
    },
    /** The most recently scheduled timer, armed or not. */
    last(): { run: () => void; cancelled: boolean } {
      const timer = timers[timers.length - 1];
      if (timer === undefined) throw new Error('nothing was scheduled');
      return timer;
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

type Clock = ReturnType<typeof clock>;

async function elect(name: string, opts: Partial<DaemonOptions> = {}): Promise<OrkDaemon> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  const daemon = await OrkDaemon.start({ ui: false, ...opts, home, homeLockFd: lockFd });
  daemons.push(daemon);
  return daemon;
}

async function makeRepo(name: string): Promise<string> {
  const repo = join(box, `${name}-${(n += 1)}`);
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
const dataOf = (repo: string): string => join(repo, '.git', 'ork', 'worktree');

async function session(socket: string): Promise<string> {
  const opened = ok(await rpc(socket, { op: 'session.open', args: [] })) as SessionOpenResult;
  return opened.session;
}

const open = async (socket: string, id: string, repo: string): Promise<RepoOpenResult> =>
  ok(await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id })) as RepoOpenResult;

/**
 * Give a repository an origin its push will reach, so that `sync` gets as far
 * as the `git push` this suite blocks.
 */
function giveOrigin(repo: string): string {
  const bare = join(box, `bare-${(n += 1)}.git`);
  execFileSync(REAL_GIT, ['init', '--bare', '--quiet', bare]);
  execFileSync(REAL_GIT, ['-C', dataOf(repo), 'remote', 'add', 'origin', bare]);
  return bare;
}

/** Hold `git push` in this repository until the returned release is called. */
function stallPush(repo: string): { started: () => boolean; release: () => void } {
  const gate = join(box, `gate-${(n += 1)}`);
  const marker = join(box, `stalled-${n}`);
  gates.push(gate);
  process.env.ORK_STALL_DIR = dataOf(repo);
  process.env.ORK_STALL_GATE = gate;
  process.env.ORK_STALL_MARK = marker;
  return {
    started: () => existsSync(marker),
    release: () => {
      writeFileSync(gate, '');
      delete process.env.ORK_STALL_DIR;
    },
  };
}

/** Wait for a condition the daemon reaches on its own, or fail saying so. */
async function until(what: string, holds: () => boolean, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (holds()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A client of one event stream: it records every frame and can wait for one. */
class Client {
  readonly frames: ServerEvent[] = [];
  private waiters: { match: (e: ServerEvent) => boolean; settle: (e: ServerEvent) => void }[] = [];

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const event = JSON.parse(String(raw)) as ServerEvent;
      this.frames.push(event);
      for (const waiter of [...this.waiters]) {
        if (!waiter.match(event)) continue;
        this.waiters = this.waiters.filter((w) => w !== waiter);
        waiter.settle(event);
      }
    });
  }

  static async open(port: number, token: string): Promise<Client> {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?token=${token}&build=${encodeURIComponent(BUILD)}`,
    );
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    return new Client(ws);
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  next<T extends ServerEvent['type']>(
    type: T,
    where: (event: Extract<ServerEvent, { type: T }>) => boolean = () => true,
    from = 0,
  ): Promise<Extract<ServerEvent, { type: T }>> {
    const match = (event: ServerEvent): boolean =>
      event.type === type && where(event as Extract<ServerEvent, { type: T }>);
    const seen = this.frames.slice(from).find(match);
    if (seen) return Promise.resolve(seen as Extract<ServerEvent, { type: T }>);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(`no ${type} frame arrived; saw ${this.frames.map((f) => f.type).join(', ')}`),
          ),
        60_000,
      );
      this.waiters.push({
        match,
        settle: (event) => {
          clearTimeout(timer);
          resolve(event as Extract<ServerEvent, { type: T }>);
        },
      });
    });
  }
}

/** This worker's PATH before the shim went on it, restored at teardown. */
let realPath = '';

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-lanes-')));
  realPath = process.env.PATH ?? '';
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
  // A `git` that blocks one repository's push and is the real git everywhere
  // else. It is on PATH for this worker only, and it holds nothing unless a
  // test has named a directory to hold.
  const bin = join(box, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'git'),
    [
      '#!/bin/sh',
      // The verb, past the `-c` pairs the supervised runner puts first
      // (survivor ruling `01M433BGE8` §2 forbids detached auto-maintenance).
      'verb=""; skip=0',
      'for a in "$@"; do',
      '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
      '  if [ "$a" = "-c" ]; then skip=1; continue; fi',
      '  verb="$a"; break',
      'done',
      'if [ -n "$ORK_STALL_DIR" ] && [ "$PWD" = "$ORK_STALL_DIR" ] && [ "$verb" = "push" ]; then',
      '  echo "$$" > "$ORK_STALL_MARK"',
      '  while [ ! -e "$ORK_STALL_GATE" ]; do sleep 0.05; done',
      'fi',
      `exec ${REAL_GIT} "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
}, 120_000);

afterAll(async () => {
  // Let anything still blocked go before the daemons are asked to drain.
  for (const gate of gates.splice(0)) writeFileSync(gate, '');
  delete process.env.ORK_STALL_DIR;
  // The shim is this file's, and no other suite sharing this worker should
  // pay an extra exec for every `git` it runs.
  process.env.PATH = realPath;
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('one repository is not the others', () => {
  it('serves reads, writes, events and local-state commits in B while A holds a git child', async () => {
    const daemon = await elect('lanes', { ui: true });
    const socket = homeSocketPath(daemon.home);
    const a = await makeRepo('stalled-a');
    const b = await makeRepo('busy-b');
    const c = await makeRepo('later-c');
    giveOrigin(a);
    const id = await session(socket);
    const openedA = await open(socket, id, a);
    const openedB = await open(socket, id, b);

    // B is subscribed before A stalls, so "B's events arrive" is a fact about
    // a live stream and not about a snapshot taken afterwards.
    const client = await Client.open(daemon.uiEndpoint!.port, daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: id });
    await client.next('session.attached');
    client.send({ type: 'subscribe', id: 'b', handle: openedB.handle });
    await client.next('repo.snapshot');

    const gate = stallPush(a);
    // Accepted, and then stuck inside `git push`. Not awaited: the point is
    // what everybody else can do while this is outstanding.
    const stalled = rpc(socket, { op: 'sync', args: [], session: id, handle: openedA.handle });
    await until('the git child in A to block', gate.started);

    // A read in B, answered from its own completed graph.
    const snapshot = ok(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: openedB.handle }),
    ) as { nodes: unknown[] };
    expect(Array.isArray(snapshot.nodes)).toBe(true);

    // A write in B, which is a `git commit` of its own in another lane.
    const made = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'B kept working' }],
        session: id,
        handle: openedB.handle,
      }),
    ) as { fm: { id: string } };
    expect(made.fm.id).toMatch(/^[0-9A-Z]{26}$/);

    // And B's subscribers were told about it, in B's own sequence.
    const event = await client.next('repo.event', (frame) => frame.subscription === 'b');
    expect(event.registration).toBe(openedB.registration.id);
    expect(event.sequence).toBeGreaterThan(0);
    expect(event.snapshot.nodes.some((node) => node.fm.id === made.fm.id)).toBe(true);

    // A local-state commit: opening a third repository writes a registration
    // row, and the stalled Git child in A is not between it and SQLite.
    const openedC = await open(socket, id, c);
    expect(openedC.registration.commonDir).toBe(commonOf(c));
    const rows = await daemon.localState!.registrations();
    expect(rows.map((row) => row.common_dir)).toContain(commonOf(c));

    // A is still where we left it, and its pending commit is still counted.
    expect(daemon.registry.contextFor(commonOf(a))!.pendingWrites).toBeGreaterThan(0);

    gate.release();
    const done = await stalled;
    expect(done.ok, JSON.stringify(done)).toBe(true);
  }, 180_000);

  it('reads B while a write in B is still running, and says which graph it read', async () => {
    const daemon = await elect('read-through', { ui: false });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('read-through');
    giveOrigin(repo);
    const id = await session(socket);
    const opened = await open(socket, id, repo);

    const before = ok(
      await rpc(socket, { op: 'create', args: [{ type: 'feature', title: 'first' }], session: id, handle: opened.handle }),
    ) as { fm: { id: string } };
    await daemon.registry.contextFor(commonOf(repo))!.settle();

    const gate = stallPush(repo);
    const stalled = rpc(socket, { op: 'sync', args: [], session: id, handle: opened.handle });
    await until('the git child to block', gate.started);

    // The read does not join the lane the write is on: it answers now, from
    // the last completed graph, and advertises the sequence that graph is at.
    const read = await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle });
    const snapshot = ok(read) as { nodes: { fm: { id: string } }[] };
    expect(snapshot.nodes.some((node) => node.fm.id === before.fm.id)).toBe(true);
    expect(typeof (read as { sequence?: number }).sequence).toBe('number');
    expect((read as { sequence: number }).sequence).toBe(
      daemon.registry.contextFor(commonOf(repo))!.sequence,
    );

    gate.release();
    ok(await stalled);
  }, 180_000);

  it('opens a repository whose write is stalled, and reads it, without waiting for that write', async () => {
    // Every command opens the repository before it does anything else, so an
    // Open that reloaded on the operation lane would put every read in this
    // repository behind a Git child that is going to take minutes — and take
    // away the answer-from-the-last-completed-graph the test above proves.
    const daemon = await elect('open-through', { ui: false });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('open-through');
    giveOrigin(repo);
    const first = await session(socket);
    const opened = await open(socket, first, repo);

    const before = ok(
      await rpc(socket, { op: 'create', args: [{ type: 'feature', title: 'first' }], session: first, handle: opened.handle }),
    ) as { fm: { id: string } };
    const context = daemon.registry.contextFor(commonOf(repo))!;
    await context.settle();
    const settled = context.sequence;

    const gate = stallPush(repo);
    const stalled = rpc(socket, { op: 'sync', args: [], session: first, handle: opened.handle });
    await until('the git child to block', gate.started);

    // A second client arriving now — a fresh CLI process, which is a fresh
    // session and a fresh Open — is answered while the write is still out.
    const second = await session(socket);
    const joined = await open(socket, second, repo);
    expect(joined.handle).not.toBe(opened.handle);

    const read = await rpc(socket, { op: 'snapshot', args: [], session: second, handle: joined.handle });
    const snapshot = ok(read) as { nodes: { fm: { id: string } }[] };
    expect(snapshot.nodes.some((node) => node.fm.id === before.fm.id)).toBe(true);
    expect((read as { sequence: number }).sequence).toBe(settled);

    // And the write it did not wait for still finishes.
    gate.release();
    ok(await stalled);
  }, 180_000);

  it('leaves B subscribed and B saved when A is invalidated', async () => {
    const daemon = await elect('invalidate-a', { ui: true });
    const socket = homeSocketPath(daemon.home);
    const a = await makeRepo('going-a');
    const b = await makeRepo('staying-b');
    const id = await session(socket);
    const openedA = await open(socket, id, a);
    const openedB = await open(socket, id, b);

    const client = await Client.open(daemon.uiEndpoint!.port, daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: id });
    await client.next('session.attached');
    client.send({ type: 'subscribe', id: 'a', handle: openedA.handle });
    client.send({ type: 'subscribe', id: 'b', handle: openedB.handle });
    await client.next('repo.snapshot', (frame) => frame.subscription === 'a');
    await client.next('repo.snapshot', (frame) => frame.subscription === 'b');

    // A's common directory is taken away under the running daemon.
    await rename(commonOf(a), join(box, `moved-a-${(n += 1)}`));
    expect(refusal(await rpc(socket, { op: 'snapshot', args: [], session: id, handle: openedA.handle })).code).toBe(
      ORK_REPO_UNAVAILABLE,
    );
    // A's subscription is told, by name, and dropped.
    const told = await client.next('stream.invalid', (frame) => frame.subscription === 'a');
    expect(told.code).toBe(ORK_REPO_UNAVAILABLE);

    // B did not notice any of it: still subscribed, still delivering.
    const at = client.frames.length;
    const made = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'B after A went away' }],
        session: id,
        handle: openedB.handle,
      }),
    ) as { fm: { id: string } };
    const event = await client.next('repo.event', (frame) => frame.subscription === 'b', at);
    expect(event.snapshot.nodes.some((node) => node.fm.id === made.fm.id)).toBe(true);

    // And the saved state is intact: A is marked unavailable, B is not.
    const rows = await daemon.localState!.registrations();
    const rowA = rows.find((row) => row.common_dir === commonOf(a));
    const rowB = rows.find((row) => row.common_dir === commonOf(b));
    expect(rowA!.availability).toBe('unavailable');
    expect(rowB!.availability).toBe('available');
  }, 180_000);
});

describe('a repository whose graph will not load is failed, not gone', () => {
  it('refuses with ORK_REPO_FAILED, keeps its handles, tells subscribers, and recovers', async () => {
    const daemon = await elect('failed', { ui: true });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('breakable');
    const id = await session(socket);
    const opened = await open(socket, id, repo);
    expect(opened.state).toBe('ready');
    expect(opened.reason).toBeNull();

    const client = await Client.open(daemon.uiEndpoint!.port, daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: id });
    await client.next('session.attached');
    client.send({ type: 'subscribe', id: 'sub', handle: opened.handle });
    await client.next('repo.snapshot');

    const context = daemon.registry.contextFor(commonOf(repo))!;
    const config = join(dataOf(repo), 'config.yml');
    const good = await readFile(config, 'utf8');
    await writeFile(config, 'edgeTypes: [\n');

    // A mutation lands on a repository whose configuration will no longer
    // parse — "a Git operation that leaves the graph unloadable". The commit
    // itself succeeds against the graph already in memory; the reload it
    // schedules is what finds the branch unreadable, and that is what moves
    // the repository to `failed`. `settle()` is the declared seam for that
    // reload, so this is the daemon's own path and not a sleep.
    ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'the last one that worked' }],
        session: id,
        handle: opened.handle,
      }),
    );
    await context.settle();
    expect(context.state).toBe('failed');

    const failed = await client.next('repo.state', (frame) => frame.state === 'failed');
    expect(failed.reason).toMatch(/config\.yml/);
    expect(failed.subscription).toBe('sub');
    expect(failed.registration).toBe(opened.registration.id);

    // Ordinary operations answer ORK_REPO_FAILED with the recorded reason —
    // and the handle is still a handle, which is the difference between this
    // and an unavailable registration.
    const refused = refusal(await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }));
    expect(refused.code).toBe(ORK_REPO_FAILED);
    expect(refused.message).toMatch(/config\.yml/);
    expect(refusal(await rpc(socket, { op: 'create', args: [{ type: 'feature', title: 'no' }], session: id, handle: opened.handle })).code).toBe(
      ORK_REPO_FAILED,
    );
    // The registration is untouched: nothing was invalidated.
    const rows = await daemon.localState!.registrations();
    expect(rows.find((row) => row.common_dir === commonOf(repo))!.availability).toBe('available');

    // An explicit Open of a failed repository still answers with a handle, and
    // says what state it is in.
    const reopened = await open(socket, id, repo);
    expect(reopened.state).toBe('failed');
    expect(reopened.reason).toMatch(/config\.yml/);

    // Not sticky: the next successful reload clears it, on the same handles.
    // The explicit Open is the retry, which is one of the three the state
    // table names and the only one a client can ask for on demand.
    await writeFile(config, good);
    const repaired = await open(socket, id, repo);
    expect(repaired.state).toBe('ready');
    const back = await client.next('repo.state', (frame) => frame.state === 'ready');
    expect(back.reason).toBeNull();
    const made = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'after the repair' }],
        session: id,
        handle: opened.handle,
      }),
    ) as { fm: { id: string } };
    expect(made.fm.id).toMatch(/^[0-9A-Z]{26}$/);
  }, 180_000);
});

describe('pins hold a context open, and eviction takes it away', () => {
  it('asks for thirty seconds after the last pin, and not while one is held', async () => {
    const evictionSchedule = clock();
    const daemon = await elect('pin-count', { evictionSchedule: evictionSchedule.schedule });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('pinned');
    const id = await session(socket);
    const opened = await open(socket, id, repo);
    const context = daemon.registry.contextFor(commonOf(repo))!;

    // A handle alone does not pin: the open has answered, so the clock runs.
    expect(context.pins).toBe(0);
    expect(evictionSchedule.armed).toBe(1);
    expect(evictionSchedule.delays.at(-1)).toBe(30_000);

    // An operation pins for as long as it runs, and gives it back after.
    const pin = context.pin();
    expect(context.pins).toBe(1);
    expect(evictionSchedule.armed).toBe(0);
    pin();
    expect(evictionSchedule.armed).toBe(1);

    // A subscription pins too — which is why this is the last assertion in
    // this file that involves a UI at all.
    expect(opened.state).toBe('ready');
  }, 120_000);

  it('is pinned by a graph subscription, and evicted once it is given back', async () => {
    // The one fixture in this describe with a UI in it, and deliberately not a
    // race: a subscription pinning its repository is the *reason* testing gate
    // 2 says an eviction race must have no UI session, so it has to be proven
    // somewhere, and this is where.
    const evictionSchedule = clock();
    const daemon = await elect('subscribed', {
      ui: true,
      evictionSchedule: evictionSchedule.schedule,
    });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('subscribed');
    const id = await session(socket);
    const opened = await open(socket, id, repo);
    const context = daemon.registry.contextFor(commonOf(repo))!;

    const client = await Client.open(daemon.uiEndpoint!.port, daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: id });
    await client.next('session.attached');
    client.send({ type: 'subscribe', id: 'sub', handle: opened.handle });
    await client.next('repo.snapshot');
    expect(context.pins).toBe(1);

    // Every timer this registry armed fires, and none of them may take a
    // subscribed repository away.
    evictionSchedule.fire();
    evictionSchedule.last().run();
    expect(daemon.registry.contextFor(commonOf(repo))).toBe(context);
    expect(context.closed).toBe(false);

    client.send({ type: 'unsubscribe', id: 'sub' });
    await until('the subscription to be given back', () => context.pins === 0);
    expect(evictionSchedule.fire()).toBeGreaterThan(0);
    await daemon.registry.evicted(commonOf(repo));
    expect(daemon.registry.contextFor(commonOf(repo))).toBeNull();
    expect(repoLockHeld(commonOf(repo))).toBe(false);
  }, 120_000);

  it('stands down when a pin arrives at the eviction instant', async () => {
    const evictionSchedule = clock();
    const daemon = await elect('pin-race', { evictionSchedule: evictionSchedule.schedule });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('racing');
    const id = await session(socket);
    await open(socket, id, repo);
    const context = daemon.registry.contextFor(commonOf(repo))!;
    const timer = evictionSchedule.last();

    // The pin arrives first. The timer's callback was already off the loop's
    // queue by then and cannot be cancelled, so it runs anyway — and finds a
    // pin, and stands down. This is the whole of "a new pin cancels eviction
    // atomically; eviction never races an accepted operation".
    const pin = context.pin();
    timer.run();
    expect(daemon.registry.contextFor(commonOf(repo))).toBe(context);
    expect(context.closed).toBe(false);
    expect(repoLockHeld(commonOf(repo))).toBe(true);
    // The operation that pinned it still works, on the same context.
    ok(await rpc(socket, { op: 'info', args: [], session: id, handle: (await open(socket, id, repo)).handle }));

    // And once the pin goes, the next timer does evict it.
    pin();
    expect(evictionSchedule.fire()).toBeGreaterThan(0);
    await daemon.registry.evicted(commonOf(repo));
    expect(daemon.registry.contextFor(commonOf(repo))).toBeNull();
  }, 120_000);

  it('never evicts an accepted operation out from under itself', async () => {
    const evictionSchedule = clock();
    const daemon = await elect('accepted', { evictionSchedule: evictionSchedule.schedule });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('accepted');
    giveOrigin(repo);
    const id = await session(socket);
    const opened = await open(socket, id, repo);
    const context = daemon.registry.contextFor(commonOf(repo))!;

    const gate = stallPush(repo);
    const stalled = rpc(socket, { op: 'sync', args: [], session: id, handle: opened.handle });
    await until('the git child to block', gate.started);
    expect(context.pins).toBeGreaterThan(0);

    // Fire every eviction timer this registry ever asked for. None of them may
    // take the store, the watcher or the lock away from a running operation.
    evictionSchedule.fire();
    evictionSchedule.last().run();
    expect(daemon.registry.contextFor(commonOf(repo))).toBe(context);
    expect(context.closed).toBe(false);
    expect(repoLockHeld(commonOf(repo))).toBe(true);

    gate.release();
    ok(await stalled);
  }, 180_000);
});

describe('an evicted repository keeps everything but its resources', () => {
  it('gives back the lock, keeps the lock file, the registration and the handle', async () => {
    const evictionSchedule = clock();
    const daemon = await elect('evict', { evictionSchedule: evictionSchedule.schedule });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('evictable');
    const id = await session(socket);
    const opened = await open(socket, id, repo);
    const made = ok(
      await rpc(socket, {
        op: 'create',
        args: [{ type: 'feature', title: 'before eviction' }],
        session: id,
        handle: opened.handle,
      }),
    ) as { fm: { id: string } };

    expect(evictionSchedule.fire()).toBeGreaterThan(0);
    await daemon.registry.evicted(commonOf(repo));

    // The store, the cache and the watcher are gone, and so is ownership.
    expect(daemon.registry.contextFor(commonOf(repo))).toBeNull();
    expect(repoLockHeld(commonOf(repo))).toBe(false);
    // The stable lock file stays exactly where it was.
    expect(existsSync(repoLockPath(commonOf(repo)))).toBe(true);
    // The registration and its rows stay.
    const rows = await daemon.localState!.registrations();
    expect(rows.find((row) => row.common_dir === commonOf(repo))!.availability).toBe('available');

    // And the handle is still a handle: the next operation through it
    // reacquires the repository and rebuilds the context.
    const snapshot = ok(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }),
    ) as { nodes: { fm: { id: string } }[] };
    expect(snapshot.nodes.some((node) => node.fm.id === made.fm.id)).toBe(true);
    expect(daemon.registry.contextFor(commonOf(repo))).not.toBeNull();
    expect(repoLockHeld(commonOf(repo))).toBe(true);
  }, 180_000);

  it('re-validates the incarnation on reacquisition, and refuses a replaced directory', async () => {
    const evictionSchedule = clock();
    const daemon = await elect('reacquire', { evictionSchedule: evictionSchedule.schedule });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('replaced');
    const id = await session(socket);
    const opened = await open(socket, id, repo);

    evictionSchedule.fire();
    await daemon.registry.evicted(commonOf(repo));

    // While nothing was holding it, the common directory was replaced by a
    // different one at the same path. Reacquisition must notice.
    const other = await makeRepo('impostor');
    await rename(commonOf(repo), join(box, `old-${(n += 1)}`));
    await rename(commonOf(other), commonOf(repo));

    const refused = refusal(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }),
    );
    expect(refused.code).toBe(ORK_REPO_UNAVAILABLE);
    expect(refused.message).toMatch(/different directory/);
    // Nothing was rebuilt on the impostor, and the registration is marked.
    expect(daemon.registry.contextFor(commonOf(repo))).toBeNull();
    const rows = await daemon.localState!.registrations();
    expect(rows.find((row) => row.common_dir === commonOf(repo))!.availability).toBe('unavailable');
  }, 180_000);

  it('asks the maintenance fence before it takes ownership again', async () => {
    const evictionSchedule = clock();
    const asked: string[] = [];
    let fenced = false;
    const daemon = await elect('fence', {
      evictionSchedule: evictionSchedule.schedule,
      repoFence: (commonDir) => {
        asked.push(commonDir);
        return fenced ? { code: 'ORK_MIGRATION_INCOMPLETE', message: 'an import owns this' } : null;
      },
    });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('fenced');
    const id = await session(socket);
    const opened = await open(socket, id, repo);
    expect(asked).toEqual([commonOf(repo)]);

    evictionSchedule.fire();
    await daemon.registry.evicted(commonOf(repo));
    fenced = true;
    const refused = refusal(
      await rpc(socket, { op: 'snapshot', args: [], session: id, handle: opened.handle }),
    );
    expect(refused.code).toBe('ORK_MIGRATION_INCOMPLETE');
    expect(asked).toHaveLength(2);
    // Refused before ownership: the fence is checked before the lock is taken.
    expect(repoLockHeld(commonOf(repo))).toBe(false);
  }, 180_000);
});

describe('another home may take an evicted repository', () => {
  it('reports owned-elsewhere until it can reacquire, and never takes the lock by force', async () => {
    const firstClock = clock();
    const secondClock = clock();
    const first = await elect('home-one', { evictionSchedule: firstClock.schedule });
    const second = await elect('home-two', { evictionSchedule: secondClock.schedule });
    const socketOne = homeSocketPath(first.home);
    const socketTwo = homeSocketPath(second.home);
    const repo = await makeRepo('shared');
    const idOne = await session(socketOne);
    const idTwo = await session(socketTwo);
    const openedOne = await open(socketOne, idOne, repo);

    // While the first home holds it, the second is refused — never queued.
    expect(refusal(await rpc(socketTwo, { op: 'repo.open', args: [{ checkout: repo }], session: idTwo })).code).toBe(
      ORK_REPO_OWNED_ELSEWHERE,
    );

    firstClock.fire();
    await first.registry.evicted(commonOf(repo));
    expect(repoLockHeld(commonOf(repo))).toBe(false);

    // Now the second home can have it, and does.
    const openedTwo = await open(socketTwo, idTwo, repo);
    const made = ok(
      await rpc(socketTwo, {
        op: 'create',
        args: [{ type: 'feature', title: 'the second home wrote this' }],
        session: idTwo,
        handle: openedTwo.handle,
      }),
    ) as { fm: { id: string } };

    // The first home's handle is still its handle, and it says exactly what is
    // wrong: somebody else owns the repository. It does not steal it, and the
    // second home carries on holding it.
    const refused = refusal(
      await rpc(socketOne, { op: 'snapshot', args: [], session: idOne, handle: openedOne.handle }),
    );
    expect(refused.code).toBe(ORK_REPO_OWNED_ELSEWHERE);
    expect(second.registry.contextFor(commonOf(repo))).not.toBeNull();
    expect(repoLockHeld(commonOf(repo))).toBe(true);
    ok(await rpc(socketTwo, { op: 'snapshot', args: [], session: idTwo, handle: openedTwo.handle }));

    // And when the second home lets go, the first reacquires — same handle,
    // same registration, and it can see what the second home wrote.
    secondClock.fire();
    await second.registry.evicted(commonOf(repo));
    const snapshot = ok(
      await rpc(socketOne, { op: 'snapshot', args: [], session: idOne, handle: openedOne.handle }),
    ) as { nodes: { fm: { id: string } }[] };
    expect(snapshot.nodes.some((node) => node.fm.id === made.fm.id)).toBe(true);
    expect(repoLockHeld(commonOf(repo))).toBe(true);
  }, 240_000);

  it('refuses a foreign handle the same way after an eviction', async () => {
    const evictionSchedule = clock();
    const daemon = await elect('foreign', { evictionSchedule: evictionSchedule.schedule });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('foreign');
    const id = await session(socket);
    await open(socket, id, repo);
    evictionSchedule.fire();
    await daemon.registry.evicted(commonOf(repo));
    // An invented handle is still an invalid handle: eviction changed nothing
    // about what a handle is.
    expect(refusal(await rpc(socket, { op: 'snapshot', args: [], session: id, handle: 'invented' })).code).toBe(
      ORK_HANDLE_INVALID,
    );
  }, 120_000);
});
