/**
 * The local-state schema, declared once.
 *
 * The specification (`01M21RJYQP`, decision 6) wants one source: "the
 * interface is derived from a runtime schema descriptor (one source, typed so
 * the interface and the descriptor cannot drift), and a test compares the
 * tables and columns the ladder produces, through introspection, with that
 * descriptor."
 *
 * So `SCHEMA` below is the runtime value — a plain object a test can walk —
 * and `LocalStateSchema`, the interface every application query compiles
 * against, is a type *derived from it*. Adding a column to one adds it to the
 * other by construction; a query naming a column the descriptor does not
 * declare does not compile.
 *
 * The ladder is deliberately not generated from this. Ladder steps are
 * append-only and frozen once shipped (a step that changed shape with the
 * descriptor would rewrite history on every upgrade), so the two are written
 * separately and `schema.test.ts` is the bridge: it introspects a database the
 * ladder actually built and compares it with this descriptor.
 */

/** The SQLite storage classes this schema uses. */
export type SqlType = 'text' | 'integer' | 'real';

export interface ColumnSpec {
  readonly type: SqlType;
  /** Null is a value this column may hold. Absent means NOT NULL. */
  readonly nullable?: true;
  /** Part of the table's primary key. */
  readonly primaryKey?: true;
}

export interface TableSpec {
  readonly columns: Readonly<Record<string, ColumnSpec>>;
  /** Indexes the ladder creates on this table, by name. */
  readonly indexes: Readonly<Record<string, IndexSpec>>;
  /**
   * References into another table, keyed by the column that holds them.
   *
   * Declared because the specification declares one — repository views carry a
   * "foreign key to registration" — and because `pragma foreign_keys` is on,
   * so a reference this descriptor claims and the ladder did not build would
   * be a constraint nothing enforces. Absent means the table references
   * nothing.
   */
  readonly foreignKeys?: Readonly<Record<string, ForeignKeySpec>>;
}

/** One column's reference into another table's column. */
export interface ForeignKeySpec {
  readonly table: string;
  readonly column: string;
}

export interface IndexSpec {
  readonly columns: readonly string[];
  readonly unique: boolean;
  /**
   * A partial index's predicate, as introspection reports it, or null for a
   * whole-table index. Compared as a presence flag rather than as SQL text,
   * because SQLite normalizes what it stores in `sqlite_master`.
   */
  readonly partial: boolean;
}

/**
 * Step `0001_repository_registrations` of the ladder builds exactly this.
 *
 * Repository registrations are the entity spec decision 6's schema table
 * describes: "Random registration ID; canonical common directory; incarnation
 * fingerprint; last verified checkout; display name; last-opened time;
 * availability; import phase. Unique live canonical-directory/incarnation
 * pair. Historical unavailable registrations remain distinct."
 *
 * The incarnation fingerprint is three columns rather than one opaque string
 * because the uniqueness rule is stated over the *pair* of directory and
 * incarnation, and an index cannot be taken over a value the database cannot
 * see. Device and inode are text: they are identifiers, they exceed what a
 * double holds on some filesystems, and nothing ever does arithmetic on them.
 *
 * Steps `0002_application_state` and `0003_repository_views` add the
 * arrangement (`01M21W86W9`): the singleton application-state row, the legacy
 * recents an open-list entry may point at, and one view row per registration.
 * Step `0004_tethers` adds the tether table (`01M21W88E2`), step
 * `0005_migration_journal` the cutover journal (`01M21W89QQ`) and step
 * `0006_cutover_staging` the initial cutover's staging rows (`01M21W8A89`).
 * They arrive
 * *beside* step `0001`, never as edits to it — a step is frozen the day it
 * ships.
 */
