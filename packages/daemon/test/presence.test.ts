import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { OrkStore, artifactBuild } from '@ork/core';
import type { ServerEvent } from '@ork/core';
import { OrkDaemon } from '../src/server.js';
import { attachedUi, electDaemon, registrationFor, releaseHomes } from './fixtures/elected.js';

const execFileP = promisify(execFile);

/**
 * The presence half of the atc integration, tested at the same seam follow is
 * (spec `01m1ed8t8t`, Testing Decisions): a REAL daemon pointed at a fake atc
 * socket, a real webview WebSocket on the loopback UI listener, assertions
 * only on which `presence` broadcasts leave the daemon. Timing is asserted
 * only as "spam cannot exceed the throttle" — never on throttle internals.
 */

type Presence = Extract<ServerEvent, { type: 'presence' }>;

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

function state(id: string, extra: Record<string, unknown> = {}): string {
  return line({ ev: 'SessionState', session: descriptor(id, extra) });
}

interface FakeAtc {
  path: string;
  conns: net.Socket[];
  close(): Promise<void>;
}

async function fakeAtc(dir: string, snapshot: string[]): Promise<FakeAtc> {
  const sockPath = join(dir, 'atc.sock');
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

async function until(what: string, ready: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Short in tests; production is PRESENCE_THROTTLE_MS (250ms). */
const THROTTLE = 60;
/** Long enough that a dirty window has closed and the trailing send landed. */
const SETTLED = THROTTLE * 4;

async function makeRepo(dir: string): Promise<string> {
  const repo = join(dir, 'repo');
  await execFileP('git', ['init', '-b', 'main', repo]);
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
  return repo;
}

function collectPresence(ws: WebSocket, into: Presence[]): void {
  ws.on('message', (data: Buffer) => {
    const event = JSON.parse(data.toString()) as ServerEvent;
    if (event.type === 'presence') into.push(event);
  });
}

const rowFor = (event: Presence, node: string) => event.tethers.find((t) => t.node === node);

describe('presence: the fleet picture reaches the windows, throttled', () => {
  let dir: string;
  let atc: FakeAtc;
  let daemon: OrkDaemon;
  let ws: WebSocket;
  const events: Presence[] = [];

  const NODE_A = '01PRESENCENODEAAAAAAAAAAAA';
  const NODE_B = '01PRESENCENODEBBBBBBBBBBBB';
  /** The repository both tethers are qualified by, filled in at setup. */
  let registration: string;

  const feed = (l: string) => atc.conns[0]!.write(l);
  const last = () => events[events.length - 1]!;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ork-presence-'));
    const repo = await makeRepo(dir);

    atc = await fakeAtc(dir, [
      added('a1', { agentSessionID: 'uuid-1', state: 'running', lastMsg: 'building' }),
      added('a2', { agentSessionID: 'uuid-2', state: 'needs_you', lastMsg: 'permission?' }),
    ]);

    const before = process.env.ORK_ATC_EVENTS_SOCKET;
    process.env.ORK_ATC_EVENTS_SOCKET = atc.path;
    try {
      daemon = await electDaemon(join(dir, 'home'), { ui: true, presenceThrottleMs: THROTTLE });
    } finally {
      if (before === undefined) delete process.env.ORK_ATC_EVENTS_SOCKET;
      else process.env.ORK_ATC_EVENTS_SOCKET = before;
    }
    await until('atc snapshot', () => daemon.atc.sessions.size === 2);

    // Tethers name a repository now, so the fixture registers one first and
    // binds through it — the same shape `ork tether` reaches the daemon in.
    registration = await registrationFor(daemon, repo);
    await daemon.tethers.tether(
      { agentSessionID: 'uuid-1', registration, node: NODE_A, retether: false },
      true,
    );
    await daemon.tethers.tether(
      { agentSessionID: 'uuid-2', registration, node: NODE_B, retether: false },
      true,
    );

    // Attached, not merely connected: the service addresses streams, and a
    // socket that has named no session has nowhere for a broadcast to go.
    ({ ws } = await attachedUi(daemon, (event) => {
      if (event.type === 'presence') events.push(event);
    }));
  }, 20_000);

  afterAll(async () => {
    ws.close();
    await daemon.stop();
    releaseHomes();
    await atc.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('a window attaching mid-flight starts current: the snapshot rides behind the attach', async () => {
    await until('the presence snapshot', () => events.length >= 1);
    const snapshot = events[0]!;
    expect(snapshot.atc).toBe('connected');
    // Every row names the repository it is a row about: a node ID is not an
    // identity, and the window matches this against its own selection.
    expect(rowFor(snapshot, NODE_A)).toEqual({
      node: NODE_A,
      registration,
      state: 'running',
      lastMsg: 'building',
    });
    expect(rowFor(snapshot, NODE_B)).toEqual({
      node: NODE_B,
      registration,
      state: 'needs_you',
      lastMsg: 'permission?',
    });
  });

  it('a state change broadcasts the new picture', async () => {
    feed(state('a1', { agentSessionID: 'uuid-1', state: 'needs_you', lastMsg: 'stuck' }));
    await until(
      'the changed row',
      () => rowFor(last(), NODE_A)?.state === 'needs_you' && rowFor(last(), NODE_A)?.lastMsg === 'stuck',
    );
    expect(last().atc).toBe('connected');
  });

  it('a lastMsg-spam session cannot exceed the throttle, and the last message wins', async () => {
    await sleep(SETTLED); // drain anything in flight so the count below is the spam's
    const before = events.length;
    for (let i = 1; i <= 12; i++) {
      feed(state('a1', { agentSessionID: 'uuid-1', state: 'running', lastMsg: `msg-${i}` }));
    }
    await until('the settled picture', () => rowFor(last(), NODE_A)?.lastMsg === 'msg-12');
    await sleep(SETTLED);
    // Twelve changes, and nothing near twelve broadcasts: the leading send,
    // the trailing send at the window's close, and at most a couple more for
    // stragglers and the reconcile that follows atc traffic.
    expect(events.length - before).toBeLessThanOrEqual(5);
    expect(rowFor(last(), NODE_A)?.lastMsg).toBe('msg-12');
  });

  it('an exited session leaves the table — its dot never renders', async () => {
    feed(state('a2', { agentSessionID: 'uuid-2', state: 'exited' }));
    await until('the row gone', () => rowFor(last(), NODE_B) === undefined);
    // The other row survives it.
    expect(rowFor(last(), NODE_A)).toBeDefined();
    // And a beat later the reconcile clears the tether itself.
    await until('the tether reconciled away', () => daemon.tethers.get('uuid-2') === undefined);
  });

  it('killing atc broadcasts lost — and still transmits the table', async () => {
    await atc.close();
    await until('the lost broadcast', () => last().atc === 'lost');
    // The table is kept-but-unverified, and it is the WINDOW that decides to
    // render nothing: the wire still carries the rows.
    expect(rowFor(last(), NODE_A)).toBeDefined();
  });
});

describe('presence: a daemon that has never seen atc', () => {
  let dir: string;
  let daemon: OrkDaemon;
  let ws: WebSocket;
  const events: Presence[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ork-presence-never-'));
    const repo = await makeRepo(dir);
    const before = process.env.ORK_ATC_EVENTS_SOCKET;
    // Hermeticity AND the scenario: a dead path is exactly what a machine
    // that does not run atc looks like.
    process.env.ORK_ATC_EVENTS_SOCKET = join(dir, 'no-atc-here.sock');
    try {
      daemon = await electDaemon(join(dir, 'home'), { ui: true });
    } finally {
      if (before === undefined) delete process.env.ORK_ATC_EVENTS_SOCKET;
      else process.env.ORK_ATC_EVENTS_SOCKET = before;
    }
    ({ ws } = await attachedUi(daemon, (event) => {
      if (event.type === 'presence') events.push(event);
    }));
  }, 20_000);

  afterAll(async () => {
    ws.close();
    await daemon.stop();
    releaseHomes();
    await rm(dir, { recursive: true, force: true });
  });

  it('still sends the snapshot, saying never — the window renders no warning from it', async () => {
    await until('the never snapshot', () => events.length >= 1);
    // Generation zero: this listener has never connected, so there has been
    // no atc connection to number and no picture to sequence inside one.
    expect(events[0]).toEqual({
      type: 'presence',
      atc: 'never',
      tethers: [],
      generation: 0,
      sequence: 0,
    });
  });
});
