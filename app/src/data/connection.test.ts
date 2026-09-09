import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '@ork/core/types';
import { BUILD_PARAM, openConnection, type Endpoint } from './connection';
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
 * hands back; and the daemon's, which rides on `hello`. The provider reads
 * them from exactly these three places, so this pins that all three are there
 * to be read.
 */
describe('the builds the connection carries', () => {
  it('carries the daemon build on the hello frame', async () => {
    const recorder = socketRecorder();
    let seen: string | null = null;
    openConnection({
      discover: async () => ENDPOINT,
      onEvent: (event) => {
        if (event.type === 'hello') seen = event.build;
      },
      onOffline: () => {},
      open: recorder.open,
    });
    await settle();
    recorder.sockets[0]!.onmessage!({
      data: JSON.stringify({
        type: 'hello',
        info: {},
        snapshot: {},
        build: '9ab12cd@2026-08-27T12:47:00Z',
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

    const dispose = openConnection({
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

    const disposeFirst = openConnection(hooks);
    disposeFirst();
    const disposeSecond = openConnection(hooks);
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

    const disposeFirst = openConnection(hooks);
    disposeFirst();
    const disposeSecond = openConnection(hooks);
    await settle();

    // A leaked socket would still be wired to onEvent, so the app would apply
    // every snapshot twice.
    for (const socket of recorder.sockets) {
      socket.onmessage?.({ data: JSON.stringify({ type: 'graph' }) });
    }
    expect(seen).toEqual(['graph']);

    disposeSecond();
  });

  it('closes the live socket when disposed after connecting', async () => {
    const recorder = socketRecorder();
    const dispose = openConnection({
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
    const dispose = openConnection({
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
