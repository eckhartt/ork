/**
 * The Ork home as the shared service's address: where the lock, the socket and
 * the diagnostics live, and what a client compares an `ORK_SOCKET` override
 * against.
 *
 * One home, one service (specification `01M21RJYQP`, decision 2). Durable
 * state lives under the home rather than inside a versioned artifact, so a
 * binary upgrade replaces `versions/<build id>/` and leaves `daemon.sock`,
 * `service.lock`, `service.json` and `state.sqlite3` exactly where they were.
 *
 * Everything here is names and pure functions plus two small reads. There is
 * no `mkdir` in this file on purpose: creating the home is the native service
 * host's job, and it does it with the owner-only mode the specification fixes.
 * A client asking "which home am I addressing?" must be able to answer without
 * bringing one into existence.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { ServiceState } from './protocol.js';

/** The runtime endpoint: the private Unix socket the CLI speaks RPC over. */
export const DAEMON_SOCKET_FILE = 'daemon.sock';

/**
 * The election lock. Its inode is stable and it is never unlinked in normal
 * operation — the whole point of a lock file whose identity a second starter
 * can rely on. The lock, never the socket file, is the ownership proof.
 */
export const SERVICE_LOCK_FILE = 'service.lock';

/** Service diagnostics, readable without SQLite, Git, or a live daemon. */
export const SERVICE_FILE = 'service.json';

/** Where a detached daemon's stdout and stderr go once nobody holds its pipe. */
export const DAEMON_LOG_FILE = 'daemon.log';

/**
 * How long a starter waits for the elected owner to become ready before it
 * reports what it observed. It never kills the owner (specification
 * `01M21RJYQP`, decision 2).
 */
export const STARTUP_WAIT_MS = 10_000;

/** Not ready within the startup wait; carries the observed state. */
export const ORK_SERVICE_STARTING = 'ORK_SERVICE_STARTING';

/** `ORK_SOCKET` does not resolve to the selected home's service. */
export const ORK_SOCKET_OVERRIDE_STALE = 'ORK_SOCKET_OVERRIDE_STALE';

/**
 * What `service.json` holds. Written by the elected daemon, read by the native
 * host and by anything diagnosing a home — so every field is one a reader can
 * act on without opening a store.
 *
 * `startedAt` is the owning process's start time, not the time the file was
 * written: with the PID it is what identifies *this* process rather than
 * whatever later reused its number.
 */
export interface ServiceDiagnostics {
  ork: 'service';
  /** Diagnostics format, so a future shape is refused rather than misread. */
  version: 1;
  state: ServiceState;
  pid: number;
  /** ISO 8601, derived from the process's own uptime. */
  startedAt: string;
  /** The canonical Ork home this service owns. */
  home: string;
  /** The build ID of the artifact serving it. */
  build: string;
  /** The endpoint clients join. */
  socket: string;
  /**
   * The repository this daemon opened. One repository per daemon until
   * repositories open through the shared daemon (`01M21W82GR`).
   */
  repo: string | null;
}

/** `ORK_HOME` wins; otherwise `~/.ork`. The shim and the chassis say the same. */
export function orkHomeFrom(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env.ORK_HOME;
  if (override !== undefined && override !== '') {
    return isAbsolute(override) ? override : resolve(override);
  }
  return join(home, '.ork');
}

/**
 * The home as one absolute path both sides of a comparison will agree on.
 *
 * Realpath where the directory exists, the absolute path where it does not —
 * because this must never bring a home into being. A client checking an
 * `ORK_SOCKET` override and a daemon reporting its own home run this same
 * function over the same string, so a home nobody has created yet still
 * compares equal to itself.
 */
export function canonicalHome(home: string): string {
  const absolute = isAbsolute(home) ? home : resolve(home);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** The canonical Ork home this process addresses. */
export function homeOf(env: NodeJS.ProcessEnv = process.env, home?: string): string {
  return canonicalHome(orkHomeFrom(env, home));
}

export function homeSocketPath(home: string): string {
  return join(home, DAEMON_SOCKET_FILE);
}

export function homeLockPath(home: string): string {
  return join(home, SERVICE_LOCK_FILE);
}

export function serviceFilePath(home: string): string {
  return join(home, SERVICE_FILE);
}

export function daemonLogPath(home: string): string {
  return join(home, DAEMON_LOG_FILE);
}

/**
 * This process's start time, as an ISO timestamp.
 *
 * `process.uptime()` is measured from process start, so the subtraction gives
 * the moment the kernel began this process rather than the moment this line
 * ran. It is what a later force-stop compares against the PID before it
 * signals anything (`01M21W800G`).
 */
export function processStartedAt(now = Date.now(), uptimeSeconds = process.uptime()): string {
  return new Date(now - uptimeSeconds * 1000).toISOString();
}

/** A `service.json` document, or null when it is absent, unreadable or foreign. */
export function parseServiceDiagnostics(text: string): ServiceDiagnostics | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const doc = value as Record<string, unknown>;
  if (doc.ork !== 'service' || doc.version !== 1) return null;
  if (typeof doc.pid !== 'number' || typeof doc.home !== 'string') return null;
  return {
    ork: 'service',
    version: 1,
    state: typeof doc.state === 'string' ? (doc.state as ServiceState) : 'starting',
    pid: doc.pid,
    startedAt: typeof doc.startedAt === 'string' ? doc.startedAt : '',
    home: doc.home,
    build: typeof doc.build === 'string' ? doc.build : '',
    socket: typeof doc.socket === 'string' ? doc.socket : '',
    repo: typeof doc.repo === 'string' ? doc.repo : null,
  };
}

/** `service.json` under `home`, as far as it can be read. */
export function readServiceDiagnostics(home: string): ServiceDiagnostics | null {
  try {
    return parseServiceDiagnostics(readFileSync(serviceFilePath(home), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The refusal for an `ORK_SOCKET` that answers for a different home.
 *
 * An explicit override is never a fallback permission (specification
 * `01M21RJYQP`, decision 2): it either names the service for the home this
 * process selected, or it is stale and the only safe thing to do is say so and
 * name the variable to clear. Silently ignoring it would send the caller to a
 * second service; silently obeying it would send this home's writes to
 * another's.
 */
export function socketOverrideStaleMessage(input: {
  socket: string;
  selected: string;
  reported: string | null;
}): string {
  const found =
    input.reported === null
      ? 'it answers for no home at all'
      : `it serves the home ${input.reported}`;
  return (
    `ORK_SOCKET=${input.socket} does not name the service for ${input.selected} — ${found}. ` +
    'unset ORK_SOCKET, or point it at this home\'s service (ork daemon status --json names it)'
  );
}
