import { dlopen, FFIType, suffix } from 'bun:ffi';
import { closeSync, constants, fstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { ORK_REPO_OWNED_ELSEWHERE } from '../protocol.js';
import { repoLockPath } from '../service.js';
import { OrkError } from '../types.js';

/**
 * Permanent advisory locks: the daemon's repository lock, and the managed
 * service's home and graph locks — one `flock` per permanent lock file, taken
 * on a descriptor the owner keeps.
 *
 * Extracted from `packages/daemon/src/repo/lock.ts` (which re-exports it
 * unchanged) so the managed API service and the legacy restore command share
 * one implementation rather than growing a second. Node-only, behind the
 * `@ork/core/supervised` entry: it binds libc through `bun:ffi`, which neither
 * the root entry nor the browser-safe `@ork/core/remote` may drag in.
 *
 * The runtime ruling (`01M21P31YA`, "Locks") deleted the native host's
 * acquire-lock mode and put this here instead: "the daemon takes its own
 * `flock` on a descriptor it holds, through `bun:ffi` against the platform
 * libc". Three properties follow from that and all three matter.
 *
 * - **The descriptor is the lock.** A `flock` belongs to the open file
 *   description, not to the process and not to the path. So the descriptor is
 *   retained for the life of the repository context and released only by
 *   closing it or by the process ending — never by an explicit unlock while
 *   another writer could still hold a duplicate (the spike proved a Git child
 *   keeps the lock across the parent's SIGKILL, which is the behaviour
 *   `01M21W84HX` will rely on).
 * - **The file is never unlinked.** Reopening a path and assuming it is the
 *   same lock is how two processes both come to believe they hold one; a
 *   stable inode is what makes the assumption true. Created once, opened for
 *   append so it is never truncated, and left alone forever after.
 * - **Acquisition is nonblocking.** A lock another home holds is a refusal
 *   (`ORK_REPO_OWNED_ELSEWHERE`) and never a wait: the specification's
 *   ownership contract has no takeover in it, and a daemon that blocked here
 *   would make one home's stuck service look like the other's hang.
 */

/** `sys/file.h`. Exclusive, and never wait for it. */
const LOCK_EX = 2;
const LOCK_NB = 4;

/**
 * The C library, by the name this platform gives it.
 *
 * macOS is the platform the desktop build ships on and `libSystem.dylib` is
 * where `flock` lives there; on Linux it is glibc's `libc.so.6`. Linux's
 * open-file-description semantics for `flock` — the property everything here
 * rests on — are proved by `packages/core/test/supervisedLinux.test.ts`, not
 * assumed.
 */
const LIBC_CANDIDATES = [`libSystem.${suffix}`, `libc.${suffix}.6`, `libc.${suffix}`];

type FlockFn = (fd: number, operation: number) => number;

let cached: FlockFn | null = null;

/**
 * `flock(2)`, bound once.
 *
 * Bound lazily rather than at module load so that importing this module on a
 * platform whose C library is somewhere else is not itself a failure — the
 * error belongs to the acquisition that needed it, where there is a caller to
 * report it to.
 */
export function flockSymbol(): FlockFn {
  if (cached !== null) return cached;
  const tried: string[] = [];
  for (const name of LIBC_CANDIDATES) {
    try {
      const lib = dlopen(name, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });
      cached = lib.symbols.flock as FlockFn;
      return cached;
    } catch (err) {
      tried.push(`${name}: ${(err as Error).message}`);
    }
  }
  throw new Error(`could not bind flock(2) through the platform C library — tried ${tried.join('; ')}`);
}

/** A held repository lock: the path it is on, and the descriptor holding it. */
export interface RepoLock {
  readonly path: string;
  readonly fd: number;
  /** The lock file's inode, so a caller can prove the file did not move. */
  readonly inode: string;
  release(): void;
}

/**
 * Take the repository lock at a common directory, or refuse.
 *
 * Throws `ORK_REPO_OWNED_ELSEWHERE` when another home's service holds it. Any
 * other failure — the directory is gone, the file cannot be created, the C
 * library cannot be bound — is raised as itself: "failed or uncertain
 * acquisition never admits the context", and inventing an owner for an error
 * we did not understand would be a lie the operator then has to disprove.
 */
export function acquireRepoLock(commonDir: string): RepoLock {
  const path = repoLockPath(commonDir);
  mkdirSync(dirname(path), { recursive: true });
  // Append, never truncate: the file's content is nothing and its inode is
  // everything.
  const fd = openSync(path, 'a', 0o600);
  let held = false;
  try {
    const rc = flockSymbol()(fd, LOCK_EX | LOCK_NB);
    if (rc !== 0) {
      throw new OrkError(
        `another ork service already holds the repository lock ${path} — one home at a time ` +
          'opens a repository, and this one is not it. stop the other home\'s service ' +
          '(ork daemon stop, from that home) and open again',
        ORK_REPO_OWNED_ELSEWHERE,
      );
    }
    held = true;
    const stats = fstatSync(fd, { bigint: true });
    return {
      path,
      fd,
      inode: String(stats.ino),
      release(): void {
        // Closing the descriptor is the release, and it is the only one:
        // there is no explicit unlock here on purpose (see the header).
        closeSync(fd);
      },
    };
  } finally {
    if (!held) closeSync(fd);
  }
}

