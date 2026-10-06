import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { flockSymbol } from '../supervised/lock.js';
import { OrkError } from '../types.js';
import {
  ORK_DEVICE_STATE_LOCKED,
  ORK_DEVICE_STATE_UNSAFE,
  ORK_DEVICE_STATE_WRITE_FAILED,
} from './deviceState.js';

/**
 * The private durability primitives under ClientPersistence: an owner-only
 * directory, a document write that is either durable or reported failed, and
 * a short advisory lock that serializes read/modify/write across the CLI and
 * every desktop window.
 *
 * Deliberately its own small implementation rather than `service.ts`'s
 * `writeDurableDocument`: that helper treats the directory fsync as best
 * effort, and here a rename whose directory entry was never made durable must
 * be a failure the caller sees — "failure to persist means the UI must not say
 * 'saved on this device'" (`01M44SZ5ZZ`, §8).
 */

/** `sys/file.h`. */
const LOCK_EX = 2;
const LOCK_NB = 4;

/** How long a writer waits for another one before it reports, not hangs. */
export const DEVICE_LOCK_TIMEOUT_MS = 2_000;
const LOCK_POLL_MS = 5;

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;

function unsafe(message: string): OrkError {
  return new OrkError(message, ORK_DEVICE_STATE_UNSAFE);
}

function ownUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

/**
 * Make sure `dir` exists as an owner-only directory, or refuse.
 *
 * Creates it 0700 where it is missing. One that exists must be a real
 * directory — not a symlink — owned by this user with no group or other bits:
 * a wider one is refused, never repaired, because quietly tightening a
 * directory somebody else could already write into proves nothing about what
 * they put there.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw unsafe(`${dir} is not a plain directory, so device state will not be kept there`);
  }
  const uid = ownUid();
  if (uid !== null && stat.uid !== uid) {
    throw unsafe(`${dir} belongs to another user, so device state will not be kept there`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw unsafe(
      `${dir} is readable or writable beyond its owner (mode ${(stat.mode & 0o777).toString(8)}); ` +
        'device state is private, and ork will not loosen or repair that for you',
    );
  }
}

/** Push a directory's entries to the disk. Unlike the service helper, a failure throws. */
export function fsyncDir(dir: string, faults: DurableFaults = {}): void {
  faults.fsyncDir?.(dir);
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Hooks a test can use to stop at a deterministic persistence boundary. */
export interface DurableFaults {
  /** Called after the temp file is fsynced and before the rename. */
  beforeRename?: (path: string) => void;
  /**
   * Stands in for one `write(2)`: writes some prefix of `bytes` from
   * `offset` and answers how many bytes it wrote, as `writeSync` does.
   */
  write?: (fd: number, bytes: Uint8Array, offset: number) => number;
  /** Called before the temp file's `fsync`; throwing stands in for a failed fsync. */
  fsync?: (path: string) => void;
  /** Called before the containing directory's `fsync`; throwing stands in for a failed one. */
  fsyncDir?: (dir: string) => void;
}

/**
 * Write every byte, or throw. `write(2)` may write less than it was given — a
 * signal, a full disk, a network filesystem — and a short write followed by
 * fsync and rename would publish a truncated document as if it were whole.
 */
function writeAll(fd: number, bytes: Uint8Array, faults: DurableFaults): void {
  const write = faults.write ?? ((target, data, offset) => writeSync(target, data, offset));
  let offset = 0;
  while (offset < bytes.length) {
    const written = write(fd, bytes, offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`the write stopped after ${offset} of ${bytes.length} bytes`);
    }
    offset += written;
  }
}

/**
 * Write `text` to `path` so that it is either durably the new document or the
 * caller is told it is not.
 *
 * Temp file in the same directory, `fsync`, atomic `rename`, then `fsync` of
 * the containing directory. Any failure removes the temp file and throws
 * `ORK_DEVICE_STATE_WRITE_FAILED`; the previous document at `path` is then
 * still whatever it was, because only the rename replaces it.
 */
export function writePrivateDocument(path: string, text: string | Uint8Array, faults: DurableFaults = {}): void {
  const dir = dirname(path);
  const temp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const fd = openSync(temp, 'wx', PRIVATE_FILE);
    try {
      writeAll(fd, typeof text === 'string' ? Buffer.from(text, 'utf8') : text, faults);
      faults.fsync?.(path);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    faults.beforeRename?.(path);
    renameSync(temp, path);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      /* the temp file may never have existed */
    }
    throw new OrkError(
      `could not write ${path}: ${(err as Error).message} — nothing was saved`,
      ORK_DEVICE_STATE_WRITE_FAILED,
    );
  }
  try {
    fsyncDir(dir, faults);
  } catch (err) {
    // The rename happened, but its directory entry is not known to be on the
    // disk. That is not "saved": report it, and let the next read say what
    // actually survived.
    throw new OrkError(
      `wrote ${path} but could not make its directory durable: ${(err as Error).message}`,
      ORK_DEVICE_STATE_WRITE_FAILED,
    );
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` holding the exclusive advisory lock at `path`, for as short as `fn`
 * takes.
 *
 * Not a permanent lock and not ownership: it serializes one read/modify/write
 * against every other writer of the same device state — another window, the
 * CLI — and is released when `fn` returns. The lock file is created owner-only
 * and never unlinked (a stable inode is what makes two openers agree it is one
 * lock); an existing one wider than its owner is refused, never repaired.
 *
 * Acquisition polls with `LOCK_NB` up to `timeoutMs` rather than blocking in
 * `flock` itself, so a stuck peer becomes `ORK_DEVICE_STATE_LOCKED` the caller
 * can report instead of a hang.
 */
export function withDeviceLock<T>(path: string, fn: () => T, timeoutMs = DEVICE_LOCK_TIMEOUT_MS): T {
  // No symlink is followed to a lock somebody else chose.
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    PRIVATE_FILE,
  );
  try {
    const stat = fstatSync(fd);
    const uid = ownUid();
    if ((uid !== null && stat.uid !== uid) || (stat.mode & 0o077) !== 0 || !stat.isFile()) {
      throw unsafe(`the device-state lock ${path} is not an owner-only file; ork will not use or repair it`);
    }
    const flock = flockSymbol();
    const deadline = Date.now() + timeoutMs;
    while (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      if (Date.now() >= deadline) {
        throw new OrkError(
          `another ork process held the device-state lock ${path} for more than ${timeoutMs} ms — nothing was saved`,
          ORK_DEVICE_STATE_LOCKED,
        );
      }
      sleep(LOCK_POLL_MS);
    }
    return fn();
  } finally {
    // Closing the only descriptor on this open file description releases the
    // flock; nothing here forks, so no child can be holding a duplicate.
    closeSync(fd);
  }
}
