import { closeSync, openSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import {
  ORK_REPO_IDENTITY_UNSUPPORTED,
  OrkError,
  directGit,
  type GitSeam,
  type RepoIncarnation,
} from '@ork/core';

/**
 * What a repository *is*, and how a daemon tells one incarnation of it from
 * another.
 *
 * "A repository is the canonical, absolute, symlink-resolved Git common
 * directory, shared by its linked worktrees" (specification `01M21RJYQP`,
 * decision 1). Everything here serves that one sentence: Git resolves the
 * checkout, the common directory is made absolute and realpathed, and the
 * filesystem's own continuity fields are read off it.
 */

/** A checkout resolved by Git: where the work happens, and what it belongs to. */
export interface ResolvedCheckout {
  /** The checkout as the caller named it, absolute. */
  checkout: string;
  /** `git rev-parse --show-toplevel`, realpathed. */
  repoRoot: string;
  /** `git rev-parse --git-common-dir`, absolute and realpathed. The repository. */
  commonDir: string;
}

/**
 * The checkout an invocation means: explicit `--repo`, otherwise `ORK_REPO`,
 * otherwise the working directory.
 *
 * That order is the specification's (decision 3) and it is also the order the
 * daemon and chassis launch path already used, which is why the CLI adopts it
 * with the same meaning rather than inventing a second convention.
 */
export function checkoutFrom(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const chosen = explicit ?? env.ORK_REPO ?? cwd;
  return isAbsolute(chosen) ? chosen : resolve(cwd, chosen);
}

/**
 * Ask Git what this checkout belongs to.
 *
 * The common directory is what linked worktrees share and what a symlink alias
 * resolves to, so realpathing it is what makes "one repository, one
 * registration" true for both of those without either being a special case.
 */
export async function resolveCheckout(
  checkout: string,
  /**
   * The Git seam these two `rev-parse`s run through.
   *
   * The elected daemon hands in its home-lock runner, so that even the
   * question "which repository does this caller mean" is asked by a child that
   * holds the home lock — every daemon-owned Git invocation goes through
   * run-git, with no exception carved out for the cheap read-only ones. There
   * is no repository lock to pass yet: this call is what finds the repository
   * whose lock is taken next.
   *
   * The default is the direct seam, for the per-repository daemon the chassis
   * still spawns (which holds no home lock at all and retires with
   * `01M21W8639`) and for tests.
   */
  seam: GitSeam = directGit,
): Promise<ResolvedCheckout> {
  const top = await seam.git(checkout, 'rev-parse', '--show-toplevel');
  const common = await seam.git(checkout, 'rev-parse', '--git-common-dir');
  const absolute = isAbsolute(common) ? common : resolve(top, common);
  return {
    checkout: realpathSafe(checkout),
    repoRoot: realpathSafe(top),
    commonDir: realpathSafe(absolute),
  };
}

/** realpath where the path exists; the absolute path where it does not. */
function realpathSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The declared test seam for a platform that cannot fingerprint a directory.
 *
 * No platform this build ships on is one — macOS supplies all three
 * fields — and "an unsupported-identity platform is refused rather than
 * downgraded to path equality" is a contract-and-hygiene gate that has to be
 * asserted directly (specification `01M21RJYQP`, testing gate 13). So the
 * refusal is reachable on purpose, by an environment variable the daemon obeys
 * against itself, in the same family as `ORK_LOCAL_STATE_KILL_AT`. Never set
 * in production.
 */
export const IDENTITY_UNSUPPORTED_SEAM = 'ORK_REPO_IDENTITY_UNSUPPORTED';

/**
 * The incarnation fingerprint of a directory, from its stats.
 *
 * Pure, and separate from the `stat` call, so the refusal can be proven
 * against a platform that answers without birth time without needing such a
 * platform to hand. Device and inode identify the object; the high-resolution
 * birth time is what stops an inode the filesystem has recycled from reading
 * as continuity.
 */
export function fingerprintFromStats(stats: {
  dev: bigint | number;
  ino: bigint | number;
  birthtimeNs?: bigint;
}): RepoIncarnation {
  const birth = stats.birthtimeNs;
  if (birth === undefined || birth <= 0n) {
    throw new OrkError(
      'this platform does not report a high-resolution birth time for a directory, so a ' +
        'repository incarnation cannot be fingerprinted here. ork refuses to register a ' +
        'repository it could only identify by path: a path cannot tell a replaced directory ' +
        'from the original one',
      ORK_REPO_IDENTITY_UNSUPPORTED,
    );
  }
  if (stats.dev === undefined || stats.ino === undefined) {
    throw new OrkError(
      'this platform does not report a device and inode for a directory, so a repository ' +
        'incarnation cannot be fingerprinted here',
      ORK_REPO_IDENTITY_UNSUPPORTED,
    );
  }
  return { device: String(stats.dev), inode: String(stats.ino), birth: String(birth) };
}

/**
 * Read a directory's incarnation fingerprint now.
 *
 * A directory that is gone is `null` rather than a throw: "missing or
 * mismatching identity" is one outcome with one code, and the caller decides
 * which of the two it saw.
 */
export function fingerprintOf(dir: string, env: NodeJS.ProcessEnv = process.env): RepoIncarnation | null {
  let stats: BigIntStats;
  try {
    stats = statSync(dir, { bigint: true });
  } catch {
    return null;
  }
  if (env[IDENTITY_UNSUPPORTED_SEAM] === '1') {
    return fingerprintFromStats({ dev: stats.dev, ino: stats.ino });
  }
  return fingerprintFromStats(stats);
}

/** Two fingerprints name the same incarnation. */
export function sameIncarnation(a: RepoIncarnation, b: RepoIncarnation): boolean {
  return a.device === b.device && a.inode === b.inode && a.birth === b.birth;
}

/**
 * An open descriptor on the directory we validated, held for the life of the
 * context.
 *
 * "Keep an open descriptor to the validated directory during operations and
 * abort on a changed identity" (specification `01M21RJYQP`, decision 3). The
 * descriptor does not detect the replacement by itself — it goes on naming the
 * object it was opened on, which is precisely why it is worth holding: it is
 * what guarantees the directory an operation ran against is the one whose
 * fingerprint was checked, even if the path was rebound in between.
 */
export function openDirectory(dir: string): number {
  return openSync(dir, 'r');
}

export function closeDirectory(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    /* already gone; the descriptor is what mattered and it is released */
  }
}

/** A readable name for a repository: its checkout's last path segment. */
export function displayNameFor(repoRoot: string): string {
  return basename(repoRoot) || repoRoot;
}