/**
 * Is the repository lock at this common directory currently held by anyone?
 *
 * A probe, and honest about being one: it answers by trying to take the lock
 * and giving it straight back, which is safe only because the caller does not
 * then act as if it holds it. Used by tests and diagnostics; the acquisition
 * path above never asks, because asking and then taking is two races where
 * taking is none.
 */
export function repoLockHeld(commonDir: string): boolean {
  return lockHeld(repoLockPath(commonDir));
}

/**
 * Is the advisory lock on this file currently held by anyone?
 *
 * The same probe, on any lock file. The cutover uses it on the chassis's
 * `<home>/ui.lock` — the window's own single-instance proof, held for the life
 * of that window — because "a process whose quiescence cannot be established
 * blocks migration" and an open window is a process whose quiescence has not
 * been established (specification `01M21RJYQP`, decision 9).
 *
 * A lock is the right probe for that and a PID file is not: the kernel drops
 * it when its holder dies, so this never reports a crashed window as a live
 * one, and it sees a window this user cannot otherwise identify in a listing.
 */
export function lockHeld(path: string): boolean {
  try {
    statSync(path);
  } catch {
    return false;
  }
  const fd = openSync(path, 'a', 0o600);
  try {
    return flockSymbol()(fd, LOCK_EX | LOCK_NB) !== 0;
  } finally {
    closeSync(fd);
  }
}

/**
 * A permanent lock this process holds: the file, the descriptor that is the
 * lock, and the file's identity so a caller can prove the path still names it.
 */
export interface PermanentLock {
  readonly path: string;
  readonly fd: number;
  readonly dev: bigint;
  readonly ino: bigint;
  /** Close the descriptor — the only release there is. Idempotent. */
  release(): void;
}

/**
 * Lock files this process holds, by device and inode.
 *
 * `flock` belongs to the open file description, so a second open of the same
 * file *in this process* contends like any other process would — Linux and
 * macOS both refuse it. That is correct, and it is also indistinguishable, to
 * the refusal, from a foreign holder. This set is how the refusal can say
 * "this process already owns it" instead of scanning itself as a stranger.
 */
const heldHere = new Map<string, string>();

const fileKey = (dev: bigint, ino: bigint): string => `${dev}:${ino}`;

/** Which lock file, if any, this process already holds at this path. */
export function heldInThisProcess(path: string): string | null {
  try {
    const stats = statSync(path, { bigint: true });
    return heldHere.get(fileKey(stats.dev, stats.ino)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Take a permanent lock, or refuse through `refuse`.
 *
 * The file is created once (owner-only, opened for append so it is never
 * truncated), never unlinked and never written; its inode is the lock's
 * identity. The lock is `flock(LOCK_EX|LOCK_NB)` on a fresh open file
 * description: nonblocking, because a held lock is a refusal and never a
 * wait — no timeout ever turns into a takeover. A symlink, anything that is
 * not a regular file this user owns, or one wider than owner-only refuses,
 * and is left exactly as found: a lock file someone else can swap is a lock
 * two owners can both win.
 */
export function acquirePermanentLock(
  path: string,
  refuse: (path: string) => OrkError,
): PermanentLock {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  let held = false;
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile() || (typeof process.getuid === 'function' && stats.uid !== BigInt(process.getuid()))) {
      throw new OrkError(
        `${path} is not a regular lock file owned by this user — refusing to treat it as a lock`,
        'ORK_LOCK_FILE',
      );
    }
    // Owner-only, as created. A lock file found wider than that was not made
    // by this code; it is refused as found — never chmodded, never replaced.
    if ((Number(stats.mode) & 0o077) !== 0) {
      throw new OrkError(
        `${path} has mode ${(Number(stats.mode) & 0o777).toString(8)}, not owner-only — refusing it ` +
          'as a lock and leaving it as found',
        'ORK_LOCK_FILE',
      );
    }
    if (flockSymbol()(fd, LOCK_EX | LOCK_NB) !== 0) throw refuse(path);
    held = true;
    const key = fileKey(stats.dev, stats.ino);
    heldHere.set(key, path);
    let open = true;
    return {
      path,
      fd,
      dev: stats.dev,
      ino: stats.ino,
      release(): void {
        if (!open) return;
        open = false;
        heldHere.delete(key);
        // Closing the descriptor is the release; there is no unlock. Any
        // runner, Git child or survivor holding a duplicate keeps it held.
        closeSync(fd);
      },
    };
  } finally {
    if (!held) closeSync(fd);
  }
}
