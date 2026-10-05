import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { ORK_MANAGED_ROOT } from '../supervised/managed.js';
import { OrkError } from '../types.js';

/**
 * The controlled-store boundary's filesystem primitives (specification
 * `01M44SZ5ZZ` §9): private roots, retained descriptors, observations, and the
 * one durable write the witness needs.
 *
 * What these establish is a *controlled-store contract*, not physical
 * continuity. A retained descriptor proves that the path still names the
 * directory or file this process opened — for exactly as long as the
 * descriptor is held. Observations (device, inode, birth time, mount) are
 * recorded for diagnostics and obvious-mismatch detection after a restart,
 * and are never proof that a store is the one enrolled: a same-stat copy with
 * the same complete expected state cannot be told apart by them, and nothing
 * here claims to.
 */

/** Refuse a path that is not an owner-only directory of this user's, reached without a symlink. */
export function checkPrivateDir(path: string, what: string): void {
  const fail = (why: string): never => {
    throw new OrkError(`${what} ${path} ${why} — refusing it as a managed root`, ORK_MANAGED_ROOT);
  };
  if (!isAbsolute(path)) fail('is not absolute');
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return fail('does not exist');
  }
  if (stats.isSymbolicLink()) fail('is a symlink');
  if (!stats.isDirectory()) fail('is not a directory');
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) fail('belongs to another user');
  if ((stats.mode & 0o077) !== 0) fail(`has mode ${(stats.mode & 0o777).toString(8)}, not owner-only`);
  if (realpathSync(path) !== resolve(path)) fail('is reached through a symlink');
}

/** Refuse a path that is not an owner-only regular file of this user's. */
export function checkPrivateFile(path: string, what: string): void {
  const fail = (why: string): never => {
    throw new OrkError(`${what} ${path} ${why} — refusing it`, ORK_MANAGED_ROOT);
  };
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return fail('does not exist');
  }
  if (stats.isSymbolicLink()) fail('is a symlink');
  if (!stats.isFile()) fail('is not a regular file');
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) fail('belongs to another user');
  if ((stats.mode & 0o077) !== 0) fail(`has mode ${(stats.mode & 0o777).toString(8)}, not owner-only`);
}

/** Whether anything at all — file, directory, dangling symlink — is at `path`. */
export function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The mount a path lives on, from `/proc/self/mountinfo`. */
export interface MountObservation {
  mountId: number;
  /** `major:minor` of the mounted filesystem. */
  device: string;
  mountPoint: string;
  fsType: string;
}

/** What was seen of a path when it was enrolled or opened. Diagnostic, never proof. */
export interface Observation {
  dev: string;
  ino: string;
  /** Birth time in nanoseconds where the filesystem reports one, else null. */
  birthtimeNs: string | null;
  mount: MountObservation | null;
}

const unescapeMount = (field: string): string =>
  field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/** The longest mount point containing `path`, or null off Linux or when `/proc` is unreadable. */
export function mountOf(path: string, mountinfo?: string): MountObservation | null {
  let text = mountinfo;
  if (text === undefined) {
    try {
      text = readFileSync('/proc/self/mountinfo', 'utf8');
    } catch {
      return null;
    }
  }
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    real = resolve(path);
  }
  let best: MountObservation | null = null;
  for (const line of text.split('\n')) {
    const fields = line.split(' ');
    const dash = fields.indexOf('-');
    if (fields.length < 7 || dash < 0) continue;
    const mountPoint = unescapeMount(fields[4]!);
    const inside = mountPoint === '/' || real === mountPoint || real.startsWith(`${mountPoint}/`);
    if (!inside) continue;
    if (best !== null && best.mountPoint.length > mountPoint.length) continue;
    // A later line for the same mount point is mounted over an earlier one.
    best = { mountId: Number(fields[0]), device: fields[2]!, mountPoint, fsType: fields[dash + 1] ?? '' };
  }
  return best;
}

/** Observe a path as it is now. Throws if it is absent. */
export function observe(path: string): Observation {
  const stats = lstatSync(path, { bigint: true });
  const birth = stats.birthtimeNs;
  return {
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    birthtimeNs: birth > 0n ? birth.toString() : null,
    mount: mountOf(path),
  };
}

/** The differences between an enrolled observation and a current one, by field; empty if none. */
export function observationDrift(enrolled: Observation, current: Observation): string[] {
  const drift: string[] = [];
  if (enrolled.dev !== current.dev) drift.push(`device ${enrolled.dev} → ${current.dev}`);
  if (enrolled.ino !== current.ino) drift.push(`inode ${enrolled.ino} → ${current.ino}`);
  if (enrolled.birthtimeNs !== null && current.birthtimeNs !== null && enrolled.birthtimeNs !== current.birthtimeNs) {
    drift.push(`birth time ${enrolled.birthtimeNs} → ${current.birthtimeNs}`);
  }
  if (enrolled.mount !== null && current.mount !== null) {
    if (enrolled.mount.mountPoint !== current.mount.mountPoint || enrolled.mount.device !== current.mount.device) {
      drift.push(
        `mount ${enrolled.mount.mountPoint} (${enrolled.mount.device}) → ${current.mount.mountPoint} (${current.mount.device})`,
      );
    }
  }
  return drift;
}

