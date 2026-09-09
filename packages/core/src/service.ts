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
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  ORK_CONTROL_STORAGE,
  type PendingCounts,
  type ServiceState,
  type StopKind,
  type StopMarker,
} from './protocol.js';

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

/**
 * The repository lock, inside the Git common directory this repository *is*.
 *
 * It sits beside the per-repository socket the chassis's daemon still binds
 * (`<common>/ork/ork.sock`), because that directory is already the place a
 * repository's machine-local scratch lives and it is shared by every linked
 * worktree — which is exactly the set of checkouts that must share one lock.
 * It is created once, never truncated and never unlinked in normal operation:
 * a `flock` belongs to an open file description, and a lock file whose inode
 * moves is a lock two processes can both believe they hold (specification
 * `01M21RJYQP`, decision 2).
 */
export const REPO_LOCK_FILE = 'repo.lock';

/** Where a detached daemon's stdout and stderr go once nobody holds its pipe. */
export const DAEMON_LOG_FILE = 'daemon.log';

/** Machine-local state: registrations, presentation state, tethers, recents. */
export const LOCAL_STATE_FILE = 'state.sqlite3';

/**
 * Where a migration keeps its own papers: the local-state record, and (for a
 * schema-only upgrade or a cutover) its backups.
 *
 * Under Ork home and *outside* `versions/`, so a binary upgrade that replaces
 * the artifact set leaves an interrupted migration's record exactly where the
 * next start looks for it (specification `01M21RJYQP`, decisions 6 and 9).
 */
export const MIGRATIONS_DIR = 'migrations';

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
  /**
   * The kernel's own start time for this PID, `SECONDS.MICROSECONDS`, read at
   * election through the native host. Null where it could not be read.
   *
   * `startedAt` is what the process says about itself and is for humans;
   * this is what the kernel says about it, and it is the half a force-stop
   * compares before it signals anything. The pair is the identity
   * (specification `01M21RJYQP`, decision 2): a PID alone is reused, and a
   * self-reported time proves nothing about the process now wearing that
   * number.
   */
  startTime: string | null;
  /**
   * The service epoch: a fresh random identifier on every start, so a client
   * naming it in a stop cannot stop a service that already replaced the one
   * it meant. A crash or force-stop is followed by a new epoch, by
   * construction — nothing carries it forward.
   */
  epoch: string;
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
  /**
   * The intentional-stop sequence: durable, carried across restarts, and only
   * ever replaced by a marker with a higher sequence. A UI that remembers this
   * value stays disconnected once it changes even if the notification was lost.
   */
  stop: StopMarker | null;
  /**
   * What the service still owes. Written on every state change and on each
   * drain progress tick, so an observer with no socket — the native host, a
   * CLI of another build — can watch a drain finish.
   */
  pending: PendingCounts;
}

/** Nothing pending. The value a service reports before it has accepted work. */
export const NOTHING_PENDING: PendingCounts = { operations: 0, commits: 0 };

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

/**
 * The lock file for one repository, given its canonical Git common directory.
 *
 * Its parent (`<common>/ork`) is created by whoever takes the lock; the store
 * already puts its data worktree there.
 */
export function repoLockPath(gitCommonDir: string): string {
  return join(gitCommonDir, 'ork', REPO_LOCK_FILE);
}

export function serviceFilePath(home: string): string {
  return join(home, SERVICE_FILE);
}

export function daemonLogPath(home: string): string {
  return join(home, DAEMON_LOG_FILE);
}

/** The local-state database this home's service owns. */
export function localStatePath(home: string): string {
  return join(home, LOCAL_STATE_FILE);
}

/** One migration's directory, by its migration ID. */
export function migrationDirPath(home: string, migration: string): string {
  return join(home, MIGRATIONS_DIR, migration);
}

/** Where every migration's directory lives. */
export function migrationsRoot(home: string): string {
  return join(home, MIGRATIONS_DIR);
}

/**
 * Write a small document where a crash can only leave the old one or the new
 * one: temp file, fsync, rename, fsync the directory.
 *
 * The same sequence `writeServiceDiagnostics` uses, factored out because the
 * local-state record needs it for exactly the same reason — it is what makes
 * "made durable in the local-state record before the next phase begins" true
 * rather than hoped for (specification `01M21RJYQP`, decision 6).
 */
export function writeDurableDocument(path: string, text: string, mode = 0o600): void {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    const fd = openSync(temp, 'w', mode);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      /* the temp file may never have existed */
    }
    throw err;
  }
  fsyncDirectory(dirname(path));
}

/**
 * Push a directory's own entries to the disk.
 *
 * A rename is not durable until its directory is: without this a crash can
 * leave the new file written and the directory still naming the old one. Best
 * effort by design — a filesystem that refuses a directory fsync has still
 * committed the file, and there is nothing further a caller could do.
 */
export function fsyncDirectory(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* nothing further to do */
  }
}

/** Push one file's contents to the disk, by path. */
export function fsyncFile(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
    startTime: typeof doc.startTime === 'string' && doc.startTime !== '' ? doc.startTime : null,
    epoch: typeof doc.epoch === 'string' ? doc.epoch : '',
    home: doc.home,
    build: typeof doc.build === 'string' ? doc.build : '',
    socket: typeof doc.socket === 'string' ? doc.socket : '',
    repo: typeof doc.repo === 'string' ? doc.repo : null,
    stop: parseStopMarker(doc.stop),
    pending: parsePending(doc.pending),
  };
}

