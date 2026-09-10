import { dlopen, FFIType, suffix } from 'bun:ffi';
import { closeSync, fstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { ORK_REPO_OWNED_ELSEWHERE, OrkError, repoLockPath } from '@ork/core';

/**
 * The repository lock: one `flock` per Git common directory, taken by the
 * daemon itself on a descriptor it keeps.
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
 * macOS is the platform this build ships on and `libSystem.dylib` is where
 * `flock` lives there. The Linux name is listed beside it because the ruling
 * expects Linux to behave identically by the same call and this is the one
 * line that would otherwise need finding; nothing here is verified on Linux.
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