/**
 * A directory or file this process holds open for as long as it runs.
 *
 * `verify()` is the held-lifetime check: the path, looked up again without
 * following a symlink, must still name the very inode the descriptor holds,
 * and that inode must still be linked. Any replacement, rename-over, unlink
 * or symlink swap while the descriptor is held refuses.
 */
export interface Retained {
  readonly path: string;
  readonly fd: number;
  readonly dev: bigint;
  readonly ino: bigint;
  /** Throws `ORK_MANAGED_ROOT` unless `path` still names the held inode. */
  verify(): void;
  /** fsync the held directory or file. */
  sync(): void;
  /** Close the descriptor. Idempotent. */
  close(): void;
}

/** Open and hold `path` — a directory or a regular file — refusing a symlink at the last component. */
export function retain(path: string, kind: 'dir' | 'file', what: string): Retained {
  const flags =
    constants.O_RDONLY | constants.O_NOFOLLOW | (kind === 'dir' ? constants.O_DIRECTORY : 0);
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (err) {
    throw new OrkError(`${what} ${path} cannot be held open: ${(err as Error).message}`, ORK_MANAGED_ROOT);
  }
  try {
    const held = fstatSync(fd, { bigint: true });
    if (kind === 'file' && !held.isFile()) {
      throw new OrkError(`${what} ${path} is not a regular file`, ORK_MANAGED_ROOT);
    }
    let open = true;
    const retained: Retained = {
      path,
      fd,
      dev: held.dev,
      ino: held.ino,
      verify(): void {
        if (!open) throw new OrkError(`${what} ${path} is no longer held`, ORK_MANAGED_ROOT);
        let now;
        try {
          now = lstatSync(path, { bigint: true });
        } catch {
          throw new OrkError(`${what} ${path} was removed while this service held it`, ORK_MANAGED_ROOT);
        }
        if (now.isSymbolicLink() || now.dev !== held.dev || now.ino !== held.ino) {
          throw new OrkError(`${what} ${path} was replaced while this service held it`, ORK_MANAGED_ROOT);
        }
        if (fstatSync(fd, { bigint: true }).nlink === 0n) {
          throw new OrkError(`${what} ${path} was unlinked while this service held it`, ORK_MANAGED_ROOT);
        }
      },
      sync(): void {
        fsyncSync(fd);
      },
      close(): void {
        if (!open) return;
        open = false;
        closeSync(fd);
      },
    };
    retained.verify();
    return retained;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** Where an atomic replacement stopped, when it failed. */
export type ReplaceStage = 'before-rename' | 'after-rename';

/** A durable replacement that failed, and whether the new content may already be visible. */
export class DurableWriteError extends Error {
  constructor(
    message: string,
    readonly stage: ReplaceStage,
  ) {
    super(message);
    this.name = 'DurableWriteError';
  }
}

/** Test-only interruption points inside `replaceDurably`. */
export interface ReplaceFaults {
  /** After the temporary file is written and synced, before the rename. */
  beforeRename?: () => void;
  /** After the rename, before the directory is synced. */
  afterRename?: () => void;
}

/**
 * Replace `dir/name` with `contents`: write a fresh owner-only temporary file
 * beside it, fsync it, rename it over the target, fsync the directory.
 *
 * A failure before the rename leaves the old file exactly as it was (the
 * temporary file is removed). A failure at or after the rename may leave the
 * new content visible — possibly not yet durable — and is reported with
 * `stage: 'after-rename'` so the caller can treat it as advanced.
 */
export function replaceDurably(dir: Retained, name: string, contents: string, faults: ReplaceFaults = {}): void {
  dir.verify();
  const target = join(dir.path, name);
  const temp = join(dir.path, `.${name}.${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    const bytes = Buffer.from(contents, 'utf8');
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    faults.beforeRename?.();
  } catch (err) {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // Never created, or already gone.
    }
    throw new DurableWriteError(`could not write ${target}: ${(err as Error).message}`, 'before-rename');
  }
  try {
    renameSync(temp, target);
    faults.afterRename?.();
    dir.sync();
  } catch (err) {
    throw new DurableWriteError(`could not durably replace ${target}: ${(err as Error).message}`, 'after-rename');
  }
}

/** Read a private regular file as UTF-8, refusing a symlink or a foreign/wide file. */
export function readPrivate(path: string, what: string): string {
  checkPrivateFile(path, what);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}
