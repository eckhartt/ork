import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  ORK_SOCKET_OVERRIDE_STALE,
  OrkError,
  assertDaemonNotRetired,
  homeOf,
  homeSocketPath,
  socketOverrideStaleMessage,
  type OrkClient,
} from '@ork/core';
import { SocketClient } from './socket-client.js';
import { startService } from './service.js';
import { remoteStore, remoteUnsupported, selectRoute } from './remote.js';

/**
 * How the CLI reaches a graph: through the one service that owns this Ork
 * home, always.
 *
 * There is no direct-store path here any more. "Production CLI direct-store
 * fallback is removed. Core direct-store access remains a library/test seam
 * and an internal daemon facility, not an alternative user execution path"
 * (specification `01M21RJYQP`, decision 1) — because a CLI that quietly opened
 * the store when no daemon answered was a second writer, and a second writer
 * is the whole of what the shared daemon exists to prevent.
 *
 * The per-repository socket is gone from here too. The chassis still spawns a
 * per-repository daemon and the daemon still serves one, but nothing the user
 * types reaches it: joining it from the CLI would mean two services able to
 * write one graph with no lock between them. That path retires when the
 * chassis joins the shared daemon (`01M21W8639`).
 */

/**
 * The checkout an invocation means: explicit `--repo`, otherwise `ORK_REPO`,
 * otherwise the working directory.
 *
 * The order is the specification's (decision 3), and it is the order the
 * daemon and the chassis launch path already used — the CLI adopts the same
 * convention with the same meaning rather than inventing a second one. It is
 * independent of anything the UI has selected.
 */
export function checkoutFor(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const chosen = explicit ?? env.ORK_REPO ?? cwd;
  return isAbsolute(chosen) ? chosen : resolve(cwd, chosen);
}

/**
 * Where this home's service listens, or null if there is nowhere to look.
 * Says nothing about whether anything answers there.
 *
 * Kept for `ork version`, which has to be able to report "no service is
 * running" without starting one and without opening a store — a version check
 * that needed either could not run in the situations it exists for.
 */
export async function daemonSocketPath(_cwd?: string): Promise<string | null> {
  const explicit = process.env.ORK_SOCKET;
  if (explicit) return explicit;
  const socket = homeSocketPath(homeOf());
  return existsSync(socket) ? socket : null;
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
 * Connect to this home's service, starting it through the native host if it is
 * not running — the same election `ork daemon start` performs, because there is
 * only one way to start a service and a first graph command has to be able to
 * use it (user story 1).
 */
export async function connectHomeService(checkout: string): Promise<SocketClient> {
  // Whole-daemon retirement: a retired home has no local service to join or
  // elect, override or not. Nothing here is a fallback for a migrated graph.
  assertDaemonNotRetired(homeOf());
  const explicit = process.env.ORK_SOCKET;
  // An exported ORK_SOCKET that doesn't answer, or answers for another home,
  // is an error and not a fallback: worker sessions must never become second
  // writers, and must never become writers to the wrong home.
  if (explicit) return connectOverride(explicit);

  const socket = homeSocketPath(homeOf());
  if (existsSync(socket)) {
    const client = await SocketClient.connect(socket);
    if (client !== null) return client;
  }
  // Nothing answered: elect one. The checkout goes along as the `--repo` hint
  // the host passes and the diagnostics record; the service opens no
  // repository from it, and this command opens its own a moment later.
  const report = await startService({ repo: checkout });
  const endpoint = report.socket ?? socket;
  const started = await SocketClient.connect(endpoint);
  if (started === null) {
    throw new OrkError(
      `the ork service for ${report.home} is ${report.state} and did not answer on ${endpoint}` +
        `${report.error ? ` — ${report.error.code}: ${report.error.message}` : ''}. ` +
        'run `ork daemon status` for the whole picture',
      report.error?.code ?? 'ORK_SERVICE_STARTING',
    );
  }
  return started;
}

/**
 * A client for one repository, over the home service: a logical session, then
 * a handle on the repository this invocation means.
 *
 * Two round trips before any command runs, and both are the contract:
 * `session.open` is what makes this process a client at all, and `repo.open`
 * is what registers the repository, takes its lock and builds its context. The
 * handle that comes back is what every later request is routed by.
 */
export async function openClient(
  checkout: string,
  opts: { init?: boolean; maintenance?: boolean } = {},
): Promise<OrkClient> {
  // A checkout associated with a migrated graph never reaches the local
  // service: not through a graph command, and not through init, maintenance
  // or anything else that opens a client here.
  const route = selectRoute({ repo: checkout, store: remoteStore() });
  if (route.kind === 'remote') throw remoteUnsupported(route);
  const client = await connectHomeService(checkout);
  try {
    await client.openSession();
    await client.openRepo(checkout, opts);
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
  return client;
}
