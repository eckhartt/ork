import type { Kysely } from 'kysely';
import type { MigrationPhase, MigrationScope, RepoIncarnation } from '@ork/core';

import type { LocalStateSchema } from './schema.js';

/**
 * The migration journal's queries: what one conversion did to one repository,
 * as local state records it.
 *
 * The table is decision 6's "Migration journal" entity and step
 * `0005_migration_journal` builds it. These are the only writes to it, and
 * they are deliberately few: a journal row is written once at publication and
 * updated once when the fence comes off, because those are the two moments
 * decision 9 says are durable ("commit staged SQLite registration/views/open
 * state and migration result heads atomically in SQLite", then "remove each
 * repository fence ... as the final per-repository admission step").
 *
 * A row here is never proof on its own. "A completed SQLite transaction alone
 * does not clear a fence": the fence is a file and only removing the file
 * admits the repository. What this row does is make the result heads readable
 * by an operator who has the database, next to the retained manifest for the
 * operator who does not.
 */

type Db = Kysely<LocalStateSchema>;

export type JournalRow = LocalStateSchema['migration_journal'];

/** The phase a journal row records: the fence's phases, plus `complete`. */
export type JournalCheckpoint = MigrationPhase | 'complete';

export interface JournalEntry {
  migration: string;
  registration: string;
  scope: MigrationScope;
  commonDir: string;
  /** The ladder step names this migration's build knew. */
  schemaTarget: readonly string[];
  formatTarget: number;
  sourceHead: string;
  resultHead: string | null;
  sourceIdentity: RepoIncarnation;
  backupDir: string;
  backupHash: string;
  checkpoint: JournalCheckpoint;
  error: string | null;
}

/** A row's key: one row per repository per migration. */
export function journalId(migration: string, registration: string): string {
  return `${migration}:${registration}`;
}

export function toJournalEntry(row: JournalRow): JournalEntry {
  let identity: RepoIncarnation = { device: '', inode: '', birth: '' };
  try {
    identity = JSON.parse(row.source_identity) as RepoIncarnation;
  } catch {
    /* a fingerprint that will not parse is reported as the empty one */
  }
  let schemaTarget: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.schema_target);
    if (Array.isArray(parsed)) schemaTarget = parsed.map(String);
  } catch {
    /* likewise */
  }
  return {
    migration: row.migration_id,
    registration: row.registration_id,
    scope: row.scope === 'initial' ? 'initial' : 'later',
    commonDir: row.common_dir,
    schemaTarget,
    formatTarget: row.format_target,
    sourceHead: row.source_head,
    resultHead: row.result_head,
    sourceIdentity: identity,
    backupDir: row.backup_dir,
    backupHash: row.backup_hash,
    checkpoint: row.checkpoint as JournalCheckpoint,
    error: row.error,
  };
}

/**
 * Write the journal row for one repository, replacing any earlier row for the
 * same migration and repository.
 *
 * Replacing rather than inserting, because a resume rewrites the row it left
 * behind: the conversion it is finishing is the same migration ID and the same
 * repository, and two rows for one conversion would be two accounts of it.
 */
export async function recordJournalEntry(db: Db, entry: JournalEntry): Promise<void> {
  const row: JournalRow = {
    id: journalId(entry.migration, entry.registration),
    migration_id: entry.migration,
    registration_id: entry.registration,
    scope: entry.scope,
    common_dir: entry.commonDir,
    schema_target: JSON.stringify(entry.schemaTarget),
    format_target: entry.formatTarget,
    source_head: entry.sourceHead,
    result_head: entry.resultHead,
    source_identity: JSON.stringify(entry.sourceIdentity),
    backup_dir: entry.backupDir,
    backup_hash: entry.backupHash,
    checkpoint: entry.checkpoint,
    error: entry.error,
    updated_at: new Date().toISOString(),
  };
  await db
    .insertInto('migration_journal')
    .values(row)
    .onConflict((conflict) => conflict.column('id').doUpdateSet(row))
    .execute();
}

/** Move one row's checkpoint on, once the step it names is durable elsewhere. */
export async function markJournalCheckpoint(
  db: Db,
  migration: string,
  registration: string,
  checkpoint: JournalCheckpoint,
  error: string | null = null,
): Promise<void> {
  await db
    .updateTable('migration_journal')
    .set({ checkpoint, error, updated_at: new Date().toISOString() })
    .where('id', '=', journalId(migration, registration))
    .execute();
}

/** Every journal row for one repository, newest first. */
export async function journalFor(db: Db, registration: string): Promise<JournalEntry[]> {
  const rows = await db
    .selectFrom('migration_journal')
    .selectAll()
    .where('registration_id', '=', registration)
    .orderBy('updated_at', 'desc')
    .execute();
  return rows.map(toJournalEntry);
}

/** One journal row by migration and repository, or null. */
export async function journalEntry(
  db: Db,
  migration: string,
  registration: string,
): Promise<JournalEntry | null> {
  const row = await db
    .selectFrom('migration_journal')
    .selectAll()
    .where('id', '=', journalId(migration, registration))
    .executeTakeFirst();
  return row === undefined ? null : toJournalEntry(row);
}
