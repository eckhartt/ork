import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import type { Migration, MigrationProvider, MigrationResultSet } from 'kysely/migration';
import { yieldToTimerPhase } from './driver.js';
import { AVAILABLE, type LocalStateSchema } from './schema.js';

/**
 * The migration ladder: the forward-only record of schema steps this build
 * knows, and the ledger table that records which of them a database has had.
 *
 * "The migrator's ledger table is the schema version" (specification
 * `01M21RJYQP`, decision 6). There is no integer version anywhere: the set of
 * step names in the ledger *is* what a database's schema is, which is why a
 * name this build does not know means a newer schema and is refused rather
 * than guessed at.
 *
 * Three rules hold for every step ever added here:
 *
 * - **Append-only, zero-padded.** A step's name is fixed the day it ships. The
 *   numeric prefix is what orders them, and the padding is what keeps that
 *   ordering the same whether a reader sorts by string or by number.
 * - **No `down`.** Forward-only is the ruling (`01M21P31YA`); a downgrade is
 *   an operator restoring a backup, not a step running backwards.
 * - **One step, one transaction.** Steps are applied one at a time through
 *   single-step migrator calls, each inside its own transaction, and each
 *   call's returned error is checked before the next runs. Kysely's migrator
 *   never throws — it returns the error — so an unchecked result set is a
 *   half-applied ladder nobody noticed.
 */

/** The ledger table: one row per applied step, by name. */
export const LEDGER_TABLE = 'ork_schema_ledger';

/** The migrator's lock table, created beside the ledger and never read by us. */
export const LEDGER_LOCK_TABLE = 'ork_schema_ledger_lock';

/** Tables the migrator owns. Never application tables, never written by us. */
export const LEDGER_TABLES: readonly string[] = [LEDGER_TABLE, LEDGER_LOCK_TABLE];

const STEPS: Record<string, Migration> = {
  /**
   * Repository registrations: the machine-local record of a repository at a
   * verified filesystem incarnation (specification decision 3), and the
   * recents list, which is these rows ordered by last-opened time rather than
   * a table of its own.
   */
  '0001_repository_registrations': {
    async up(db: Kysely<LocalStateSchema>): Promise<void> {
      await db.schema
        .createTable('registrations')
        .addColumn('id', 'text', (c) => c.primaryKey().notNull())
        .addColumn('common_dir', 'text', (c) => c.notNull())
        .addColumn('fingerprint_device', 'text', (c) => c.notNull())
        .addColumn('fingerprint_inode', 'text', (c) => c.notNull())
        .addColumn('fingerprint_birth', 'text', (c) => c.notNull())
        .addColumn('last_checkout', 'text', (c) => c.notNull())
        .addColumn('display_name', 'text', (c) => c.notNull())
        .addColumn('last_opened_at', 'text', (c) => c.notNull())
        .addColumn('availability', 'text', (c) => c.notNull())
        .addColumn('import_phase', 'text')
        .execute();

      // "Unique live canonical-directory/incarnation pair. Historical
      // unavailable registrations remain distinct" — a partial index, so a
      // replaced directory can be registered again while the registration it
      // replaced stays on the books, unavailable.
      await db.schema
        .createIndex('registrations_live_incarnation')
        .on('registrations')
        .columns([
          'common_dir',
          'fingerprint_device',
          'fingerprint_inode',
          'fingerprint_birth',
        ])
        .unique()
        // `sql.ref` because the builder types a partial index's predicate to
        // the indexed columns, and the predicate here is over a column the
        // index deliberately does not carry. It is a builder-made identifier
        // reference, not raw SQL.
        .where(sql.ref('availability'), '=', AVAILABLE)
        .execute();

      await db.schema
        .createIndex('registrations_last_opened')
        .on('registrations')
        .column('last_opened_at')
        .execute();
    },
  },
};

/** The step names this build knows, in ladder order. */
export const LADDER: readonly string[] = Object.keys(STEPS).sort();

/** The in-memory provider. There are no migration files and no directory. */
const PROVIDER: MigrationProvider = {
  getMigrations(): Promise<Record<string, Migration>> {
    return Promise.resolve(STEPS);
  },
};

export function migratorFor(db: Kysely<LocalStateSchema>): Migrator {
  return new Migrator({
    db,
    provider: PROVIDER,
    migrationTableName: LEDGER_TABLE,
    migrationLockTableName: LEDGER_LOCK_TABLE,
    // Forward-only means ordered: a step that arrives out of sequence is a
    // ledger this build refuses to read, not one it quietly accepts.
    allowUnorderedMigrations: false,
  });
}

/** A step that did not apply, with the migrator's own account of why. */
export class LadderStepError extends Error {
  constructor(
    readonly step: string | null,
    cause: unknown,
  ) {
    super(
      `local-state ladder step ${step ?? '(unknown)'} did not apply: ` +
        (cause instanceof Error ? cause.message : String(cause)),
    );
    this.name = 'LadderStepError';
  }
}

/**
 * Apply the missing steps, one per transaction, checking each result.
 *
 * This is whole-home work: it runs before the service is ready, and it takes
 * one timer-phase yield at every batch boundary — one ladder step is one batch
 * — whether or not anything is waiting, so a health or stop request pending at
 * a boundary is answered before the next step begins (specification decision
 * 6).
 */
export async function applyLadder(
  db: Kysely<LocalStateSchema>,
  onStep?: (step: string, index: number) => void | Promise<void>,
): Promise<string[]> {
  const migrator = migratorFor(db);
  const applied: string[] = [];

  for (;;) {
    const result: MigrationResultSet = await migrator.migrateUp();
    if (result.error !== undefined) {
      const failed = result.results?.find((r) => r.status === 'Error')?.migrationName ?? null;
      throw new LadderStepError(failed, result.error);
    }
    const ran = result.results ?? [];
    if (ran.length === 0) break;
    for (const step of ran) {
      if (step.status !== 'Success') throw new LadderStepError(step.migrationName, step.status);
      applied.push(step.migrationName);
      if (onStep) await onStep(step.migrationName, applied.length);
    }
    // The batch boundary. One step is one batch, and the yield is taken here
    // rather than only when contended, because whole-home work is the one
    // place the per-write yield is skipped.
    await yieldToTimerPhase();
  }

  return applied;
}
