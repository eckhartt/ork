import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationPhase, MigrationScope } from './fence.js';
import { writeDurableDocument } from './service.js';

/**
 * The checkpoint journal: the changing half of the external migration
 * manifest.
 *
 * "The external migration manifest has an immutable hashed backup inventory
 * and a **separate durably updated checkpoint journal**. Fence hashes identify
 * the immutable inventory, not a changing checkpoint document" (specification
 * `01M21RJYQP`, decision 9). Two documents, because one of them is hashed and
 * pointed at and the other is rewritten at every phase; a single file could
 * not be both.
 *
 * It is also the recovery path when the database cannot open. Decision 6's
 * schema table says the migration journal keeps a "separate retained manifest
 * [that] permits recovery when the database cannot open", and this is that
 * manifest: everything the SQLite journal row holds, in a file an operator can
 * read with `cat`.
 */

/** A repository's own checkpoint, one entry per target of the migration. */
export interface RepositoryCheckpoint {
  /** The registration this conversion is for. */
  registration: string;
  commonDir: string;
  /**
   * The checkout the conversion ran against.
   *
   * The common directory is the repository's identity, and it is not a
   * directory anybody opens: a recovery command that has only the manifest to
   * read needs the working checkout to point a client at, and deriving one
   * from `<checkout>/.git` is a guess that is wrong for every bare repository
   * and every linked worktree. Optional because journals written before this
   * field existed are still journals.
   */
  checkout?: string;
  branch: string;
  /**
   * How far this repository got. `complete` is past the last fence phase: the
   * fence is removed and the repository is admitted again.
   */
  phase: MigrationPhase | 'complete';
  sourceHead: string;
  resultHead: string | null;
  /** The hash of the immutable inventory this conversion was recorded in. */
  inventoryHash: string | null;
  /** Set once the local-state publication transaction has committed. */
  publishedAt: string | null;
  /** Set once the fence is gone and its parent directory is fsynced. */
  fenceRemovedAt: string | null;
  /** Why it stopped, where it stopped. */
  error: string | null;
}

export interface MigrationJournal {
  ork: 'migration-journal';
  version: 1;
  migration: string;
  scope: MigrationScope;
  /** The canonical Ork home running this maintenance. */
  home: string;
  startedAt: string;
  updatedAt: string;
  /** The graph format this migration converts to. */
  targetFormat: number;
  repositories: RepositoryCheckpoint[];
}

export const JOURNAL_FILE = 'journal.json';

export function journalPath(migrationDir: string): string {
  return join(migrationDir, JOURNAL_FILE);
}

export function readJournal(migrationDir: string): MigrationJournal | null {
  let text: string;
  try {
    text = readFileSync(journalPath(migrationDir), 'utf8');
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const doc = value as Record<string, unknown> | null;
  if (doc === null || doc.ork !== 'migration-journal' || doc.version !== 1) return null;
  return doc as unknown as MigrationJournal;
}

/**
 * Write the journal so that a crash leaves the previous checkpoint or the new
 * one, and so that the new one is on the disk before the phase it records is
 * begun.
 *
 * "Ordered checkpoints are recorded before the next phase" — the durability is
 * the whole content of that sentence, and `writeDurableDocument` is the
 * temp/fsync/rename/fsync-parent sequence that provides it.
 */
export function writeJournal(migrationDir: string, journal: MigrationJournal): void {
  writeDurableDocument(journalPath(migrationDir), JSON.stringify(journal, null, 2) + '\n');
}

/**
 * Record one repository's checkpoint, durably, and answer with the journal as
 * it now stands.
 *
 * Merging rather than replacing, because a later batch's journal holds every
 * repository of that batch: a checkpoint write for one target must not be the
 * thing that forgets another's result head.
 */
export function checkpoint(
  migrationDir: string,
  journal: MigrationJournal,
  registration: string,
  patch: Partial<RepositoryCheckpoint>,
): MigrationJournal {
  const repositories = journal.repositories.map((entry) =>
    entry.registration === registration ? { ...entry, ...patch } : entry,
  );
  const next: MigrationJournal = {
    ...journal,
    repositories,
    updatedAt: new Date().toISOString(),
  };
  writeJournal(migrationDir, next);
  return next;
}
