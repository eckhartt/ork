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

const BASE_STEPS: Record<string, Migration> = {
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

  /**
   * The arrangement's own two tables: the singleton application-state row, and
   * the legacy recents an open-list entry may be tagged at.
   *
   * They arrive in one step because they arrive as one rule. An open-list
   * entry is a tagged pair over exactly these two ID spaces (registrations and
   * legacy recents), and the validation that refuses a dangling one needs both
   * tables to exist before it can mean anything.
   *
   * The singleton row is *not* inserted here. A ladder step runs once, on the
   * database as it is; the row is written by the first read or patch that
   * needs it, which is also what makes a home upgraded from step `0001` and a
   * fresh one indistinguishable afterwards.
   */
  '0002_application_state': {
    async up(db: Kysely<LocalStateSchema>): Promise<void> {
      await db.schema
        .createTable('application_state')
        .addColumn('id', 'text', (c) => c.primaryKey().notNull())
        .addColumn('open_entries', 'text', (c) => c.notNull())
        .addColumn('selected_kind', 'text')
        .addColumn('selected_id', 'text')
        .addColumn('preferences', 'text', (c) => c.notNull())
        .addColumn('global_seed_completed', 'integer', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();

      await db.schema
        .createTable('legacy_recents')
        .addColumn('id', 'text', (c) => c.primaryKey().notNull())
        .addColumn('checkout_path', 'text', (c) => c.notNull())
        .addColumn('display_name', 'text', (c) => c.notNull())
        .addColumn('recorded_order', 'integer', (c) => c.notNull())
        .addColumn('recorded_at', 'text', (c) => c.notNull())
        .addColumn('quarantined_view', 'text')
        .execute();

      await db.schema
        .createIndex('legacy_recents_order')
        .on('legacy_recents')
        .column('recorded_order')
        .execute();
    },
  },

  /**
   * One view row per verified registration: its tabs and how its graph is
   * drawn.
   *
   * The registration is the primary key and the foreign key at once. One view
   * per registration is the rule; the reference is what keeps a view from
   * outliving the repository it describes, and `on delete cascade` is
   * deliberate even though nothing deletes a registration today — "historical
   * unavailable registrations remain distinct", so the cascade is a statement
   * about what would have to be true if one ever did go.
   *
   * "Closing does not delete this row": nothing in the close path touches this
   * table, which is what makes reopening a repository bring back the tabs its
   * reader left.
   */
  '0003_repository_views': {
    async up(db: Kysely<LocalStateSchema>): Promise<void> {
      await db.schema
        .createTable('repository_views')
        .addColumn('registration_id', 'text', (c) =>
          c.primaryKey().notNull().references('registrations.id').onDelete('cascade'),
        )
        .addColumn('tab_snapshot', 'text')
        .addColumn('tab_snapshot_quarantine', 'text')
        .addColumn('presentation', 'text')
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
    },
  },

  /**
   * The tether table: which agent session is working which repository's node
   * (`01M21W88E2`).
   *
   * One step, because it is one rule with two halves that have to arrive
   * together. The primary key is the session side of first-wins and the unique
   * `(registration_id, node)` index is the node side; a table with one and not
   * the other would enforce half a contract, and the transaction that applies
   * a tether leans on both indexes to make "a retether onto a node another
   * session holds fails and preserves both bindings" true at the storage
   * layer rather than in a read-then-write race.
   *
   * The foreign key is what qualifies a tether by repository. `on delete
   * cascade` is written for the same reason `repository_views` writes it:
   * nothing deletes a registration today ("historical unavailable
   * registrations remain distinct"), and the cascade states what would have to
   * be true if one ever did.
   *
   * Retiring `tethers.json` is not this step's business. A per-repository
   * tether file is legacy state the cutover backs up and drops
   * (`01M21W8A89`); this ladder never reads one, and a schema-only upgrade
   * "clears no claim or tether" — a home upgraded into this step arrives with
   * an empty table, which is what an unverified tether table means anyway.
   */
  '0004_tethers': {
    async up(db: Kysely<LocalStateSchema>): Promise<void> {
      await db.schema
        .createTable('tethers')
        .addColumn('agent_session_id', 'text', (c) => c.primaryKey().notNull())
        .addColumn('registration_id', 'text', (c) =>
          c.notNull().references('registrations.id').onDelete('cascade'),
        )
        .addColumn('node', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .execute();

      // The node side of first-wins, enforced by the database: one tether per
      // node per repository, and the same node ID in another registration is a
      // different pair.
      await db.schema
        .createIndex('tethers_registration_node')
        .on('tethers')
        .columns(['registration_id', 'node'])
        .unique()
        .execute();
    },
  },

  /**
   * The migration journal: what a cutover did to one repository
   * (`01M21W89QQ`).
   *
   * "Migration ID; schema/format targets; per-repository source and result
   * commit IDs; backup inventory and hashes; source identity; checkpoint and
   * error" (specification `01M21RJYQP`, decision 6). It is data *about* a
   * conversion and not schema versioning — the ledger is the schema version —
   * which is why it is an application table here and why a schema-only upgrade
   * or a fresh initialization writes no row into it.
   *
   * Its rows do not reference `registrations`. A journal that a deleted
   * registration cascaded away would be a recovery record destroyed by the
   * thing it exists to recover from, and the same row has to be readable when
   * the repository is not registered at all — a conversion whose publication
   * never committed has a fence and a backup set and no registration to hang
   * them on. The registration ID is stored as the plain text it is.
   *
   * The primary key is a synthetic ID rather than the pair, so an ordinary
   * single-column key can address a row; the pair is unique beside it, which
   * is what actually forbids two journal rows for one repository in one
   * migration.
   */
  '0005_migration_journal': {
    async up(db: Kysely<LocalStateSchema>): Promise<void> {
      await db.schema
        .createTable('migration_journal')
        .addColumn('id', 'text', (c) => c.primaryKey().notNull())
        .addColumn('migration_id', 'text', (c) => c.notNull())
        .addColumn('registration_id', 'text', (c) => c.notNull())
        .addColumn('scope', 'text', (c) => c.notNull())
        .addColumn('common_dir', 'text', (c) => c.notNull())
        .addColumn('schema_target', 'text', (c) => c.notNull())
        .addColumn('format_target', 'integer', (c) => c.notNull())
        .addColumn('source_head', 'text', (c) => c.notNull())
        .addColumn('result_head', 'text')
        .addColumn('source_identity', 'text', (c) => c.notNull())
        .addColumn('backup_dir', 'text', (c) => c.notNull())
        .addColumn('backup_hash', 'text', (c) => c.notNull())
        .addColumn('checkpoint', 'text', (c) => c.notNull())
        .addColumn('error', 'text')
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();

      // One journal row per repository per migration. A second conversion of
      // the same repository is a different migration ID and a different row,
      // so the history of a repository's conversions is the rows that name it.
      await db.schema
        .createIndex('migration_journal_target')
        .on('migration_journal')
        .columns(['migration_id', 'registration_id'])
        .unique()
        .execute();

      await db.schema
        .createIndex('migration_journal_registration')
        .on('migration_journal')
        .columns(['registration_id'])
        .execute();
    },
  },

  /**
   * Cutover staging: the parsed legacy imports, durable before a single graph
   * commit is made (`01M21W8A89`).
   *
   * "Parse and validate local-state imports into staging SQLite rows"
   * (specification `01M21RJYQP`, decision 9, checkpoint 3). The rows are a
   * table rather than a document for one reason, and it is a hard one: the
   * format-3 conversion **strips the migrated presentation keys out of**
   * `layout/main.json` and retires the legacy tether file. A cutover that
   * parsed after converting would find the reader's preferences gone and
   * import defaults in their place, and a cutover that parsed into memory
   * would lose them to any crash between staging and publication — which is
   * exactly the interval decision 9 requires a resume to survive "without
   * losing imports".
   *
   * It is deliberately shapeless. A staging row holds a validated document on
   * its way into a *typed* table, and the kinds it carries — the seeded
   * preferences, one row per repository's presentation and tabs, one per
   * unresolved legacy recent, and the open list with its selection — have
   * different shapes. Giving each its own table would freeze several schemas
   * for data that lives for the length of one operation and is deleted by the
   * transaction that publishes it. So: a kind, a natural key, an order, and
   * the document.
   *
   * The key is a *common directory* and never a registration ID, because
   * staging runs before the conversions do and a repository's registration
   * may not exist yet. Publication is what joins the two.
   */
  '0006_cutover_staging': {
    async up(db: Kysely<LocalStateSchema>): Promise<void> {
      await db.schema
        .createTable('cutover_staging')
        .addColumn('id', 'text', (c) => c.primaryKey().notNull())
        .addColumn('migration_id', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('key', 'text', (c) => c.notNull())
        .addColumn('ordinal', 'integer', (c) => c.notNull())
        .addColumn('payload', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .execute();

      // Publication reads one migration's rows of one kind in order, and a
      // resume reads them all back. Nothing ever scans the table whole.
      await db.schema
        .createIndex('cutover_staging_batch')
        .on('cutover_staging')
        .columns(['migration_id', 'kind', 'ordinal'])
        .execute();
    },
  },
};

/**
 * A ladder: the ordered step names, and the steps themselves.
 *
 * It is a value rather than a module-level constant because a build with one
 * step cannot express a shorter *non-empty* ledger, a hole, or a step out of
 * order — and the schema-only upgrade has to be proven against a longer ladder
 * before step `0002` ever ships. `ladderFromEnv` is the seam that produces
 * one; everything downstream takes the ladder it is handed.
 */
export interface Ladder {
  readonly names: readonly string[];
  readonly steps: Record<string, Migration>;
}

function ladderOf(steps: Record<string, Migration>): Ladder {
  return { names: Object.keys(steps).sort(), steps };
}

/** This build's real ladder: what ships, and what health reports. */
export const BASE_LADDER: Ladder = ladderOf(BASE_STEPS);

/** The step names this build knows, in ladder order. */
export const LADDER: readonly string[] = BASE_LADDER.names;

/**
 * The synthetic-step seam, in the same family as `ORK_LOCAL_STATE_KILL_AT`.
 *
 * A comma-separated list of extra step names appended after the real ladder.
 * Each builds one table of its own name and nothing else, so a test can put a
 * home at a shorter ledger than the running build's and watch the upgrade
 * apply what is missing — end to end, through a spawned daemon, which no
 * in-process override could reach. Unset, this is a comparison against
 * undefined and the real ladder is what runs.
 */
export const LADDER_STEPS_ENV = 'ORK_LOCAL_STATE_TEST_STEPS';

/** One synthetic step: a table named after it, so applying it is observable. */
function probeStep(name: string): Migration {
  return {
    async up(db: Kysely<LocalStateSchema>): Promise<void> {
      await db.schema
        // The name is a step name, not user input: the seam is a declared test
        // facility and the builder quotes the identifier either way.
        .createTable(name as never)
        .addColumn('id', 'text', (c) => c.primaryKey().notNull())
        .execute();
    },
  };
}

/** The real ladder, plus any synthetic steps this process was told to add. */
export function ladderFromEnv(env: NodeJS.ProcessEnv = process.env): Ladder {
  const extra = (env[LADDER_STEPS_ENV] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  return extra.length === 0 ? BASE_LADDER : ladderWith(extra);
}

/** The real ladder with named synthetic steps after it. For tests only. */
export function ladderWith(extra: readonly string[]): Ladder {
  const steps: Record<string, Migration> = { ...BASE_STEPS };
  for (const name of extra) steps[name] = probeStep(name);
  return ladderOf(steps);
}

/** A ladder holding only the first `count` steps of another. For tests only. */
export function ladderUpTo(ladder: Ladder, count: number): Ladder {
  const steps: Record<string, Migration> = {};
  for (const name of ladder.names.slice(0, count)) steps[name] = ladder.steps[name]!;
  return ladderOf(steps);
}

export function migratorFor(db: Kysely<LocalStateSchema>, ladder: Ladder): Migrator {
  const provider: MigrationProvider = {
    getMigrations(): Promise<Record<string, Migration>> {
      return Promise.resolve(ladder.steps);
    },
  };
  return new Migrator({
    db,
    provider,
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
  ladder: Ladder,
  onStep?: (step: string, index: number) => void | Promise<void>,
): Promise<string[]> {
  const migrator = migratorFor(db, ladder);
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