/** A stop marker as far as it can be read, or null when there is none. */
export function parseStopMarker(value: unknown): StopMarker | null {
  if (typeof value !== 'object' || value === null) return null;
  const doc = value as Record<string, unknown>;
  if (typeof doc.sequence !== 'number' || !Number.isFinite(doc.sequence)) return null;
  // The kind is read as itself rather than validated against this build's
  // three: a marker written by a later build must still suppress a restart in
  // this one, and it can only do that if it survives the read.
  return {
    sequence: doc.sequence,
    kind: (typeof doc.kind === 'string' ? doc.kind : 'graceful') as StopKind,
    at: typeof doc.at === 'string' ? doc.at : '',
    reason: typeof doc.reason === 'string' && doc.reason !== '' ? doc.reason : null,
    by: typeof doc.by === 'string' && doc.by !== '' ? doc.by : null,
  };
}

function parsePending(value: unknown): PendingCounts {
  if (typeof value !== 'object' || value === null) return { ...NOTHING_PENDING };
  const doc = value as Record<string, unknown>;
  return {
    operations: typeof doc.operations === 'number' ? doc.operations : 0,
    commits: typeof doc.commits === 'number' ? doc.commits : 0,
  };
}

/** The marker a reader must honour when two are in hand: the later sequence. */
export function laterMarker(a: StopMarker | null, b: StopMarker | null): StopMarker | null {
  if (a === null) return b;
  if (b === null) return a;
  return b.sequence > a.sequence ? b : a;
}

/** The sequence a new marker takes: one past whatever is recorded. */
export function nextStopSequence(current: StopMarker | null): number {
  return (current?.sequence ?? 0) + 1;
}

/**
 * Write `service.json` durably, or throw.
 *
 * Whole document, temp file, fsync, rename, fsync the directory — in that
 * order, because the ordering is the durability. A reader never sees half a
 * document (rename is atomic), and a stop that returns success has a marker
 * that survives losing power, which is the specification's rule: *never report
 * a successful intentional stop without its durable marker*.
 *
 * Synchronous on purpose. It runs at election, on each state change and on
 * each drain progress tick — a handful of times in a service's life — and
 * being synchronous is what lets the caller treat "it returned" as "it is on
 * disk" with no window in between.
 */
export function writeServiceDiagnostics(home: string, doc: ServiceDiagnostics): void {
  // Temp file, fsync, rename, fsync the directory — the sequence that leaves a
  // crash with either the old document or the new one and never half of
  // either. Shared with the local-state record, which needs it for the same
  // reason (`writeDurableDocument`).
  writeDurableDocument(serviceFilePath(home), JSON.stringify(doc, null, 2) + '\n');
}

/** A refusal a caller can branch on, raised where a marker will not persist. */
export class ControlStorageError extends Error {
  readonly code = ORK_CONTROL_STORAGE;
  constructor(home: string, cause: unknown) {
    super(
      `the intentional-stop sequence could not be recorded in ${serviceFilePath(home)}: ` +
        `${(cause as Error)?.message ?? String(cause)} — the service is unchanged and still ` +
        'accepting work; repair the storage, or end the process explicitly',
    );
    this.name = 'ControlStorageError';
  }
}

/**
 * Record a stop marker, and prove it landed.
 *
 * Read what is there, take the next sequence, write the whole document
 * durably, then **read it back** and check the sequence: a write that appeared
 * to succeed and did not is exactly the failure this ordering exists to catch,
 * and the specification forbids reporting a successful intentional stop
 * without its durable marker.
 *
 * `base` is what to write around the marker when there is no readable document
 * — a service that never got far enough to write one still records why it
 * could not (specification `01M21RJYQP`, decision 2, the startup-failure
 * marker).
 */
export function recordStopMarker(input: {
  home: string;
  kind: StopKind;
  reason?: string | null;
  by?: string | null;
  /** Applied over the document being written; the marker itself is not. */
  patch?: Partial<ServiceDiagnostics>;
  base?: Partial<ServiceDiagnostics>;
  now?: () => number;
}): { marker: StopMarker; doc: ServiceDiagnostics } {
  const now = input.now ?? Date.now;
  const current = readServiceDiagnostics(input.home);
  const marker: StopMarker = {
    sequence: nextStopSequence(current?.stop ?? null),
    kind: input.kind,
    at: new Date(now()).toISOString(),
    reason: input.reason ?? null,
    by: input.by ?? null,
  };
  const blank: ServiceDiagnostics = {
    ork: 'service',
    version: 1,
    state: 'stopped',
    pid: process.pid,
    startedAt: '',
    startTime: null,
    epoch: '',
    home: input.home,
    build: '',
    socket: '',
    repo: null,
    stop: null,
    pending: { ...NOTHING_PENDING },
  };
  const doc: ServiceDiagnostics = {
    ...blank,
    ...(current ?? {}),
    ...(input.base ?? {}),
    ...(input.patch ?? {}),
    // Last, and unconditionally: the marker is the reason this write exists.
    stop: marker,
  };
  try {
    writeServiceDiagnostics(input.home, doc);
  } catch (err) {
    throw new ControlStorageError(input.home, err);
  }
  const back = readServiceDiagnostics(input.home);
  if (back?.stop?.sequence !== marker.sequence) {
    throw new ControlStorageError(
      input.home,
      new Error('the document read back does not carry the marker that was just written'),
    );
  }
  return { marker, doc };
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
