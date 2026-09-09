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
 * The remaining entities in that table — application state, repository views,
 * tethers, legacy recents, the migration journal — are later tickets'
 * (`01M21W82GR`, `01M21W86W9`, `01M21W88E2`) ladder steps, and they arrive as
 * steps `0002…` beside this one, never as edits to it.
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
} as const satisfies Readonly<Record<string, TableSpec>>;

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
