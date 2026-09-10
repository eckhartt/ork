import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_HANDLE_INVALID,
  ORK_NOT_ATTACHED,
  ORK_SESSION_INVALID,
  ORK_STREAM_SUPERSEDED,
  ORK_UNKNOWN_DELIVERY,
  OrkStore,
  artifactBuild,
  homeLockPath,
  homeSocketPath,
  type RepoOpenResult,
  type RpcResponse,
  type ServerEvent,
  type SessionOpenResult,
  type ZoomResult,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';

/**
 * The ordered event stream (`01M21W837V`): attach, then subscribe, then a
 * snapshot and strictly increasing events after it, on one generation.
 *
 * Everything is asserted through a real WebSocket against a real elected
 * service with a real repository. The daemon's own `settle()` seam replaces
 * sleeping past the 120ms coalescing window; nothing here polls a wall clock
 * for a frame it should be told about.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held: number[] = [];
const sockets: WebSocket[] = [];

function rpc(socketPath: string, body: Record<string, unknown>): Promise<RpcResponse> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        timeout: 30_000,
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

/** A client of one event stream: it records every frame and can wait for one. */
class Client {
  readonly frames: ServerEvent[] = [];
  private waiters: { match: (event: ServerEvent) => boolean; settle: (event: ServerEvent) => void }[] = [];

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

  /** The next frame matching, or one already seen since `from`. */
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
        () => reject(new Error(`no ${type} frame arrived; saw ${this.frames.map((f) => f.type).join(', ')}`)),
        15_000,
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

  get types(): string[] {
    return this.frames.map((frame) => frame.type);
  }
}

async function elect(name: string, opts: { navigationTimeoutMs?: number } = {}): Promise<OrkDaemon> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  const daemon = await OrkDaemon.start({ ui: true, home, homeLockFd: lockFd, ...opts });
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

/** An elected service, a repository, a session and a handle: the usual opening. */
async function ready(name: string, opts: { navigationTimeoutMs?: number } = {}): Promise<{
  daemon: OrkDaemon;
  socket: string;
  repo: string;
  session: string;
  handle: string;
  registration: string;
}> {
  const daemon = await elect(name, opts);
  const socket = homeSocketPath(daemon.home);
  const repo = await makeRepo(name);
  const opened = ok(await rpc(socket, { op: 'session.open', args: [] })) as SessionOpenResult;
  const repoOpen = ok(
    await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: opened.session }),
  ) as RepoOpenResult;
  return {
    daemon,
    socket,
    repo,
    session: opened.session,
    handle: repoOpen.handle,
    registration: repoOpen.registration.id,
  };
}

/** Make this client answer every navigation it is sent, the way a window does. */
function answerWith(client: Client, outcome: 'navigated' | 'refused' | 'invalid'): void {
  client.ws.on('message', (raw) => {
    const event = JSON.parse(String(raw)) as ServerEvent;
    if (event.type !== 'navigate') return;
    client.send({ type: 'navigation.result', navigation: event.navigation, outcome, reason: null });
  });
}

const create = (socket: string, session: string, handle: string, title: string) =>
  rpc(socket, { op: 'create', args: [{ type: 'feature', title }], session, handle });

/** The node id out of a `create` reply, which answers with the whole snapshot. */
const createdId = (response: RpcResponse): string => {
  const node = ok(response) as { fm: { id: string } };
  expect(typeof node.fm.id).toBe('string');
  return node.fm.id;
};

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-stream-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('the stream begins with an attach exchange', () => {
  it('acknowledges a generation, and refuses subscription commands before it', async () => {
    const world = await ready('attach');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);

    // Too early: the socket names no session, so there is nothing to check a
    // handle against and the refusal says so by name.
    client.send({ type: 'subscribe', id: 'sub-1', handle: world.handle });
    const early = await client.next('stream.invalid');
    expect(early.code).toBe(ORK_NOT_ATTACHED);
    expect(early.generation).toBeNull();

    client.send({ type: 'session.attach', session: world.session });
    const attached = await client.next('session.attached');
    expect(attached.session).toBe(world.session);
    expect(attached.generation).toBeGreaterThan(0);
    expect(attached.epoch).toBe(world.daemon.epoch);
    expect(attached.build).toBe(BUILD);
    expect(attached.heartbeatMs).toBe(15_000);
    expect(attached.expiryMs).toBe(60_000);
  }, 60_000);

  it('refuses an attach that names no session, and closes the socket', async () => {
    const world = await ready('attach-bad');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: 'invented' });
    const refused = await client.next('stream.invalid');
    expect(refused.code).toBe(ORK_SESSION_INVALID);
    await new Promise<void>((resolve) => client.ws.once('close', () => resolve()));
  }, 60_000);

  it('sends presence to a ui stream on attach, carrying the atc generation', async () => {
    const world = await ready('attach-presence');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: world.session });
    const presence = await client.next('presence');
    // No atc in these suites: never connected, so generation zero and no
    // picture inside it to sequence.
    expect(presence.atc).toBe('never');
    expect(presence.generation).toBe(0);
    expect(presence.sequence).toBe(0);
  }, 60_000);
});

