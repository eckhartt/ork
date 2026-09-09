import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  DirectClient,
  ORK_SOCKET_OVERRIDE_STALE,
  OrkError,
  git,
  homeOf,
  homeSocketPath,
  readServiceDiagnostics,
  socketOverrideStaleMessage,
  socketPathFor,
  type OrkClient,
} from '@ork/core';
import { SocketClient } from './socket-client.js';

/**
 * The service the shared home daemon binds, when it is serving *this*
 * checkout.
 *
 * The repository qualifier is the whole of the caution here. One home has one
 * daemon, but until repositories open through it (`01M21W82GR`) that daemon
 * serves exactly the repository it was started with — so joining it from
 * somewhere else would silently address another graph. The diagnostics record
 * which repository the elected owner opened; the socket is offered only when
 * that is the one being asked about.
 */
async function homeServiceFor(commonDir: string): Promise<string | null> {
  const service = readServiceDiagnostics(homeOf());
  if (service === null || service.state !== 'ready' || service.repo === null) return null;
  const socket = service.socket === '' ? homeSocketPath(service.home) : service.socket;
  if (!existsSync(socket)) return null;
  try {
    const theirs = await git(service.repo, 'rev-parse', '--git-common-dir');
    const resolved = isAbsolute(theirs) ? theirs : resolve(service.repo, theirs);
    return resolved === commonDir ? socket : null;
  } catch {
    return null;
  }
}

/**
 * Where a daemon serving this checkout would be listening, or null if there is
 * nowhere to look. Says nothing about whether anything answers there.
 *
 * Split out of `openClient` for `ork version`, which has to be able to report
 * "no daemon running for this repo" without falling back to a DirectClient —
 * opening the store is exactly what a version check must not need.
 *
 * Two places a socket can be, for as long as there are two kinds of daemon:
 * the elected home service, and the per-repository daemon the chassis still
 * spawns directly. The home service is preferred, because it is the one that
 * holds a lock; the repository-relative path is what the chassis's daemon
 * binds and retires with `01M21W8639`.
 */
export async function daemonSocketPath(cwd: string): Promise<string | null> {
  const explicit = process.env.ORK_SOCKET;
  if (explicit) return explicit;
  try {
    const common = await git(cwd, 'rev-parse', '--git-common-dir');
    const commonDir = isAbsolute(common) ? common : resolve(cwd, common);
    const shared = await homeServiceFor(commonDir);
    if (shared !== null) return shared;
    const socketPath = socketPathFor(commonDir);
    return existsSync(socketPath) ? socketPath : null;
  } catch {
    // not a repo
    return null;
  }
}

/**
 * Check an explicit `ORK_SOCKET` against the home this process selected.
 *
 * An override is never a fallback permission (specification `01M21RJYQP`,
 * decision 2). A socket that answers is not thereby the right one: an exported
 * `ORK_SOCKET` left over from another home's service, or from a worker session
 * started against a different `ORK_HOME`, answers perfectly well and serves
 * somebody else's state. The canonical home in the health reply is the only
 * thing that settles it, so it is compared, and a mismatch is refused by name
 * with the variable to clear.
 */
export async function connectOverride(socket: string): Promise<SocketClient> {
  const client = await SocketClient.connect(socket);
  if (client === null) {
    throw new OrkError(
      `ORK_SOCKET=${socket} is set but no daemon answered`,
      ORK_SOCKET_OVERRIDE_STALE,
    );
  }
  const selected = homeOf();
  if (client.daemon.home !== selected) {
    throw new OrkError(
      socketOverrideStaleMessage({
        socket,
        selected,
        reported: client.daemon.home,
      }),
      ORK_SOCKET_OVERRIDE_STALE,
    );
  }
  return client;
}

/**
 * Pick the transport. ORK_SOCKET (exported into worker sessions) or a live
 * daemon on the socket for this repo means thin client; otherwise the CLI
 * embeds the library directly and is itself the single writer.
 */
export async function openClient(cwd: string): Promise<OrkClient> {
  const explicit = process.env.ORK_SOCKET;
  // An exported ORK_SOCKET that doesn't answer, or answers for another home,
  // is an error and not a fallback: worker sessions must never become second
  // writers, and must never become writers to the wrong home.
  if (explicit) return connectOverride(explicit);
  const socketPath = await daemonSocketPath(cwd);
  if (socketPath) {
    const client = await SocketClient.connect(socketPath);
    if (client) return client;
  }
  return DirectClient.open(cwd);
}