export const SCHEMA = {
  registrations: {
    columns: {
      id: { type: 'text', primaryKey: true },
      common_dir: { type: 'text' },
      fingerprint_device: { type: 'text' },
      fingerprint_inode: { type: 'text' },
      fingerprint_birth: { type: 'text' },
      last_checkout: { type: 'text' },
      display_name: { type: 'text' },
      last_opened_at: { type: 'text' },
      availability: { type: 'text' },
      import_phase: { type: 'text', nullable: true },
    },
    indexes: {
      // "Unique live canonical-directory/incarnation pair", and only live:
      // an unavailable registration is history and several of them may name
      // the same directory, so the uniqueness is partial rather than total.
      registrations_live_incarnation: {
        columns: [
          'common_dir',
          'fingerprint_device',
          'fingerprint_inode',
          'fingerprint_birth',
        ],
        unique: true,
        partial: true,
      },
      // Recents are not a table: "the registration rows ordered by
      // last-opened time are the recents list".
      registrations_last_opened: {
        columns: ['last_opened_at'],
        unique: false,
        partial: false,
      },
    },
  },

  /**
   * Application state: "Singleton row; ordered tagged open entries
   * (registration or unresolved recent); selected entry or null; global
   * preferences JSON; global-seed-completed flag."
   *
   * One row, and the primary key is a constant (`APPLICATION_STATE_ID`) rather
   * than an integer nobody increments — a singleton whose key is a value the
   * code names cannot accidentally become two.
   *
   * The selection is two nullable columns rather than one JSON blob, because
   * it is a *tagged pair* and the tag is the thing that has to be checked on
   * every write. Both are null together or neither is; nothing is selected
   * when they are null.
   */
  application_state: {
    columns: {
      id: { type: 'text', primaryKey: true },
      /** The ordered open list: a JSON array of `{ kind, id }` pairs. */
      open_entries: { type: 'text' },
      selected_kind: { type: 'text', nullable: true },
      selected_id: { type: 'text', nullable: true },
      /** The four global preferences, as a JSON object. Patched field-wise. */
      preferences: { type: 'text' },
      /**
       * Whether the one-time seeding of shared preferences from the most
       * recently opened repository has run. Written by the cutover
       * (`01M21W8A89`) and by nothing else; it is here so that ticket has a
       * durable place to say "once".
       */
      global_seed_completed: { type: 'integer' },
      updated_at: { type: 'text' },
    },
    indexes: {},
  },

  /**
   * Legacy recents: "Random legacy-recent ID; originally recorded checkout
   * path; display name; recorded order/time; quarantined view JSON or null. No
   * common directory, fingerprint, or availability columns; never referenced
   * by a handle or a tether."
   *
   * The absence is the design. A legacy recent is a path somebody's old
   * `recent-repos.json` remembered, and nothing has verified that it is a
   * repository, let alone *which* repository — so it gets no fingerprint, no
   * common directory and no availability, and the missing columns are what
   * makes it impossible to hand one a handle by mistake.
   */
  legacy_recents: {
    columns: {
      id: { type: 'text', primaryKey: true },
      /** The checkout path as it was recorded. Never resolved, never trusted. */
      checkout_path: { type: 'text' },
      display_name: { type: 'text' },
      /** Position in the legacy list, lowest first. */
      recorded_order: { type: 'integer' },
      recorded_at: { type: 'text' },
      /** Imported view data held aside, never adopted into a registration. */
      quarantined_view: { type: 'text', nullable: true },
    },
    indexes: {
      legacy_recents_order: {
        columns: ['recorded_order'],
        unique: false,
        partial: false,
      },
    },
  },

  /**
   * Repository views: "One row per verified registration; versioned tab
   * snapshot JSON; graph presentation JSON. Foreign key to registration.
   * Closing does not delete this row."
   *
   * The registration is the primary key *and* the foreign key: one view per
   * registration, and a view that could outlive its registration would be a
   * tab list nothing could ever put back on screen.
   *
   * `tab_snapshot_quarantine` is the "preserved for diagnosis" half of the
   * unknown-shape rule. A snapshot this build cannot read is refused on the
   * way out and moved *here* rather than over — the only moment a stored
   * document is at risk of being erased is the write that replaces it, and
   * this is where it goes instead.
   */
  repository_views: {
    columns: {
      registration_id: { type: 'text', primaryKey: true },
      tab_snapshot: { type: 'text', nullable: true },
      tab_snapshot_quarantine: { type: 'text', nullable: true },
      presentation: { type: 'text', nullable: true },
      updated_at: { type: 'text' },
    },
    indexes: {},
    foreignKeys: {
      registration_id: { table: 'registrations', column: 'id' },
    },
  },

  /**
   * Tethers: "Agent-session UUID primary key; registration foreign key; full
   * node ID; created time. Unique registration/node pair. Verification/presence
   * is runtime state, not proof carried across restart."
   *
   * Every clause of that is a rule this ticket enforces, and each one is a
   * different half of first-wins:
   *
   * - The **primary key** is the session side. One row per agent session, so a
   *   session holding a node cannot silently acquire a second — the write that
   *   would is an update, and it is refused without `--retether`.
   * - The **unique registration/node pair** is the node side. A node holds at
   *   most one tether *within its repository*, and a retether onto a node
   *   another session holds hits this index inside the transaction, so both
   *   bindings survive the refusal.
   * - The **registration foreign key** is what repository-qualifies it. Two
   *   independent clones hold nodes with identical IDs; a tether keyed on the
   *   node alone would let one repository's worker light up the other's canvas
   *   and, worse, let a follow open the wrong graph.
   *
   * There is no `verified` column, deliberately. Verification is what a
   * settled atc snapshot says about a session *right now*; a column would
   * carry a claim about liveness across a restart that nothing had checked.
   * Every tether read back from this table starts unverified.
   */
  tethers: {
    columns: {
      /** The durable Claude Code session UUID. atc's own ids are never stored. */
      agent_session_id: { type: 'text', primaryKey: true },
      registration_id: { type: 'text' },
      /** The full node ID, never a prefix: a prefix is not an identity. */
      node: { type: 'text' },
      created_at: { type: 'text' },
    },
    indexes: {
      tethers_registration_node: {
        columns: ['registration_id', 'node'],
        unique: true,
        partial: false,
      },
    },
    foreignKeys: {
      registration_id: { table: 'registrations', column: 'id' },
    },
  },

  /**
   * The migration journal: "Migration ID; schema/format targets; per-repository
   * source and result commit IDs; backup inventory and hashes; source
   * identity; checkpoint and error. Separate retained manifest permits
   * recovery when the database cannot open."
   *
   * Data about a cutover, not versioning — the ledger is the schema version,
   * and this table is what a conversion writes down about one repository
   * (`01M21W89QQ`). Step `0005_migration_journal` builds it.
   *
   * Note what it does *not* have: a foreign key to `registrations`. Every
   * other table here is furniture for a registration and dies with it; this
   * one is the record of what was done to a repository, and a cascade would
   * delete the evidence at exactly the moment somebody needed it. The
   * "separate retained manifest" clause is the same instinct one level out —
   * the journal document under the migration-ID directory says all of this
   * again, in a file, for the case where the database will not open at all.
   */
  migration_journal: {
    columns: {
      /** `<migration id>:<registration id>`, so a single column addresses a row. */
      id: { type: 'text', primaryKey: true },
      migration_id: { type: 'text' },
      registration_id: { type: 'text' },
      /** `initial` for the whole-home cutover, `later` for one import. */
      scope: { type: 'text' },
      /** The repository, by the identity that outlives its registration row. */
      common_dir: { type: 'text' },
      /** The ladder this migration targeted, as its step names, JSON. */
      schema_target: { type: 'text' },
      format_target: { type: 'integer' },
      source_head: { type: 'text' },
      result_head: { type: 'text', nullable: true },
      /** The incarnation fingerprint the conversion was prepared against, JSON. */
      source_identity: { type: 'text' },
      /** The migration-ID directory this repository's recovery set is under. */
      backup_dir: { type: 'text' },
      /** SHA-256 of the immutable inventory. Never a checkpoint's hash. */
      backup_hash: { type: 'text' },
      /** The phase reached: the fence's phases, plus `complete`. */
      checkpoint: { type: 'text' },
      error: { type: 'text', nullable: true },
      updated_at: { type: 'text' },
    },
    indexes: {
      migration_journal_target: {
        columns: ['migration_id', 'registration_id'],
        unique: true,
        partial: false,
      },
      migration_journal_registration: {
        columns: ['registration_id'],
        unique: false,
        partial: false,
      },
    },
  },

  /**
   * Cutover staging: the legacy imports, parsed and validated, waiting for
   * the transaction that publishes them (`01M21W8A89`).
   *
   * The one table here that is not durable state a reader ever sees. Its rows
   * exist between decision 9's `staged` and `published` checkpoints and the
   * publication transaction deletes them, so a home that has finished its
   * cutover has an empty one — and a home that has not is holding, in this
   * table, imports that no longer exist anywhere else: the format-3
   * conversion strips the migrated keys out of `layout/main.json` and retires
   * the legacy tether file, so the sources these rows were parsed from are
   * gone by the time publication runs.
   *
   * It is typed loosely on purpose: `kind` says which of the imports a row
   * is, `key` is that kind's natural key (a canonical common directory, or
   * the empty string for the singletons), `ordinal` is the order within the
   * kind, and `payload` is the validated document. Publication is where each
   * kind becomes a row in a table with a real shape.
   *
   * No foreign key to `registrations`, and that is the point of `key`: these
   * rows are written *before* the repositories are opened and registered, and
   * publication is what joins a staged common directory to the registration
   * that resolving it produced.
   */
  cutover_staging: {
    columns: {
      /** `<migration id>:<kind>:<key>`, so one column addresses a row. */
      id: { type: 'text', primaryKey: true },
      migration_id: { type: 'text' },
      /** Which import this row is. */
      kind: { type: 'text' },
      /** The canonical common directory, or '' for a singleton. */
      key: { type: 'text' },
      /** Order within the kind: the open list's order, the recents' order. */
      ordinal: { type: 'integer' },
      /** The validated document, JSON. */
      payload: { type: 'text' },
      created_at: { type: 'text' },
    },
    indexes: {
      cutover_staging_batch: {
        columns: ['migration_id', 'kind', 'ordinal'],
        unique: false,
        partial: false,
      },
    },
  },
} as const satisfies Readonly<Record<string, TableSpec>>;

/** The application-state row's key. One row, and its name is a value. */
export const APPLICATION_STATE_ID = 'singleton';

/** The value `availability` holds. Live registrations are the unique ones. */
export const AVAILABLE = 'available';
export const UNAVAILABLE = 'unavailable';

type TsOf<T extends SqlType> = T extends 'text' ? string : number;

type ColumnOf<C extends ColumnSpec> = C extends { readonly nullable: true }
  ? TsOf<C['type']> | null
  : TsOf<C['type']>;

type TableOf<T extends TableSpec> = {
  -readonly [K in keyof T['columns']]: ColumnOf<T['columns'][K]>;
};

/**
 * What the query builder compiles application queries against — derived from
 * `SCHEMA`, never written out beside it.
 */
export type LocalStateSchema = {
  -readonly [T in keyof typeof SCHEMA]: TableOf<(typeof SCHEMA)[T]>;
};

/** Every application table this build declares, in declaration order. */
export const SCHEMA_TABLES: readonly string[] = Object.keys(SCHEMA);