describe('a repository subscription is a snapshot and then a sequence', () => {
  it('delivers the snapshot on the stream, then strictly increasing events', async () => {
    const world = await ready('subscribe');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: world.session });
    const attached = await client.next('session.attached');

    client.send({ type: 'subscribe', id: 'sub-1', handle: world.handle });
    const snapshot = await client.next('repo.snapshot');
    expect(snapshot.session).toBe(world.session);
    expect(snapshot.handle).toBe(world.handle);
    expect(snapshot.subscription).toBe('sub-1');
    expect(snapshot.registration).toBe(world.registration);
    expect(snapshot.generation).toBe(attached.generation);
    expect(snapshot.sequence).toBe(0);
    expect(snapshot.info.repoRoot).toBe(world.repo);
    const before = snapshot.snapshot.nodes.length;

    ok(await create(world.socket, world.session, world.handle, 'One'));
    await world.daemon.registry.contextsOpen[0]!.settle();
    const first = await client.next('repo.event');
    expect(first.sequence).toBe(1);
    expect(first.subscription).toBe('sub-1');
    expect(first.snapshot.nodes.length).toBe(before + 1);

    ok(await create(world.socket, world.session, world.handle, 'Two'));
    await world.daemon.registry.contextsOpen[0]!.settle();
    const second = await client.next('repo.event', (event) => event.sequence > 1);
    expect(second.sequence).toBe(2);
    expect(second.snapshot.nodes.length).toBe(before + 2);

    // The order on the wire, not only the numbers: the snapshot came first.
    expect(client.types.indexOf('repo.snapshot')).toBeLessThan(client.types.indexOf('repo.event'));
  }, 60_000);

  it('yields either the changed snapshot or the event after it, never neither', async () => {
    // The race the boundary exists for: a commit in flight while a
    // subscription is being registered. Whichever order the lane takes them
    // in, the subscriber ends up holding the change.
    const world = await ready('race');
    for (let round = 0; round < 8; round += 1) {
      const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
      client.send({ type: 'session.attach', session: world.session });
      await client.next('session.attached');

      const title = `Racing ${round}`;
      const committing = create(world.socket, world.session, world.handle, title);
      client.send({ type: 'subscribe', id: `race-${round}`, handle: world.handle });
      const snapshot = await client.next('repo.snapshot');
      const created = createdId(await committing);
      await world.daemon.registry.contextsOpen[0]!.settle();

      const inSnapshot = snapshot.snapshot.nodes.some((node) => node.fm.id === created);
      if (!inSnapshot) {
        const event = await client.next('repo.event', (e) =>
          e.snapshot.nodes.some((node) => node.fm.id === created),
        );
        expect(event.sequence).toBeGreaterThan(snapshot.sequence);
      }
      client.ws.close();
    }
  }, 120_000);

  it('refuses a subscription on a handle this session does not hold', async () => {
    const world = await ready('bad-handle');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: world.session });
    await client.next('session.attached');
    client.send({ type: 'subscribe', id: 'sub-1', handle: 'invented' });
    const refused = await client.next('stream.invalid');
    expect(refused.code).toBe(ORK_HANDLE_INVALID);
    expect(refused.subscription).toBe('sub-1');
    // The stream itself is fine: one subscription's mistake is not the
    // socket's, and a real subscribe still works on it.
    client.send({ type: 'subscribe', id: 'sub-2', handle: world.handle });
    expect((await client.next('repo.snapshot')).subscription).toBe('sub-2');
  }, 60_000);

  it('stops delivering once unsubscribed', async () => {
    const world = await ready('unsubscribe');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: world.session });
    await client.next('session.attached');
    client.send({ type: 'subscribe', id: 'sub-1', handle: world.handle });
    await client.next('repo.snapshot');
    client.send({ type: 'unsubscribe', id: 'sub-1' });
    await new Promise((done) => setTimeout(done, 50));

    ok(await create(world.socket, world.session, world.handle, 'Unheard'));
    await world.daemon.registry.contextsOpen[0]!.settle();
    await new Promise((done) => setTimeout(done, 100));
    expect(client.types).not.toContain('repo.event');
  }, 60_000);
});

