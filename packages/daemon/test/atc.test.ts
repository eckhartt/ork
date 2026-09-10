import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { OrkStore } from '@ork/core';
import {
  ATC_BACKOFF_CAP_MS,
  ATC_BACKOFF_INITIAL_MS,
  AtcListener,
  atcEventsSocketPath,
  nextAtcDelay,
  type AtcSession,
} from '../src/atc.js';
import { electDaemon, releaseHomes } from './fixtures/elected.js';

const execFileP = promisify(execFile);

/**
 * The integration suite the ticket asks for: a fake atc server speaking
 * recorded NDJSON through the ORK_ATC_EVENTS_SOCKET seam, asserted on
 * externally visible outcomes only — map contents and logged state changes.
 */

let dir: string;
let serial = 0;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ork-atc-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A line as atc 2.0.0 writes it (protocol v3, full descriptor). */
function added(id: string, extra: Partial<AtcSession> & Record<string, unknown> = {}): string {
  return line({ ev: 'SessionAdded', session: descriptor(id, extra) });
}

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

interface FakeAtc {
  path: string;
  /** Connections in arrival order; write more NDJSON on them at will. */
  conns: net.Socket[];
  close(): Promise<void>;
}

/** A fake atc events socket that replays `snapshot` to every subscriber. */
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

function listen(path: string, log: string[]): AtcListener {
  const listener = new AtcListener({
    socketPath: path,
    log: (l) => log.push(l),
    backoffInitialMs: 10,
    backoffCapMs: 40,
  });
  cleanups.push(() => listener.stop());
  listener.start();
  return listener;
}

