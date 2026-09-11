import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ORK_MIGRATION_INCOMPLETE } from './protocol.js';
import { fsyncDirectory, writeDurableDocument } from './service.js';

/**
 * The maintenance fence: `migration.json` in a repository's Git common
 * directory, outside the data branch.
 *
 * "Every target common directory also contains a durable maintenance fence
 * named migration.json outside the Git data branch. All new homes must check
 * it under the repository lock before ordinary open, **regardless of graph
 * format**" (specification `01M21RJYQP`, decision 9).
 *
 * Three properties, and each of them is why it is a file rather than a row:
 *
 * - **It outlives the process that wrote it.** A conversion that dies between
 *   the Git commit and the SQLite publication must leave the repository shut,
 *   and a lock released by a dead process is not a shut repository.
 * - **It outlives the home that wrote it.** Another machine-local home
 *   acquiring the same repository reads the same file and refuses; a row in
 *   one home's database would be invisible to the other.
 * - **A completed transaction never clears it.** Removal is its own durable
 *   step after publication is verified, which is what makes "a completed
 *   SQLite transaction alone does not clear a fence" a mechanism rather than
 *   an intention.
 *
 * It lives beside `repo.lock` under `<common>/ork/`, which is where this
 * repository's machine-local Git furniture already is, and it is *not* in the
 * data branch: a fence committed to the branch being converted would be
 * rewritten by the conversion it exists to fence.
 */
export const MAINTENANCE_FENCE_FILE = 'migration.json';

/** The fence file for one repository, given its canonical common directory. */
export function repoFencePath(gitCommonDir: string): string {
  return join(gitCommonDir, 'ork', MAINTENANCE_FENCE_FILE);
}

/**
 * The ordered checkpoints of decision 9, as the fence records them.
 *
 * The fence carries a phase so that a resume knows where it stopped, but note
 * what the phase does *not* do: it never softens the refusal. `published` is
 * as closed as `prepared` — "its existence always denies ordinary repository
 * admission, including when the phase says publication complete".
 */
export type MigrationPhase = 'prepared' | 'backed-up' | 'graph-converted' | 'published';

export const MIGRATION_PHASES: readonly MigrationPhase[] = [
  'prepared',
  'backed-up',
  'graph-converted',
  'published',
];

/** Whether this conversion is the whole-home cutover or a later import. */
export type MigrationScope = 'initial' | 'later';

/** The identity of the immutable backup inventory the fence points at. */
export interface BackupIdentity {
  /** The migration-ID directory the inventory lives under. */
  id: string;
  /** SHA-256 over the inventory document. Identifies it; never a checkpoint. */
  hash: string;
}

/**
 * What the fence document holds — every field decision 9 names, and nothing
 * that changes as the conversion runs except the phase.
 *
 * "Fence hashes identify the immutable inventory, not a changing checkpoint
 * document": `inventory.hash` is over the inventory, which is written once and
 * never rewritten. The journal that *does* change is a separate document, and
 * the fence deliberately does not hash it.
 */
export interface MaintenanceFence {
  ork: 'migration';
  version: 1;
  /** The migration ID: names the directory under `<home>/migrations/`. */
  migration: string;
  /** The canonical Ork home that owns this maintenance. */
  home: string;
  scope: MigrationScope;
  /** The repository's incarnation fingerprint as preparation recorded it. */
  fingerprint: { device: string; inode: string; birth: string } | null;
  /** The data branch and the head preparation captured. */
  branch: string;
  head: string | null;
  inventory: BackupIdentity | null;
  targetFormat: number;
  phase: MigrationPhase;
  /** When this document was last written. Diagnostics only. */
  at: string;
}

