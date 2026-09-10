import { closeSync, openSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { artifactBuild, homeLockPath, type ServerEvent } from '@ork/core';
import { OrkDaemon } from '../../src/server.js';

/**
 * An elected daemon, and a webview attached to it — the two things almost every
 * suite in this package needs and none of them can shortcut any more.
 *
 * There is one shape of daemon: the elected owner of an Ork home. So a suite
 * cannot start "a daemon for this repository" and talk to it; it wins a home,
 * hands the lock down, opens a logical session, and attaches a stream. That is
 * more setup than the per-repository daemon needed, and it is the setup a real
 * client does (specification `01M21RJYQP`, decisions 2 and 4).
 */

/** Every lock descriptor a suite has taken, so it can close them at teardown. */
const held: number[] = [];

/** Close every lock this fixture opened. Call it once, from `afterAll`. */
export function releaseHomes(): void {
  for (const fd of held.splice(0)) closeSync(fd);
}

/**
 * Win `home` and start a daemon on it.
 *
 * The `flock` is not taken here: this process is the only one addressing these
 * homes, and what the daemon checks is that the slot it was told about holds
 * the home's lock file. A suite that wants two homes contending takes the locks
 * itself.
 */
export async function electDaemon(
  home: string,
  opts: Omit<Parameters<typeof OrkDaemon.start>[0], 'home' | 'homeLockFd'> = {},
): Promise<OrkDaemon> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const fd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(fd);
  return OrkDaemon.start({ ui: false, ...opts, home, homeLockFd: fd });
}

/**
 * Register `checkout` with this daemon and answer with its registration ID.
 *
 * A tether is repository-qualified (`01M21W88E2`), so a suite that wants one
 * needs a registration before it can ask for it — and a registration is what
 * an Open produces. The session is the registry's own: nothing here needs a
 * handle, only the identity the daemon gave the repository.
 */
export async function registrationFor(daemon: OrkDaemon, checkout: string): Promise<string> {
  const session = daemon.registry.openSession();
  const opened = await daemon.registry.open(session, { checkout });
  return opened.registration.id;
}

/** A session on this daemon's loopback listener, opened over HTTP. */
export async function openSession(daemon: OrkDaemon): Promise<string> {
  const { port, token } = daemon.uiEndpoint!;
  const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-ork-build': artifactBuild().id,
    },
    body: JSON.stringify({ op: 'session.open', args: [] }),
  });
  const body = (await res.json()) as
    | { ok: true; result: { session: string } }
    | { ok: false; error: { message: string } };
  if (!body.ok) throw new Error(body.error.message);
  return body.result.session;
}

/**
 * A webview's event stream: a session, a socket on the loopback listener, and
 * the attach acknowledged.
 *
 * Resolves once the daemon has acknowledged the attach, because that is the
 * point at which the stream exists as far as the daemon is concerned — before
 * it, a presence broadcast has nowhere to go.
 */
export async function attachedUi(
  daemon: OrkDaemon,
  onEvent: (event: ServerEvent) => void = () => {},
): Promise<{ ws: WebSocket; session: string }> {
  const session = await openSession(daemon);
  const { port, token } = daemon.uiEndpoint!;
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/ws?token=${token}&build=${artifactBuild().id}`,
  );
  const attached = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the attach was never acknowledged')), 5000);
    ws.on('message', (data: Buffer) => {
      const event = JSON.parse(data.toString()) as ServerEvent;
      if (event.type === 'session.attached') {
        clearTimeout(timer);
        resolve();
      }
      onEvent(event);
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  await new Promise<void>((resolve) => ws.once('open', resolve));
  ws.send(JSON.stringify({ type: 'session.attach', session }));
  await attached;
  return { ws, session };
}
