/**
 * The upgrade-required responder: what answers at an old endpoint while the
 * cutover is running.
 *
 * "Old explicit socket locations receive an upgrade-required responder while
 * maintenance is active so inherited clients fail rather than attach to the
 * new global service. Fresh ordinary old clients thereafter hit format 3 and
 * refuse" (specification `01M21RJYQP`, decision 9).
 *
 * The two halves of that sentence are two different barriers and they cover
 * two different clients:
 *
 * - An **inherited** client — an agent whose `ORK_SOCKET` names
 *   `<common>/ork/ork.sock`, an old CLI already holding that path — reconnects
 *   during maintenance and must be told to upgrade. An empty socket path would
 *   give it `ECONNREFUSED`, which reads as "the daemon is down, start one", and
 *   the one it would start is the old one. So something has to be listening,
 *   and what it says has to be a code an agent can branch on.
 * - A **fresh** old client afterwards opens the repository, reads the manifest
 *   and finds format 3, which its own gate refuses. That is why this responder
 *   is torn down at `ready` and not before: it is the barrier for exactly the
 *   window in which the format gate is not yet true.
 *
 * It is not a graph service and answers nothing else. Every request, whatever
 * its method, path or body, gets one JSON object with `ORK_UPGRADE_REQUIRED`
 * and the sentence that says what to do — which is the same shape the daemon's
 * own RPC refusals have, so a client that parses one parses this.
 */
import { createServer, type Server } from 'node:http';
import { mkdirSync, statSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname } from 'node:path';

import { ORK_UPGRADE_REQUIRED } from './protocol.js';

/** One old endpoint, answered for as long as maintenance lasts. */
export interface UpgradeResponder {
  /** The socket path this is bound to. */
  readonly path: string;
  /** Stop answering and remove the socket file. Idempotent. */
  close(): Promise<void>;
}

/** The words an inherited client is given. */
export function upgradeRequiredMessage(input: { socket: string; home: string }): string {
  return (
    `${input.socket} is a retired ork endpoint. the ork service for ${input.home} is doing its ` +
    'one-time cutover to the shared daemon, and this repository is being converted to graph ' +
    'format 3. this build of ork cannot serve it: clear ORK_SOCKET from this session, upgrade to ' +
    'the installed ork, and run your command again. active agents must also acquire a new claim ' +
    'token and tether again — a claim taken before the cutover is not one the new service honours'
  );
}

/**
 * Is something already listening here?
 *
 * A connect, and deliberately nothing more. An HTTP request against a socket
 * whose server has been SIGKILLed never settles on this runtime and the request
 * timeout does not fire, so asking the thing that answers *what* it is would
 * hang the cutover on exactly the case the cutover exists to detect. A
 * successful connect is enough: something holds this path, so it is not ours
 * to take.
 *
 * `ECONNREFUSED` on a socket file that exists is the signature of an abnormal
 * exit — the file outlived its listener — and that is a quiesced endpoint with
 * litter, not a live writer.
 */
export function endpointLive(path: string, timeoutMs = 250): Promise<boolean> {
  try {
    if (!statSync(path).isSocket()) return Promise.resolve(false);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (live: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(live);
    };
    const socket = connect(path);
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Bind a responder at one old endpoint.
 *
 * The caller has already established quiescence — `endpointLive` is how, and
 * a live endpoint blocks the cutover rather than reaching here — so a socket
 * file still sitting at this path is the leftover of an exited process and is
 * unlinked before the bind. That is the same reasoning the daemon's own start
 * uses for `daemon.sock`, and it is safe for the same reason: something else
 * holds the exclusion, so no live owner can exist.
 */
export async function bindUpgradeResponder(input: {
  path: string;
  home: string;
}): Promise<UpgradeResponder> {
  const body = JSON.stringify({
    ok: false,
    error: {
      code: ORK_UPGRADE_REQUIRED,
      message: upgradeRequiredMessage({ socket: input.path, home: input.home }),
    },
  });

  const server: Server = createServer((req, res) => {
    // Drain the request so a client that sent a body is not left writing into
    // a socket nobody is reading; the answer does not depend on it.
    req.resume();
    res.writeHead(503, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    });
    res.end(body);
  });

  mkdirSync(dirname(input.path), { recursive: true });
  try {
    unlinkSync(input.path);
  } catch {
    /* nothing there, which is the ordinary case */
  }

  await new Promise<void>((ok, no) => {
    server.once('error', no);
    server.listen(input.path, ok);
  });

  let closed = false;
  return {
    path: input.path,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await new Promise<void>((done) => server.close(() => done()));
      try {
        unlinkSync(input.path);
      } catch {
        /* already gone */
      }
    },
  };
}