export function hashDocument(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The fence, serialized the one way it is ever serialized. */
export function serializeFence(fence: MaintenanceFence): string {
  return JSON.stringify(fence, null, 2) + '\n';
}

/**
 * Write the fence where a crash leaves the old document or the new one, never
 * half of either, and where the rename is on the disk before this returns.
 *
 * "Create it atomically and fsync it and its parent before any conversion
 * mutation." `writeDurableDocument` is that sequence — temp, fsync, rename,
 * fsync the parent — and it is the same one the service diagnostics and the
 * local-state record use.
 */
export function writeFence(gitCommonDir: string, fence: MaintenanceFence): void {
  writeDurableDocument(repoFencePath(gitCommonDir), serializeFence(fence));
}

/**
 * What is at the fence path: a fence, nothing, or something unreadable.
 *
 * The third answer is its own answer rather than an exception, because it is a
 * *refusal* and not a crash: a file at this path that does not parse is still
 * a repository somebody fenced, and the one thing that must not happen is
 * treating an unreadable fence as an absent one.
 */
export type FenceReading =
  | { kind: 'none' }
  | { kind: 'fence'; fence: MaintenanceFence }
  | { kind: 'unreadable'; reason: string };

export function parseFence(text: string): MaintenanceFence | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const doc = value as Record<string, unknown>;
  if (doc.ork !== 'migration' || doc.version !== 1) return null;
  if (typeof doc.migration !== 'string' || doc.migration === '') return null;
  if (typeof doc.home !== 'string' || doc.home === '') return null;
  const phase = doc.phase;
  if (typeof phase !== 'string' || !MIGRATION_PHASES.includes(phase as MigrationPhase)) return null;
  const inventory = doc.inventory;
  return {
    ork: 'migration',
    version: 1,
    migration: doc.migration,
    home: doc.home,
    scope: doc.scope === 'initial' ? 'initial' : 'later',
    fingerprint:
      typeof doc.fingerprint === 'object' && doc.fingerprint !== null
        ? (doc.fingerprint as MaintenanceFence['fingerprint'])
        : null,
    branch: typeof doc.branch === 'string' ? doc.branch : '',
    head: typeof doc.head === 'string' ? doc.head : null,
    inventory:
      typeof inventory === 'object' && inventory !== null
        ? {
            id: String((inventory as Record<string, unknown>).id ?? ''),
            hash: String((inventory as Record<string, unknown>).hash ?? ''),
          }
        : null,
    targetFormat: typeof doc.targetFormat === 'number' ? doc.targetFormat : 0,
    phase: phase as MigrationPhase,
    at: typeof doc.at === 'string' ? doc.at : '',
  };
}

export function readFence(gitCommonDir: string): FenceReading {
  const path = repoFencePath(gitCommonDir);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
    return { kind: 'unreadable', reason: (err as Error).message };
  }
  const fence = parseFence(text);
  if (fence === null) {
    return { kind: 'unreadable', reason: `${path} is not a fence document this build can read` };
  }
  return { kind: 'fence', fence };
}

/**
 * Take the fence away, and make the removal durable.
 *
 * "Remove each repository fence and fsync its parent as the final
 * per-repository admission step", and "if removal is interrupted, remaining
 * fences deny access until resume verifies publication and removes them". Both
 * halves are here: the unlink of a fence that is already gone is a success, so
 * a resume that reaches this step after an interrupted removal finishes it
 * rather than failing on it.
 */
export function removeFence(gitCommonDir: string): void {
  const path = repoFencePath(gitCommonDir);
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fsyncDirectory(dirname(path));
}

/** Is there anything at all at the fence path? The cheapest form of the check. */
export function fenceExists(gitCommonDir: string): boolean {
  return existsSync(repoFencePath(gitCommonDir));
}

/**
 * The refusal an ordinary acquisition gets, or null when there is no fence.
 *
 * This is the whole admission rule, in one function, so that the registry's
 * hook and any other caller cannot come to differ about it:
 *
 * - **A fence always refuses.** Whatever its phase, and whoever owns it.
 * - **Another home's fence names that home.** "A different home reports
 *   migration-incomplete and directs recovery through that home" — an
 *   unavailable owner is an explicit recovery inspection, never a deletion, so
 *   the message says so rather than suggesting the file be removed.
 * - **This home's fence says it may resume.** Still refused: only the
 *   migration operations get past it, and they do so by not going through
 *   here at all.
 */
export interface FenceRefusal {
  code: string;
  message: string;
  /**
   * True where this home is the fence's owner.
   *
   * The refusal is the same either way — a fence always denies ordinary
   * admission — but the *resume* is not: "only the maintenance owner named in
   * the fence may resume automatically". So a caller opening a repository
   * deliberately for maintenance reads this to know whether it is entitled to,
   * and an ordinary acquisition ignores it.
   */
  owned: boolean;
}

export function fenceRefusal(reading: FenceReading, home: string): FenceRefusal | null {
  if (reading.kind === 'none') return null;
  if (reading.kind === 'unreadable') {
    return {
      code: ORK_MIGRATION_INCOMPLETE,
      // A fence nobody can read names no owner, so nobody may resume on it.
      owned: false,
      message:
        `this repository carries a maintenance fence that cannot be read (${reading.reason}). ` +
        'a fence nobody can read is not an absent one: the repository stays closed until an ' +
        'operator inspects it. do not delete it',
    };
  }
  const fence = reading.fence;
  const owned = fence.home === home;
  return {
    code: ORK_MIGRATION_INCOMPLETE,
    owned,
    message: owned
      ? `a migration of this repository (${fence.migration}) stopped at '${fence.phase}' and its ` +
        `maintenance fence is still in place. this home (${home}) owns it and can resume it: run ` +
        '`ork migrate --shared-daemon`. ordinary operations stay closed until the fence is removed'
      : `this repository is fenced for migration ${fence.migration}, owned by the ork home ` +
        `${fence.home}, and stopped at '${fence.phase}'. only that home may resume it. if it is ` +
        'gone, recover through it explicitly — do not remove the fence and do not register the ' +
        'repository afresh',
  };
}