async function until(what: string, ready: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

describe('atcEventsSocketPath', () => {
  it('honors ORK_ATC_EVENTS_SOCKET above all', () => {
    expect(
      atcEventsSocketPath({ ORK_ATC_EVENTS_SOCKET: '/x/y.sock', XDG_RUNTIME_DIR: '/run/u' }),
    ).toBe('/x/y.sock');
  });

  it('uses a non-empty XDG_RUNTIME_DIR', () => {
    expect(atcEventsSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000' })).toBe(
      '/run/user/1000/atc-events.sock',
    );
  });

  it('treats an empty XDG_RUNTIME_DIR as unset — the home-state fallback', () => {
    const fallback = atcEventsSocketPath({});
    expect(fallback).toMatch(/\.local\/state\/atc\/atc-events\.sock$/);
    expect(atcEventsSocketPath({ XDG_RUNTIME_DIR: '' })).toBe(fallback);
    expect(atcEventsSocketPath({ ORK_ATC_EVENTS_SOCKET: '' })).toBe(fallback);
  });
});

describe('reconnect backoff', () => {
  it('doubles from 1s to a 30s cap', () => {
    expect(ATC_BACKOFF_INITIAL_MS).toBe(1000);
    expect(ATC_BACKOFF_CAP_MS).toBe(30_000);
    const delays: number[] = [];
    let d = ATC_BACKOFF_INITIAL_MS;
    for (let i = 0; i < 7; i++) {
      d = nextAtcDelay(d);
      delays.push(d);
    }
    expect(delays).toEqual([2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
  });
});

describe('AtcListener', () => {
  it('builds the session map from the snapshot, keyed on agentSessionID', async () => {
    const atc = await fakeAtc([
      added('a1', { agentSessionID: 'uuid-1' }),
      added('a2', { agentSessionID: 'uuid-2', state: 'exited' }),
      added('a3'), // hook not reported in yet — no agentSessionID
    ]);
    cleanups.push(atc.close);
    const log: string[] = [];
    const listener = listen(atc.path, log);

    await until('snapshot upserted', () => listener.sessions.size === 3);
    expect(listener.connection).toBe('connected');
    expect([...listener.agentSessions.keys()].sort()).toEqual(['uuid-1', 'uuid-2']);
    expect(listener.agentSessions.get('uuid-1')).toMatchObject({
      id: 'a1',
      state: 'running',
      lastMsg: 'working',
    });
    // Exited stays in the map: session end is a state, not a removal.
    expect(listener.agentSessions.get('uuid-2')?.state).toBe('exited');
    // One log line for the state change, and only that.
    expect(log).toHaveLength(1);
    expect(log[0]).toContain('connected');
  });

  it('runs quietly with atc absent — no log per attempt — and connects when atc arrives', async () => {
    const sockPath = join(dir, `atc-${serial++}.sock`);
    const log: string[] = [];
    const listener = listen(sockPath, log);

    // Several backoff rounds at 10–40ms; still nothing to say.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(listener.connection).toBe('never');
    expect(log).toEqual([]);

    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })], sockPath);
    cleanups.push(atc.close);
    await until('late connect', () => listener.connection === 'connected');
    await until('late snapshot', () => listener.agentSessions.has('uuid-1'));
    expect(log).toHaveLength(1);
  });

  it('tracks state changes, keeps exited rows, and drops removed ones', async () => {
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    cleanups.push(atc.close);
    const log: string[] = [];
    const listener = listen(atc.path, log);
    await until('snapshot', () => listener.agentSessions.has('uuid-1'));

    atc.conns[0].write(
      line({ ev: 'SessionState', session: descriptor('a1', { agentSessionID: 'uuid-1', state: 'exited', lastMsg: 'bye' }) }),
    );
    await until('exited', () => listener.agentSessions.get('uuid-1')?.state === 'exited');
    expect(listener.agentSessions.get('uuid-1')?.lastMsg).toBe('bye');

    atc.conns[0].write(line({ ev: 'SessionRemoved', s: 'a1' }));
    await until('removed', () => !listener.agentSessions.has('uuid-1'));
    expect(listener.sessions.size).toBe(0);
  });

  it('emits attach only on a real SessionAttached, never from the snapshot', async () => {
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    cleanups.push(atc.close);
    const attaches: AtcSession[] = [];
    const listener = listen(atc.path, []);
    listener.on('attach', (s: AtcSession) => attaches.push(s));

    await until('snapshot', () => listener.agentSessions.has('uuid-1'));
    expect(attaches).toEqual([]);

    atc.conns[0].write(
      line({ ev: 'SessionAttached', session: descriptor('a1', { agentSessionID: 'uuid-1' }) }),
    );
    await until('attach', () => attaches.length === 1);
    expect(attaches[0].agentSessionID).toBe('uuid-1');
  });

  it('survives a mid-line disconnect and reconciles from the next snapshot', async () => {
    const atc = await fakeAtc([
      added('a1', { agentSessionID: 'uuid-1' }),
      added('a2', { agentSessionID: 'uuid-2' }),
    ]);
    const log: string[] = [];
    const listener = listen(atc.path, log);
    await until('first snapshot', () => listener.sessions.size === 2);

    // Half a line, then the wire dies under it.
    atc.conns[0].write('{"v":3,"ev":"SessionState","session":{"id":"a1","sta');
    atc.conns[0].destroy();
    await atc.close();
    await until('lost', () => listener.connection === 'lost');

    // atc restarts: same path, a new fleet — a1 is gone, a3 is new.
    const atc2 = await fakeAtc(
      [added('a2', { agentSessionID: 'uuid-2' }), added('a3', { agentSessionID: 'uuid-3' })],
      atc.path,
    );
    cleanups.push(atc2.close);
    await until('reconnect', () => listener.connection === 'connected');
    await until('re-snapshot', () => listener.agentSessions.has('uuid-3'));
    // Reconciled: the dropped connection's fleet is replaced, not merged.
    expect([...listener.agentSessions.keys()].sort()).toEqual(['uuid-2', 'uuid-3']);
    // Two state changes, two lines: connected, lost, connected.
    expect(log.filter((l) => l.includes('connected'))).toHaveLength(2);
    expect(log.filter((l) => l.includes('lost'))).toHaveLength(1);
  });

  it('ignores unknown event names and unparseable lines', async () => {
    const atc = await fakeAtc([
      line({ ev: 'PermissionResolved', tool: 'Bash' }),
      'this is not json at all\n',
      line({ ev: 'SessionRenamed', s: 'a1', name: 'x', namedBy: 'user' }),
      added('a1', { agentSessionID: 'uuid-1' }),
    ]);
    cleanups.push(atc.close);
    const log: string[] = [];
    const listener = listen(atc.path, log);
    await until('the good line lands', () => listener.agentSessions.has('uuid-1'));
    expect(listener.sessions.size).toBe(1);
    expect(log).toHaveLength(1); // just the connect
  });

  it('logs an unrecognized protocol version once and keeps best-effort parsing', async () => {
    const atc = await fakeAtc([
      JSON.stringify({ v: 99, ev: 'SessionAdded', session: descriptor('a1', { agentSessionID: 'uuid-1' }) }) + '\n',
      JSON.stringify({ v: 99, ev: 'SessionAdded', session: descriptor('a2', { agentSessionID: 'uuid-2' }) }) + '\n',
    ]);
    cleanups.push(atc.close);
    const log: string[] = [];
    const listener = listen(atc.path, log);
    await until('best-effort upserts', () => listener.sessions.size === 2);
    const warnings = log.filter((l) => l.includes('protocol version'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('99');
    expect(listener.agentSessions.has('uuid-1')).toBe(true);
  });
});

describe('OrkDaemon with atc', () => {
  let repo: string;

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), 'ork-atc-daemon-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: repo },
    );
    await OrkStore.init(repo);
  });

  afterAll(async () => {
    releaseHomes();
    await rm(repo, { recursive: true, force: true });
  });

  it('connects through the ORK_ATC_EVENTS_SOCKET seam and builds the map', async () => {
    const atc = await fakeAtc([added('a1', { agentSessionID: 'uuid-1' })]);
    cleanups.push(atc.close);
    process.env.ORK_ATC_EVENTS_SOCKET = atc.path;
    cleanups.push(() => {
      delete process.env.ORK_ATC_EVENTS_SOCKET;
    });
    const daemon = await electDaemon(join(dir, `home-${serial++}`));
    cleanups.push(() => daemon.stop());
    await until('daemon sees the fleet', () => daemon.atc.agentSessions.has('uuid-1'));
    expect(daemon.atc.connection).toBe('connected');
  });

  it('starts, runs and serves with atc absent', async () => {
    process.env.ORK_ATC_EVENTS_SOCKET = join(dir, `atc-${serial++}.sock`); // nothing listens here
    cleanups.push(() => {
      delete process.env.ORK_ATC_EVENTS_SOCKET;
    });
    const daemon = await electDaemon(join(dir, `home-${serial++}`));
    cleanups.push(() => daemon.stop());
    expect(daemon.atc.connection).toBe('never');
    // Everything it does today: the service answers over the unix socket.
    const http = await import('node:http');
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        { socketPath: daemon.socketPath, path: '/health', method: 'GET' },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks).toString()));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(JSON.parse(body).ok).toBe(true);
  });
});
