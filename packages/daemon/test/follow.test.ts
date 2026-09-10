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
import { attachedUi, electDaemon, releaseHomes, registrationFor } from './fixtures/elected.js';

const execFileP = promisify(execFile);

/**
 * The follow half of the atc integration, tested at the listener seam the
 * spec rules: a REAL daemon whose atc listener is pointed at a fake atc
 * socket (ORK_ATC_EVENTS_SOCKET), a real webview WebSocket on the loopback
 * UI listener, and assertions only on what leaves the daemon — which
 * `follow` broadcasts arrive, and when. Never on debounce internals; timing
 * is asserted only as "a burst yields one follow".
 */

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

function attached(id: string, extra: Record<string, unknown> = {}): string {
  return line({ ev: 'SessionAttached', session: descriptor(id, extra) });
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

/** Short in tests; the production window is FOLLOW_DEBOUNCE_MS (~300ms). */
const DEBOUNCE = 60;
/** Long enough that "nothing arrived" means the window closed empty. */
const SETTLED = DEBOUNCE * 4;

describe('follow: debounced attaches of tethered sessions reach the windows', () => {
  let dir: string;
  let atc: FakeAtc;
  let daemon: OrkDaemon;
  let ws: WebSocket;
  const follows: string[] = [];

  const NODE_A = '01FOLLOWNODEAAAAAAAAAAAAAA';
  const NODE_B = '01FOLLOWNODEBBBBBBBBBBBBBB';
  const NODE_C = '01FOLLOWNODECCCCCCCCCCCCCC';
  const NODE_D = '01FOLLOWNODEDDDDDDDDDDDDDD';

  const feed = (l: string) => atc.conns[0]!.write(l);
  /** The repository every tether here is qualified by, filled in at setup. */
  let registration: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ork-follow-'));
    const repo = join(dir, 'repo');
    await execFileP('git', ['init', '-b', 'main', repo]);
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: repo },
    );
    await OrkStore.init(repo);

    atc = await fakeAtc(dir, [
      added('a1', { agentSessionID: 'uuid-1' }),
      added('a2', { agentSessionID: 'uuid-2' }),
      added('a3', { agentSessionID: 'uuid-3' }),
      added('u1', { agentSessionID: 'uuid-untethered' }),
      added('h1'), // hook never reported in: no agentSessionID at all
    ]);

    const before = process.env.ORK_ATC_EVENTS_SOCKET;
    process.env.ORK_ATC_EVENTS_SOCKET = atc.path;
    try {
      daemon = await electDaemon(join(dir, 'home'), { ui: true, followDebounceMs: DEBOUNCE });
    } finally {
      if (before === undefined) delete process.env.ORK_ATC_EVENTS_SOCKET;
      else process.env.ORK_ATC_EVENTS_SOCKET = before;
    }
    await until('atc snapshot', () => daemon.atc.sessions.size === 5);

    // Tethers name a repository now, so the fixture registers one first.
    registration = await registrationFor(daemon, repo);
    for (const [agentSessionID, node] of [
      ['uuid-1', NODE_A],
      ['uuid-2', NODE_B],
      ['uuid-3', NODE_C],
    ] as const) {
      await daemon.tethers.tether({ agentSessionID, registration, node, retether: false }, true);
    }

    // Attached, not merely connected: a follow goes to the newest attached UI
    // stream, and a socket that has named no session is not one.
    ({ ws } = await attachedUi(daemon, (event) => {
      if (event.type === 'follow') follows.push(event.id);
    }));
  }, 20_000);

  afterAll(async () => {
    ws.close();
    await daemon.stop();
    releaseHomes();
    await atc.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('an attach of a tethered session lands as one follow, naming the node', async () => {
    feed(attached('a1', { agentSessionID: 'uuid-1' }));
    await until('the follow', () => follows.length === 1);
    expect(follows).toEqual([NODE_A]);
  });

  it('a repeat attach follows again — atc is the driver, every time', async () => {
    // atc emits SessionAttached for overlay dismissals and re-subscribes as
    // well as real switches, and ork does not distinguish: re-raising the tab
    // the reader navigated away from is the contract, and the toggle is the
    // off switch (which lives in the window, not here).
    feed(attached('a1', { agentSessionID: 'uuid-1' }));
    await until('the second follow', () => follows.length === 2);
    expect(follows[1]).toBe(NODE_A);
  });

  it('a burst coalesces to ONE follow, on the last tethered session touched', async () => {
    const before = follows.length;
    feed(attached('a1', { agentSessionID: 'uuid-1' }));
    feed(attached('a2', { agentSessionID: 'uuid-2' }));
    // An untethered attach inside the burst is filtered BEFORE the window: it
    // neither becomes the winner nor extends the wait.
    feed(attached('u1', { agentSessionID: 'uuid-untethered' }));
    feed(attached('a3', { agentSessionID: 'uuid-3' }));
    await until('the coalesced follow', () => follows.length === before + 1);
    expect(follows[before]).toBe(NODE_C);
    // And exactly one: nothing more trails out of the window.
    await sleep(SETTLED);
    expect(follows.length).toBe(before + 1);
  });

  it('untethered attaches do nothing at all', async () => {
    const before = follows.length;
    feed(attached('u1', { agentSessionID: 'uuid-untethered' }));
    feed(attached('h1')); // no agentSessionID: cannot even be looked up
    await sleep(SETTLED);
    expect(follows.length).toBe(before);
  });

  it('an attach before the tether exists is dropped — the NEXT attach follows', async () => {
    const before = follows.length;
    // The worker was spawned and the user peeked before its `ork tether` ran.
    feed(added('a4', { agentSessionID: 'uuid-4' }));
    feed(attached('a4', { agentSessionID: 'uuid-4' }));
    await sleep(SETTLED);
    expect(follows.length).toBe(before);

    // The tether lands. Nothing is synthesized from it: no attach, no follow.
    await until('a4 known', () => daemon.atc.agentSessions.has('uuid-4'));
    await daemon.tethers.tether(
      { agentSessionID: 'uuid-4', registration, node: NODE_D, retether: false },
      true,
    );
    await sleep(SETTLED);
    expect(follows.length).toBe(before);

    // The next real attach is the one that follows.
    feed(attached('a4', { agentSessionID: 'uuid-4' }));
    await until('the follow after tethering', () => follows.length === before + 1);
    expect(follows[before]).toBe(NODE_D);
  });
});
