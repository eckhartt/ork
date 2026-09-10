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
 * The attachment half of the atc integration, tested at the listener seam the
 * spec rules: a REAL daemon whose atc listener is pointed at a fake atc socket
 * (ORK_ATC_EVENTS_SOCKET), a real webview WebSocket on the loopback UI
 * listener, and assertions only on what leaves the daemon.
 *
 * What leaves it *changed* with the follow ticket (`01M21W893A`). The daemon
 * used to filter, debounce and then broadcast a navigation; it now reports the
 * attachment and nothing else. "The UI debounces eligible attachments for 300
 * ms, the existing daemon-side value relocated to the UI because the UI now
 * owns Follow state" (specification `01M21RJYQP`, decision 8) — so a burst of
 * three attaches is three events here, and the coalescing is asserted in the
 * window, where it now happens (`app/src/nav/attach.test.ts`).
 *
 * One filter stays, and it is not a policy: an attach of a session with no
 * tether names no repository and no node, so there is no attachment event to
 * carry.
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

/** Long enough that "nothing arrived" means nothing is coming. */
const SETTLED = 250;

describe('attach: a real atc attachment on a tethered session reaches the windows', () => {
  let dir: string;
  let atc: FakeAtc;
  let daemon: OrkDaemon;
  let ws: WebSocket;
  const attaches: Extract<ServerEvent, { type: 'attach' }>[] = [];
  const nodes = () => attaches.map((event) => event.node);

  const NODE_A = '01FOLLOWNODEAAAAAAAAAAAAAA';
  const NODE_B = '01FOLLOWNODEBBBBBBBBBBBBBB';
  const NODE_C = '01FOLLOWNODECCCCCCCCCCCCCC';
  const NODE_D = '01FOLLOWNODEDDDDDDDDDDDDDD';

  const feed = (l: string) => atc.conns[0]!.write(l);
  /** The repository every tether here is qualified by, filled in at setup. */
  let registration: string;
  let repo: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ork-follow-'));
    repo = join(dir, 'repo');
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
      daemon = await electDaemon(join(dir, 'home'), { ui: true });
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
      await daemon.tethers.tether(
        { agentSessionID, registration, node, retether: false, checkout: repo },
        true,
      );
    }

    // Attached, not merely connected: a socket that has named no session is
    // not a window, and these events go to attached streams.
    ({ ws } = await attachedUi(daemon, (event) => {
      if (event.type === 'attach') attaches.push(event);
    }));
  }, 20_000);

  afterAll(async () => {
    ws.close();
    await daemon.stop();
    releaseHomes();
    await atc.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('reports the node, the repository, and the checkout to open it from', async () => {
    feed(attached('a1', { agentSessionID: 'uuid-1' }));
    await until('the attachment', () => attaches.length === 1);
    const event = attaches[0]!;
    expect(event.node).toBe(NODE_A);
    // The registration, because a node ID is not an identity: two clones hold
    // matching IDs and a window drawing every event it is sent would follow
    // into the wrong graph. The checkout, because a window with that
    // repository closed has to be able to open it and `repo.open` takes a path.
    expect(event.registration).toBe(registration);
    expect(event.checkout).toBe(repo);
  });

  it('carries the listener generation and a sequence that keeps climbing', async () => {
    // "Presence and attachment events carry the ATC listener connection
    // generation and a per-generation strictly increasing sequence"
    // (decision 4). One counter for both families, which is what lets a reader
    // detect a lost attachment rather than only a lost presence broadcast.
    const before = attaches.length;
    feed(attached('a1', { agentSessionID: 'uuid-1' }));
    await until('the second attachment', () => attaches.length === before + 1);
    const [first, second] = [attaches[before - 1]!, attaches[before]!];
    expect(second.generation).toBe(first.generation);
    expect(second.sequence).toBeGreaterThan(first.sequence);
  });

  it('reports every attach in a burst — the coalescing is the window’s now', async () => {
    // The debounce moved to the UI with Follow. A daemon that still swallowed
    // four attaches into one would have taken the window's decision away from
    // it, and there is nowhere else the cancel conditions could be checked.
    const before = attaches.length;
    feed(attached('a1', { agentSessionID: 'uuid-1' }));
    feed(attached('a2', { agentSessionID: 'uuid-2' }));
    // An untethered attach names no node, so there is no attachment event to
    // carry — the one filter the daemon still applies.
    feed(attached('u1', { agentSessionID: 'uuid-untethered' }));
    feed(attached('a3', { agentSessionID: 'uuid-3' }));
    await until('all three attachments', () => attaches.length === before + 3);
    expect(nodes().slice(before)).toEqual([NODE_A, NODE_B, NODE_C]);
    await sleep(SETTLED);
    expect(attaches.length).toBe(before + 3);
  });

  it('untethered attaches do nothing at all', async () => {
    const before = attaches.length;
    feed(attached('u1', { agentSessionID: 'uuid-untethered' }));
    feed(attached('h1')); // no agentSessionID: cannot even be looked up
    await sleep(SETTLED);
    expect(attaches.length).toBe(before);
  });

  it('an attach before the tether exists is dropped — the NEXT attach reports', async () => {
    const before = attaches.length;
    // The worker was spawned and the user peeked before its `ork tether` ran.
    feed(added('a4', { agentSessionID: 'uuid-4' }));
    feed(attached('a4', { agentSessionID: 'uuid-4' }));
    await sleep(SETTLED);
    expect(attaches.length).toBe(before);

    // The tether lands. Nothing is synthesized from it: no attach event, and
    // therefore no follow — the listener never synthesizes an attach either.
    await until('a4 known', () => daemon.atc.agentSessions.has('uuid-4'));
    await daemon.tethers.tether(
      { agentSessionID: 'uuid-4', registration, node: NODE_D, retether: false, checkout: repo },
      true,
    );
    await sleep(SETTLED);
    expect(attaches.length).toBe(before);

    // The next real attach is the one that reports.
    feed(attached('a4', { agentSessionID: 'uuid-4' }));
    await until('the attachment after tethering', () => attaches.length === before + 1);
    expect(attaches[before]!.node).toBe(NODE_D);
  });
});