describe('one session, one live generation', () => {
  it('invalidates the older stream before the newer one can deliver', async () => {
    const world = await ready('generations');
    const first = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    first.send({ type: 'session.attach', session: world.session });
    const one = await first.next('session.attached');
    first.send({ type: 'subscribe', id: 'sub-1', handle: world.handle });
    await first.next('repo.snapshot');

    const second = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    second.send({ type: 'session.attach', session: world.session });
    const two = await second.next('session.attached');
    expect(two.generation).toBeGreaterThan(one.generation);

    const superseded = await first.next('stream.invalid');
    expect(superseded.code).toBe(ORK_STREAM_SUPERSEDED);
    expect(superseded.generation).toBe(one.generation);

    // The old stream's subscription went with it, so a change after the
    // replacement reaches the new generation and nothing else.
    second.send({ type: 'subscribe', id: 'sub-2', handle: world.handle });
    await second.next('repo.snapshot');
    const seenByFirst = first.frames.length;
    ok(await create(world.socket, world.session, world.handle, 'After the replacement'));
    await world.daemon.registry.contextsOpen[0]!.settle();
    const event = await second.next('repo.event');
    expect(event.generation).toBe(two.generation);
    expect(first.frames.length).toBe(seenByFirst);
    expect(first.frames.filter((frame) => frame.type === 'repo.event')).toHaveLength(0);
  }, 60_000);

  it('gives navigation to the stream that attached most recently', async () => {
    const world = await ready('navigation');
    const older = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    older.send({ type: 'session.attach', session: world.session });
    await older.next('session.attached');

    // A second session, so the first stream is not superseded — two windows,
    // and the newest attach is the one a navigation is addressed to.
    const other = ok(await rpc(world.socket, { op: 'session.open', args: [] })) as SessionOpenResult;
    const newer = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    newer.send({ type: 'session.attach', session: other.session });
    await newer.next('session.attached');
    answerWith(newer, 'navigated');

    const created = createdId(await create(world.socket, world.session, world.handle, 'Zoom me'));
    const zoomed = ok(
      await rpc(world.socket, {
        op: 'zoom',
        args: [created],
        session: world.session,
        handle: world.handle,
      }),
    ) as ZoomResult;
    expect(zoomed.outcome).toBe('navigated');
    expect((await newer.next('navigate')).id).toBe(created);
    expect(older.frames.filter((frame) => frame.type === 'navigate')).toHaveLength(0);
  }, 60_000);

  it('never navigates a stream a newer generation invalidated', async () => {
    // "A stream invalidated by a newer generation never receives navigation"
    // (specification `01M21RJYQP`, decision 4). One session, two attaches: the
    // first stream is superseded before the second is anywhere near a command,
    // and it must not be reachable by one afterwards.
    const world = await ready('navigation-superseded');
    const first = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    first.send({ type: 'session.attach', session: world.session });
    await first.next('session.attached');
    // The superseded stream answers every navigation it is sent. If it ever
    // received one, the daemon would report `navigated` and this would pass on
    // the wrong evidence — so the assertion is on the frames it saw.
    answerWith(first, 'navigated');

    const second = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    second.send({ type: 'session.attach', session: world.session });
    await second.next('session.attached');
    await first.next('stream.invalid');
    answerWith(second, 'navigated');

    const created = createdId(await create(world.socket, world.session, world.handle, 'One window'));
    ok(
      await rpc(world.socket, {
        op: 'zoom',
        args: [created],
        session: world.session,
        handle: world.handle,
      }),
    );
    expect((await second.next('navigate')).id).toBe(created);
    expect(first.frames.filter((frame) => frame.type === 'navigate')).toHaveLength(0);
  }, 60_000);

  it('reports no ui when every stream has gone', async () => {
    const world = await ready('no-ui');
    const created = createdId(await create(world.socket, world.session, world.handle, 'Nobody home'));
    const response = await rpc(world.socket, {
      op: 'zoom',
      args: [created],
      session: world.session,
      handle: world.handle,
    });
    expect(response.ok).toBe(false);
    expect((response as { ok: false; error: { code: string } }).error.code).toBe('ORK_NO_UI');
  }, 60_000);

  it('answers unknown delivery for a window that takes it and says nothing', async () => {
    // "The daemon waits 5 seconds for the result; after that an explicit zoom
    // returns unknown delivery." Unknown rather than failed: the frame reached
    // a live socket and the navigation may well have happened, so the CLI is
    // told to look at the window rather than to send it again.
    const world = await ready('navigation-silent', { navigationTimeoutMs: 250 });
    const silent = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    silent.send({ type: 'session.attach', session: world.session });
    await silent.next('session.attached');

    const created = createdId(await create(world.socket, world.session, world.handle, 'No answer'));
    const response = await rpc(world.socket, {
      op: 'zoom',
      args: [created],
      session: world.session,
      handle: world.handle,
    });
    expect(response.ok).toBe(false);
    expect((response as { ok: false; error: { code: string } }).error.code).toBe(
      ORK_UNKNOWN_DELIVERY,
    );
    // It was delivered — the window simply did not answer.
    expect(silent.frames.filter((frame) => frame.type === 'navigate')).toHaveLength(1);
  }, 60_000);

  it('does not wait out the deadline for a window that vanished', async () => {
    // A vanished UI is never going to answer, and spending five seconds to say
    // so helps nobody. Same code, because the caller can do nothing different
    // with a second name for it.
    const world = await ready('navigation-vanished', { navigationTimeoutMs: 30_000 });
    const going = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    going.send({ type: 'session.attach', session: world.session });
    await going.next('session.attached');
    going.ws.on('message', (raw) => {
      const event = JSON.parse(String(raw)) as ServerEvent;
      if (event.type === 'navigate') going.ws.close();
    });

    const created = createdId(await create(world.socket, world.session, world.handle, 'Gone'));
    const started = Date.now();
    const response = await rpc(world.socket, {
      op: 'zoom',
      args: [created],
      session: world.session,
      handle: world.handle,
    });
    expect((response as { ok: false; error: { code: string } }).error.code).toBe(
      ORK_UNKNOWN_DELIVERY,
    );
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('ignores a result for a navigation nobody is waiting on', async () => {
    // A duplicate, or one for a command whose caller already gave up. Dropped
    // in silence, and the stream stays perfectly usable afterwards.
    const world = await ready('navigation-stray');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: world.session });
    await client.next('session.attached');
    client.send({ type: 'navigation.result', navigation: 'nav-nobody-sent', outcome: 'navigated', reason: null });
    answerWith(client, 'navigated');

    const created = createdId(await create(world.socket, world.session, world.handle, 'Still fine'));
    const zoomed = ok(
      await rpc(world.socket, {
        op: 'zoom',
        args: [created],
        session: world.session,
        handle: world.handle,
      }),
    ) as ZoomResult;
    expect(zoomed.outcome).toBe('navigated');
  }, 60_000);
});

