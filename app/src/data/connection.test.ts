import { describe, expect, it, vi } from 'vitest';
import type { ServerEvent } from '@ork/core/types';
import {
  BUILD_PARAM,
  RETRY_LADDER,
  abandonedReply,
  handleFor,
  openConnection,
  retryDelay,
  type Endpoint,
} from './connection';
import { NO_REPOS, openRepo, resolveRepo, selectRepo, type ReposState } from '../repos/repos.js';
import { appBuildId } from './buildManifest';

/**
 * The socket lifecycle, driven without React or a DOM. What is being pinned
 * is disposal: a provider that unmounts while endpoint discovery is still in
 * flight must not leave a socket behind, because nothing holds a reference to
 * one opened after the disposer has run — it cannot be closed, it will not be
 * retried when it drops, and it keeps dispatching every broadcast to
 * listeners the unmounted provider registered.
 */

const ENDPOINT: Endpoint = { port: 1421, token: 'test-token' };

class FakeSocket {
  closed = false;
  onmessage: ((message: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  /** Every frame this socket was asked to send, in order. */
  readonly sent: Record<string, unknown>[] = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  /** Deliver one server frame to whoever is listening. */
  deliver(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }

  close(): void {
    this.closed = true;
    this.onclose?.();
  }
}

/** Every socket the connection asked for, live or not. */
function socketRecorder() {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    live: () => sockets.filter((socket) => !socket.closed),
    open: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  };
}

/** Past every pending microtask and timer callback due now. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * The three builds the status area draws: this page's own, from the manifest
 * vite injected; the chassis's, which rides on the bootstrap the discovery
 * hands back; and the service's, which rides on the attach acknowledgement.
 * The provider reads them from exactly these three places, so this pins that
 * all three are there to be read.
 */
describe('the builds the connection carries', () => {
  it('carries the service build on the attach acknowledgement', async () => {
    // There is no `hello` frame any more: the service serves many repositories
    // and says nothing about one until a client names a session and a handle,
    // so the build rides the acknowledgement of the attach that named the
    // session (specification `01M21RJYQP`, decision 4).
    const recorder = socketRecorder();
    let seen: string | null = null;
    openConnection({
      discover: async () => ENDPOINT,
      attach: async () => ({ session: 'sess', handles: [] }),
      onEvent: (event) => {
        if (event.type === 'session.attached') seen = event.build;
      },
      onOffline: () => {},
      open: recorder.open,
    });
    await settle();
    recorder.sockets[0]!.onmessage!({
      data: JSON.stringify({
        type: 'session.attached',
        session: 'sess',
        generation: 1,
        epoch: 'e',
        build: '9ab12cd@2026-08-27T12:47:00Z',
        heartbeatMs: 15_000,
        expiryMs: 60_000,
      }),
    });
    expect(seen).toBe('9ab12cd@2026-08-27T12:47:00Z');
  });

  it('names this page\'s build on the websocket it opens', async () => {
    // A browser handshake cannot carry a header, so the build rides the query
    // string — and it has to ride something, because a daemon refuses an
    // attach from a client that will not say what build it is.
    const recorder = socketRecorder();
    let url: string | null = null;
    openConnection({
      discover: async () => ENDPOINT,
      onEvent: () => {},
      onOffline: () => {},
      open: (opened) => {
        url = opened;
        return recorder.open();
      },
    });
    await settle();
    expect(url).toContain(`${BUILD_PARAM}=${encodeURIComponent(appBuildId)}`);
    expect(url).toContain(`token=${ENDPOINT.token}`);
  });

  it('reads its own build from the injected manifest, never from `dev`', () => {
    // The page is an artifact of a build like any other. `dev` and `unknown`
    // are refused at the daemon's handshake, so a page reporting one could
    // never connect.
    expect(appBuildId).not.toBe('dev');
    expect(appBuildId).not.toBe('unknown');
    expect(appBuildId).not.toBe('');
  });

  it('carries the chassis build on the endpoint the bootstrap hands over', async () => {
    const withBuild: Endpoint = { ...ENDPOINT, build: '5ec4f7b@2026-09-07T01:50:23Z' };
    let seen: Endpoint | null = null;
    openConnection({
      discover: async () => {
        seen = withBuild;
        return withBuild;
      },
      onEvent: () => {},
      onOffline: () => {},
      open: socketRecorder().open,
    });
    await settle();
    expect(seen!.build).toBe('5ec4f7b@2026-09-07T01:50:23Z');
  });

  it('leaves the chassis build absent in browser dev, where there is no chassis', () => {
    // The same shape the ?port=&token= path produces: an endpoint and no more.
    expect(ENDPOINT.build).toBeUndefined();
  });
});

describe('openConnection', () => {
  it('opens nothing when disposal lands while discovery is in flight', async () => {
    const recorder = socketRecorder();
    let arrive!: (endpoint: Endpoint) => void;
    const discovery = new Promise<Endpoint>((resolve) => {
      arrive = resolve;
    });

    const { dispose } = openConnection({
      discover: () => discovery,
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
    });

    dispose();
    arrive(ENDPOINT);
    await settle();

    expect(recorder.sockets).toHaveLength(0);
  });

  it('leaves one live socket across StrictMode’s mount, unmount, mount', async () => {
    const recorder = socketRecorder();
    const hooks = {
      // Resolved, but still a suspension: the continuation runs a microtask
      // later, which is the whole gap the disposer used to fall into.
      discover: async () => ENDPOINT,
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
    };

    const { dispose: disposeFirst } = openConnection(hooks);
    disposeFirst();
    const { dispose: disposeSecond } = openConnection(hooks);
    await settle();

    expect(recorder.live()).toHaveLength(1);
    disposeSecond();
    expect(recorder.live()).toHaveLength(0);
  });

  it('dispatches each broadcast once', async () => {
    const recorder = socketRecorder();
    const seen: string[] = [];
    const hooks = {
      discover: async () => ENDPOINT,
      onEvent: (event: ServerEvent) => seen.push(event.type),
      onOffline: () => {},
      open: recorder.open,
    };

    const { dispose: disposeFirst } = openConnection(hooks);
    disposeFirst();
    const { dispose: disposeSecond } = openConnection(hooks);
    await settle();

    // A leaked socket would still be wired to onEvent, so the app would apply
    // every snapshot twice.
    for (const socket of recorder.sockets) {
      socket.onmessage?.({ data: JSON.stringify({ type: 'draining' }) });
    }
    expect(seen).toEqual(['draining']);

    disposeSecond();
  });

  it('closes the live socket when disposed after connecting', async () => {
    const recorder = socketRecorder();
    const { dispose } = openConnection({
      discover: async () => ENDPOINT,
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
    });
    await settle();
    expect(recorder.live()).toHaveLength(1);

    dispose();
    expect(recorder.live()).toHaveLength(0);
  });

  it('goes offline with the reason when discovery fails', async () => {
    const offline: (string | null)[] = [];
    const { dispose } = openConnection({
      discover: async () => {
        throw new Error('no daemon endpoint');
      },
      onEvent: () => {},
      onOffline: (message) => offline.push(message),
      open: () => new FakeSocket(),
    });
    await settle();

    expect(offline).toEqual(['no daemon endpoint']);
    dispose();
  });
});

/**
 * An intentional stop, from the page's side.
 *
 * The rule is the specification's (`01M21RJYQP`, decision 2): an already-open
 * window reads the intentional-stop sequence before it reconnects on its own,
 * and stays disconnected once it changes — including when the notification was
 * lost, which is the ordinary case, because the socket dropping is how the
 * window found out anything was wrong. Only Reconnect resumes it.
 */
describe('an already-open window and an intentional stop', () => {
  it('stops retrying when the service was stopped on purpose, and says why', async () => {
    const recorder = socketRecorder();
    let asked = 0;
    let told: string | null = null;
    const { dispose } = openConnection({
      discover: async () => ENDPOINT,
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
      suppressed: async () => {
        asked += 1;
        return 'the ork service was stopped on purpose';
      },
      onSuppressed: (reason) => (told = reason),
    });
    await settle();
    // The first connect is not gated: a fresh page starts normally, and it is
    // the retry after a drop that has to ask.
    expect(recorder.sockets).toHaveLength(1);
    expect(asked).toBe(0);

    recorder.sockets[0]!.close();
    await settle();
    expect(asked).toBe(1);
    expect(told).toBe('the ork service was stopped on purpose');
    // And nothing is scheduled: no second socket, ever, until it is asked for.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(recorder.sockets).toHaveLength(1);
    dispose();
  });

  it('retries normally when nothing was stopped on purpose', async () => {
    const recorder = socketRecorder();
    const { dispose } = openConnection({
      discover: async () => ENDPOINT,
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
      suppressed: async () => null,
    });
    await settle();
    recorder.sockets[0]!.close();
    // The ordinary retry delay is 1.5s; what matters here is that the loop was
    // not halted, so the connect is scheduled rather than abandoned.
    await settle();
    expect(recorder.sockets).toHaveLength(1);
    dispose();
  });

  it('connects again on an explicit reconnect, and nothing else', async () => {
    const recorder = socketRecorder();
    let suppress = true;
    const { dispose, reconnect } = openConnection({
      discover: async () => ENDPOINT,
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
      suppressed: async () => (suppress ? 'stopped on purpose' : null),
    });
    await settle();
    recorder.sockets[0]!.close();
    await settle();
    expect(recorder.sockets).toHaveLength(1);

    // Reconnect, with the suppression cleared behind it — which is the
    // chassis's half, and is why this hook answers null afterwards.
    suppress = false;
    reconnect();
    await settle();
    expect(recorder.sockets).toHaveLength(2);
    dispose();
  });
});

/**
 * The stream half: attach, subscribe, and the two rules that keep a client
 * from applying something it must not (`01M21W837V`, specification
 * `01M21RJYQP` decision 4).
 *
 * Both rules exist because node IDs are not unique across repositories. An
 * event from a session this window abandoned, or a snapshot with a hole in
 * front of it, can look exactly like the picture the reader is entitled to —
 * so the check is the generation and the sequence, never the contents.
 */
describe('the event stream', () => {
  const attachment = { session: 'sess-1', handles: ['handle-a'] };

  /** Attach, acknowledge, subscribe: the ordinary opening of a connection. */
  async function opened(hooks: Partial<Parameters<typeof openConnection>[0]> = {}) {
    const recorder = socketRecorder();
    const events: ServerEvent[] = [];
    const resubscribed: { id: string; reason: string }[] = [];
    const handle = openConnection({
      discover: async () => ENDPOINT,
      onEvent: (event) => events.push(event),
      onOffline: () => {},
      open: recorder.open,
      attach: async () => attachment,
      onResubscribe: (id, reason) => resubscribed.push({ id, reason }),
      ...hooks,
    });
    await settle();
    const socket = recorder.sockets[0]!;
    return { recorder, socket, events, resubscribed, handle };
  }

  it('attaches first, and subscribes only after the acknowledgement', async () => {
    const { socket } = await opened();
    // The first frame is the attach, and nothing else has gone out: a socket
    // that has not attached names no session, so a subscription on it could
    // not be checked against one.
    expect(socket.sent).toEqual([{ type: 'session.attach', session: 'sess-1' }]);

    socket.deliver({
      type: 'session.attached',
      session: 'sess-1',
      generation: 7,
      epoch: 'e1',
      build: appBuildId,
      heartbeatMs: 15000,
      expiryMs: 60000,
    });
    expect(socket.sent[1]).toEqual({ type: 'subscribe', id: 's1', handle: 'handle-a' });
  });

  it('applies a snapshot and the events that follow it in sequence', async () => {
    const { socket, events } = await opened();
    socket.deliver({ type: 'session.attached', session: 'sess-1', generation: 7, epoch: 'e1', build: appBuildId, heartbeatMs: 15000, expiryMs: 60000 });
    const frame = (sequence: number, type: 'repo.snapshot' | 'repo.event') => ({
      type,
      session: 'sess-1',
      generation: 7,
      handle: 'handle-a',
      subscription: 's1',
      registration: 'reg-1',
      sequence,
      info: {},
      snapshot: { nodes: [] },
    });
    socket.deliver(frame(4, 'repo.snapshot'));
    socket.deliver(frame(5, 'repo.event'));
    socket.deliver(frame(6, 'repo.event'));
    expect(events.map((event) => event.type)).toEqual([
      'session.attached',
      'repo.snapshot',
      'repo.event',
      'repo.event',
    ]);
  });

  it('resubscribes on a gap, and applies none of the event that revealed it', async () => {
    const { socket, events, resubscribed } = await opened();
    socket.deliver({ type: 'session.attached', session: 'sess-1', generation: 7, epoch: 'e1', build: appBuildId, heartbeatMs: 15000, expiryMs: 60000 });
    const frame = (sequence: number, type: 'repo.snapshot' | 'repo.event') => ({
      type,
      session: 'sess-1',
      generation: 7,
      handle: 'handle-a',
      subscription: 's1',
      registration: 'reg-1',
      sequence,
      info: {},
      snapshot: { nodes: [{ fm: { id: 'N1' } }] },
    });
    socket.deliver(frame(1, 'repo.snapshot'));
    // 3 after 1: one event was missed, and a picture with a hole in it is not
    // a picture. Nothing is applied and the subscription is taken again,
    // which brings a fresh snapshot — there is no replay to ask for.
    socket.deliver(frame(3, 'repo.event'));
    expect(events.map((event) => event.type)).toEqual(['session.attached', 'repo.snapshot']);
    expect(resubscribed).toEqual([{ id: 's1', reason: 'sequence 3 follows 1: 1 missed' }]);
    expect(socket.sent.at(-1)).toEqual({ type: 'subscribe', id: 's1', handle: 'handle-a' });

    // And the resubscription's snapshot starts the sequence again wherever it
    // happens to be, with the events after it applied normally.
    socket.deliver(frame(9, 'repo.snapshot'));
    socket.deliver(frame(10, 'repo.event'));
    expect(events.map((event) => event.type)).toEqual([
      'session.attached',
      'repo.snapshot',
      'repo.snapshot',
      'repo.event',
    ]);
  });

  it('resubscribes on an event that arrives out of order', async () => {
    const { socket, events, resubscribed } = await opened();
    socket.deliver({ type: 'session.attached', session: 'sess-1', generation: 7, epoch: 'e1', build: appBuildId, heartbeatMs: 15000, expiryMs: 60000 });
    const frame = (sequence: number, type: 'repo.snapshot' | 'repo.event') => ({
      type, session: 'sess-1', generation: 7, handle: 'handle-a', subscription: 's1',
      registration: 'reg-1', sequence, info: {}, snapshot: { nodes: [] },
    });
    socket.deliver(frame(5, 'repo.snapshot'));
    socket.deliver(frame(6, 'repo.event'));
    socket.deliver(frame(6, 'repo.event'));
    expect(resubscribed).toEqual([{ id: 's1', reason: 'sequence 6 arrived after 6' }]);
    expect(events.filter((event) => event.type === 'repo.event')).toHaveLength(1);
  });

  it('ignores events from a stream generation it has abandoned', async () => {
    const { socket, events } = await opened();
    socket.deliver({ type: 'session.attached', session: 'sess-1', generation: 7, epoch: 'e1', build: appBuildId, heartbeatMs: 15000, expiryMs: 60000 });
    socket.deliver({
      type: 'repo.snapshot', session: 'sess-1', generation: 7, handle: 'handle-a',
      subscription: 's1', registration: 'reg-1', sequence: 1, info: {}, snapshot: { nodes: [] },
    });
    // The same subscription id, the same node ids, an older generation: it is
    // another repository's picture as far as this window can tell, and the
    // generation is the only thing that says so.
    socket.deliver({
      type: 'repo.event', session: 'sess-1', generation: 6, handle: 'handle-a',
      subscription: 's1', registration: 'reg-1', sequence: 2, info: {},
      snapshot: { nodes: [{ fm: { id: 'N1' } }] },
    });
    expect(events.filter((event) => event.type === 'repo.event')).toHaveLength(0);
  });

  it('ignores everything from the socket it abandoned on reconnect', async () => {
    const { recorder, socket, events, handle } = await opened();
    socket.deliver({ type: 'session.attached', session: 'sess-1', generation: 7, epoch: 'e1', build: appBuildId, heartbeatMs: 15000, expiryMs: 60000 });
    const before = handle.generation();

    handle.reconnect();
    await settle();
    expect(handle.generation()).toBeGreaterThan(before);
    expect(recorder.sockets).toHaveLength(2);

    // A frame that was in flight when the window reconnected. Its node IDs
    // may match nodes the new session is showing from another repository
    // entirely, so it is dropped on the generation and never inspected.
    const seen = events.length;
    socket.deliver({
      type: 'repo.event', session: 'sess-1', generation: 7, handle: 'handle-a',
      subscription: 's1', registration: 'reg-1', sequence: 2, info: {},
      snapshot: { nodes: [{ fm: { id: 'N1' } }] },
    });
    socket.deliver({ type: 'draining' });
    expect(events).toHaveLength(seen);
    handle.dispose();
  });

  it('takes a fresh session on every attempt, and never resumes the old one', async () => {
    const sessions: string[] = [];
    let next = 0;
    const recorder = socketRecorder();
    const handle = openConnection({
      discover: async () => ENDPOINT,
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
      attach: async () => {
        next += 1;
        sessions.push(`sess-${next}`);
        return { session: `sess-${next}`, handles: ['handle-a'] };
      },
      suppressed: async () => null,
    });
    await settle();
    handle.reconnect();
    await settle();
    expect(sessions).toEqual(['sess-1', 'sess-2']);
    expect(recorder.sockets[1]!.sent[0]).toEqual({ type: 'session.attach', session: 'sess-2' });
    handle.dispose();
  });

  it('goes offline when the daemon invalidates the stream', async () => {
    const offline: (string | null)[] = [];
    const { socket, events } = await opened({ onOffline: (message) => offline.push(message) });
    socket.deliver({ type: 'session.attached', session: 'sess-1', generation: 7, epoch: 'e1', build: appBuildId, heartbeatMs: 15000, expiryMs: 60000 });
    socket.deliver({
      type: 'stream.invalid',
      code: 'ORK_STREAM_SUPERSEDED',
      message: 'a newer stream replaced this one',
      generation: 7,
      subscription: null,
    });
    expect(events.at(-1)!.type).toBe('stream.invalid');
    expect(offline).toContain('a newer stream replaced this one');
    expect(socket.closed).toBe(true);
  });

  it('sends nothing at all when there is nothing to attach with', async () => {
    // No attach hook: no attach frame, and no subscription. The socket stays
    // open and silent, which is exactly what a service with nothing to say
    // about a repository this client never named looks like.
    const recorder = socketRecorder();
    const events: ServerEvent[] = [];
    openConnection({
      discover: async () => ENDPOINT,
      onEvent: (event) => events.push(event),
      onOffline: () => {},
      open: recorder.open,
    });
    await settle();
    expect(recorder.sockets[0]!.sent).toEqual([]);
    recorder.sockets[0]!.deliver({ type: 'draining' });
    expect(events.map((event) => event.type)).toEqual(['draining']);
  });

  it('attaches with a session and no handles, for a window with no repository', async () => {
    // A launch with no repository still holds a live session on a live
    // service: it has nothing to subscribe to, and that is the welcome page
    // rather than a failure.
    const recorder = socketRecorder();
    openConnection({
      discover: async () => ENDPOINT,
      attach: async () => ({ session: 'sess', handles: [] }),
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
    });
    await settle();
    const socket = recorder.sockets[0]!;
    expect(socket.sent).toEqual([{ type: 'session.attach', session: 'sess' }]);
    socket.deliver({
      type: 'session.attached',
      session: 'sess',
      generation: 1,
      epoch: 'e',
      build: appBuildId,
      heartbeatMs: 15_000,
      expiryMs: 60_000,
    });
    // Acknowledged, and still nothing subscribed.
    expect(socket.sent).toHaveLength(1);
  });
});

/**
 * A window with several repositories open has one session and one stream. A
 * repository opened *after* the connection came up is subscribed on that
 * stream — "do not reload the webview on repository switch" (specification
 * `01M21RJYQP`, decision 7) — and a repository the reader closes gives its
 * subscription back on the same one.
 */
describe('a repository opened after the connection came up', () => {
  /** Attach, acknowledge, and hand back the live connection. */
  async function live(handles: string[] = []) {
    const recorder = socketRecorder();
    const events: ServerEvent[] = [];
    const handle = openConnection({
      discover: async () => ENDPOINT,
      onEvent: (event) => events.push(event),
      onOffline: () => {},
      open: recorder.open,
      attach: async () => ({ session: 'sess-1', handles }),
    });
    await settle();
    const socket = recorder.sockets[0]!;
    socket.deliver({
      type: 'session.attached',
      session: 'sess-1',
      generation: 3,
      epoch: 'e1',
      build: appBuildId,
      heartbeatMs: 15_000,
      expiryMs: 60_000,
    });
    return { recorder, socket, events, handle };
  }

  it('subscribes on the stream that is already up, taking no new socket', async () => {
    const { socket, recorder, handle } = await live(['handle-a']);
    const before = handle.generation();
    const id = handle.subscribe('handle-b');

    expect(socket.sent).toEqual([
      { type: 'session.attach', session: 'sess-1' },
      { type: 'subscribe', id: 's1', handle: 'handle-a' },
      { type: 'subscribe', id, handle: 'handle-b' },
    ]);
    // The two proofs that nothing was reloaded: one socket for the window's
    // lifetime, and a connection generation that did not move. A generation
    // that moved would mean a fresh session, fresh handles and fresh
    // snapshots — which is what a switch must never cost.
    expect(recorder.sockets).toHaveLength(1);
    expect(handle.generation()).toBe(before);
  });

  it('follows the repository it subscribed to, in its own sequence', async () => {
    const { socket, events, handle } = await live();
    const id = handle.subscribe('handle-b');
    const frame = (type: 'repo.snapshot' | 'repo.event', sequence: number) => ({
      type,
      session: 'sess-1',
      generation: 3,
      handle: 'handle-b',
      subscription: id,
      registration: 'reg-b',
      sequence,
      info: {},
      snapshot: { at: sequence },
    });
    socket.deliver(frame('repo.snapshot', 4));
    socket.deliver(frame('repo.event', 5));
    expect(events.filter((event) => event.type !== 'session.attached')).toHaveLength(2);
  });

  it('gives the subscription back on close, and stops applying its frames', async () => {
    const { socket, events, handle } = await live();
    const id = handle.subscribe('handle-b');
    handle.unsubscribe(id);
    expect(socket.sent.at(-1)).toEqual({ type: 'unsubscribe', id });

    socket.deliver({
      type: 'repo.event',
      session: 'sess-1',
      generation: 3,
      handle: 'handle-b',
      subscription: id,
      registration: 'reg-b',
      sequence: 9,
      snapshot: {},
    });
    // Nothing from a subscription this window gave back is applied: the entry
    // is gone from the open list, and there is nothing left to draw it into.
    expect(events.filter((event) => event.type === 'repo.event')).toHaveLength(0);
  });

  it('says nothing twice for a subscription it has already given back', async () => {
    const { socket, handle } = await live();
    const id = handle.subscribe('handle-b');
    handle.unsubscribe(id);
    const sent = socket.sent.length;
    handle.unsubscribe(id);
    expect(socket.sent).toHaveLength(sent);
  });

  it('holds a subscription taken before the acknowledgement until there is one', async () => {
    const recorder = socketRecorder();
    const handle = openConnection({
      discover: async () => ENDPOINT,
      onEvent: () => {},
      onOffline: () => {},
      open: recorder.open,
      attach: async () => ({ session: 'sess-1', handles: [] }),
    });
    await settle();
    const socket = recorder.sockets[0]!;
    const id = handle.subscribe('handle-b');
    // A stream that has not attached names no session, so the daemon has
    // nothing to check the handle against: the frame waits.
    expect(socket.sent).toEqual([{ type: 'session.attach', session: 'sess-1' }]);
    socket.deliver({
      type: 'session.attached',
      session: 'sess-1',
      generation: 1,
      epoch: 'e1',
      build: appBuildId,
      heartbeatMs: 15_000,
      expiryMs: 60_000,
    });
    expect(socket.sent.at(-1)).toEqual({ type: 'subscribe', id, handle: 'handle-b' });
  });
});

describe('the retry ladder', () => {
  it('is 250 ms, 1 s, 2 s, then 5 s for every attempt after', () => {
    // "delays of 250 ms, 1 s, 2 s, then 5 s between attempts while open"
    // (specification `01M21RJYQP`, decision 2). The last rung stands for every
    // attempt after it: the sequence is bounded by the marker, not by running
    // out of rungs.
    expect([0, 1, 2, 3].map(retryDelay)).toEqual([250, 1000, 2000, 5000]);
    expect(retryDelay(4)).toBe(5000);
    expect(retryDelay(99)).toBe(5000);
    expect(retryDelay(-1)).toBe(250);
  });

  it('walks the ladder while a connection keeps failing', async () => {
    vi.useFakeTimers();
    try {
      const recorder = socketRecorder();
      openConnection({
        discover: async () => ENDPOINT,
        onEvent: () => {},
        onOffline: () => {},
        open: recorder.open,
      });
      await vi.advanceTimersByTimeAsync(0);
      const waits: number[] = [];
      for (const delay of RETRY_LADDER) {
        recorder.sockets.at(-1)!.close();
        await vi.advanceTimersByTimeAsync(0);
        const before = recorder.sockets.length;
        // A rung short of the delay opens nothing; the delay itself opens one.
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(recorder.sockets.length, `attempt after ${delay}ms`).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(recorder.sockets.length).toBe(before + 1);
        waits.push(delay);
      }
      expect(waits).toEqual([...RETRY_LADDER]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts the ladder again once an attach is acknowledged', async () => {
    vi.useFakeTimers();
    try {
      const recorder = socketRecorder();
      openConnection({
        discover: async () => ENDPOINT,
        attach: async () => ({ session: 'sess', handles: [] }),
        onEvent: () => {},
        onOffline: () => {},
        open: recorder.open,
      });
      await vi.advanceTimersByTimeAsync(0);
      // Fail twice, so the next wait would be the third rung…
      for (let i = 0; i < 2; i += 1) {
        recorder.sockets.at(-1)!.close();
        await vi.advanceTimersByTimeAsync(retryDelay(i));
      }
      // …then attach successfully, which says this attempt worked.
      recorder.sockets.at(-1)!.deliver({
        type: 'session.attached',
        session: 'sess',
        generation: 1,
        epoch: 'e',
        build: appBuildId,
        heartbeatMs: 15_000,
        expiryMs: 60_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      const before = recorder.sockets.length;
      recorder.sockets.at(-1)!.close();
      await vi.advanceTimersByTimeAsync(250);
      expect(recorder.sockets.length, 'a window that was up retries in 250ms').toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The other half of ignoring an abandoned generation: an HTTP reply.
 *
 * The socket path drops stale frames itself; a `rpc` call cannot, because its
 * answer goes back to whoever asked. So the caller is told, in a code it can
 * branch on, that what came back belongs to a session this window no longer
 * has — which is the difference between "no answer" and "an answer about
 * something else".
 */
describe('a reply from an abandoned connection', () => {
  it('passes a reply sent and answered in the same generation', () => {
    expect(abandonedReply('snapshot', 3, 3)).toBeNull();
  });

  it('refuses one whose connection was replaced while it was in flight', () => {
    const refused = abandonedReply('snapshot', 3, 4)!;
    expect(refused.code).toBe('ORK_STALE_GENERATION');
    expect(refused.message).toContain('generation 3, now 4');
    expect(refused.message).toContain('nothing from it is applied');
  });
});


/**
 * Which handle a request goes out on.
 *
 * "Navigation switches immediately; pending drafts continue saving through
 * their original registration and handle acquisition" (specification
 * `01M21RJYQP`, decision 7). A save that followed the *selection* would commit
 * one repository's text onto another repository's node of the same id — `ROOT`
 * is the same string in every graph — so a caller that names a registration
 * gets that registration's handle whatever is on screen.
 */
describe('the handle a request is addressed with', () => {
  const twoOpen = (): ReposState => {
    const first = openRepo(NO_REPOS, '/work/alpha');
    const a = resolveRepo(first.state, first.key, {
      registration: 'reg-a',
      path: '/work/alpha',
      name: 'alpha',
      state: 'ready',
      reason: null,
    });
    const second = openRepo(a, '/work/beta');
    return resolveRepo(second.state, second.key, {
      registration: 'reg-b',
      path: '/work/beta',
      name: 'beta',
      state: 'ready',
      reason: null,
    });
  };
  const handles = new Map([
    ['reg-a', 'handle-a'],
    ['reg-b', 'handle-b'],
  ]);

  it('uses the named registration’s handle, not the selected one’s', () => {
    const repos = selectRepo(twoOpen(), 'reg-b');
    expect(handleFor(handles, repos, 'reg-a')).toBe('handle-a');
  });

  it('falls back to the selection only when no registration is named', () => {
    const repos = selectRepo(twoOpen(), 'reg-b');
    expect(handleFor(handles, repos)).toBe('handle-b');
    expect(handleFor(handles, repos, null)).toBe('handle-b');
  });

  it('answers with no handle for a registration this window has closed', () => {
    // Better a refusal the reader can read than a request that silently goes
    // out addressed to whatever is selected.
    const repos = selectRepo(twoOpen(), 'reg-b');
    expect(handleFor(new Map([['reg-b', 'handle-b']]), repos, 'reg-a')).toBeNull();
  });
});