describe('a session ending takes its stream with it', () => {
  it('invalidates the stream and its subscriptions when the session closes', async () => {
    const world = await ready('close-stream');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: world.session });
    await client.next('session.attached');
    client.send({ type: 'subscribe', id: 'sub-1', handle: world.handle });
    await client.next('repo.snapshot');

    ok(await rpc(world.socket, { op: 'session.close', args: [], session: world.session }));
    const ended = await client.next('stream.invalid');
    expect(ended.code).toBe(ORK_SESSION_INVALID);
    expect(world.daemon.registry.contextsOpen[0]!.subscriberCount).toBe(0);
  }, 60_000);

  it('drops the subscription when the socket goes away', async () => {
    const world = await ready('drop-stream');
    const client = await Client.open(world.daemon.uiEndpoint!.port, world.daemon.uiEndpoint!.token);
    client.send({ type: 'session.attach', session: world.session });
    await client.next('session.attached');
    client.send({ type: 'subscribe', id: 'sub-1', handle: world.handle });
    await client.next('repo.snapshot');
    expect(world.daemon.registry.contextsOpen[0]!.subscriberCount).toBe(1);

    client.ws.close();
    for (let i = 0; i < 100 && world.daemon.registry.contextsOpen[0]!.subscriberCount > 0; i += 1) {
      await new Promise((done) => setTimeout(done, 25));
    }
    expect(world.daemon.registry.contextsOpen[0]!.subscriberCount).toBe(0);
    expect(world.daemon.registry.liveStreams).toHaveLength(0);
  }, 60_000);
});
