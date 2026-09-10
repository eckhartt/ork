import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { LADDER, LEDGER_TABLE } from './ladder.js';
import { SCHEMA_TABLES } from './schema.js';

/**
 * Reading the ledger, directly.
 *
 * "Before ordinary admission the daemon reads the ledger directly, through
 * `sqlite_master` and a select on the ledger table, never by invoking migrator
 * execution as a probe" (specification `01M21RJYQP`, decision 6). A probe that
 * runs the migrator is a probe that can *write*, and the whole point of this
 * read is deciding whether writing is allowed at all.
 *
 * Raw SQL is permitted here and only here (beside PRAGMA and the driver's own
 * transaction control): `sqlite_master` and ledger introspection are named
 * exceptions in the decision. Nothing in this file opens a database for
 * writing, and nothing creates one.
 */

/** One ledger row, as the migrator writes it. */
export interface LedgerRow {
  name: string;
  timestamp: string;
}

export interface LedgerReading {
  /** Every table in the file, ledger tables and application tables alike. */
  tables: string[];
  /** Null where there is no ledger table at all. */
  rows: LedgerRow[] | null;
  /** The ledger table exists but does not have the migrator's columns. */
  malformed: boolean;
  /** What is wrong with the ledger table's shape, where it is. */
  malformedReason: string | null;
}

/** The file could not be opened or read as a SQLite database at all. */
export class UnreadableDatabaseError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(
      `${path} could not be read as a database: ` +
        (cause instanceof Error ? cause.message : String(cause)),
    );
    this.name = 'UnreadableDatabaseError';
  }
}

/**
 * Open a database read-only, without creating it, and read its ledger.
 *
 * Read-only and `create: false` together are the guarantee that matters: a
 * classification pass must not bring a database into existence, and it must
 * not touch one it is about to refuse.
 */
export function readLedgerAt(path: string): LedgerReading {
  if (!existsSync(path)) throw new UnreadableDatabaseError(path, 'no such file');
  try {
    return readWith(path, { readonly: true, create: false });
  } catch (readonlyErr) {
    try {
      return readWith(path, { readwrite: true, create: false });
    } catch {
      // The read-only attempt is the one worth reporting: it says what the
      // file is, rather than what this process was allowed to do to it.
      throw new UnreadableDatabaseError(path, readonlyErr);
    }
  }
}

/**
 * One reading, on one connection, closed either way.
 *
 * Read-only is tried first because a classification pass must be able to
 * refuse a foreign file without having touched it. It is not enough on its
 * own: a database in WAL mode needs its shared-memory index to be opened at
 * all, building that index *is* a write, and SQLite answers a read-only read
 * of a WAL database whose `-shm` is gone with a bare "unable to open database
 * file" — which is precisely what a cleanly closed local-state file is. So the
 * fallback is a read-write connection that still may not create anything.
 * `create: false` holds on both attempts, and that is the guarantee that
 * matters: no classification brings a database into existence.
 */
function readWith(path: string, options: { readonly?: true; readwrite?: true; create: false }): LedgerReading {
  const db = new Database(path, options);
  try {
    return readLedgerFrom(db);
  } finally {
    db.close();
  }
}

/** The same reading, from a handle the caller already has open. */
export function readLedgerFrom(db: Database): LedgerReading {
  const tables = db
    .query<{ name: string }, []>("select name from sqlite_master where type = 'table' order by name")
    .all()
    .map((row) => row.name);

  if (!tables.includes(LEDGER_TABLE)) {
    return { tables, rows: null, malformed: false, malformedReason: null };
  }

  const columns = db
    .query<{ name: string }, []>(`pragma table_info(${quote(LEDGER_TABLE)})`)
    .all()
    .map((row) => row.name)
    .sort();
  const expected = ['name', 'timestamp'];
  if (columns.length !== expected.length || columns.some((c, i) => c !== expected[i])) {
    return {
      tables,
      rows: null,
      malformed: true,
      malformedReason: `its columns are ${columns.join(', ') || '(none)'} rather than name, timestamp`,
    };
  }

  let rows: LedgerRow[];
  try {
    // Ordered by timestamp: that is the order the steps were *executed*, which
    // is the thing a valid sequence check has to compare against the ladder.
    rows = db
      .query<LedgerRow, []>(
        `select name, timestamp from ${quote(LEDGER_TABLE)} order by timestamp, name`,
      )
      .all();
  } catch (err) {
    return {
      tables,
      rows: null,
      malformed: true,
      malformedReason: (err as Error).message,
    };
  }
  if (rows.some((row) => typeof row.name !== 'string' || row.name === '')) {
    return { tables, rows: null, malformed: true, malformedReason: 'it holds a row with no name' };
  }
  return { tables, rows, malformed: false, malformedReason: null };
}

/** Identifier quoting for the two raw statements above. */
function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** The application tables this build knows about that are present in a file. */
export function applicationTablesIn(tables: readonly string[]): string[] {
  return tables.filter((name) => SCHEMA_TABLES.includes(name));
}

/**
 * How a ledger reading stands against this build's ladder.
 *
 * The order is the specification's order, and it matters: an invalid sequence
 * is refused as corruption *before* an unknown name is reported as a newer
 * schema, because a ledger that is out of order tells you nothing reliable
 * about what its names mean.
 */
export type LedgerVerdict =
  | { kind: 'current' }
  | { kind: 'prefix'; missing: string[] }
  | { kind: 'invalid'; reason: string }
  | { kind: 'unsupported'; unknown: string[] };

export function classifyLedger(rows: readonly LedgerRow[], ladder: readonly string[] = LADDER): LedgerVerdict {
  const executed = rows.map((row) => row.name);

  // "a row the migrator's own ordering would place differently": the migrator
  // orders by name, so recorded execution order and name order must agree.
  const byName = [...executed].sort();
  if (byName.some((name, i) => name !== executed[i])) {
    return {
      kind: 'invalid',
      reason:
        `its rows were executed as ${executed.join(', ')} but the migrator orders them as ` +
        `${byName.join(', ')}`,
    };
  }

  const known = executed.filter((name) => ladder.includes(name));
  const unknown = executed.filter((name) => !ladder.includes(name));

  // A hole, or a known name out of ladder order: the known names, in the order
  // they were executed, must be the ladder's own first N.
  const expected = ladder.slice(0, known.length);
  if (known.some((name, i) => name !== expected[i])) {
    return {
      kind: 'invalid',
      reason:
        `the steps it records are ${known.join(', ') || '(none)'}, which is not this build's ` +
        `ladder in order (${expected.join(', ') || '(none)'})`,
    };
  }

  if (unknown.length > 0) return { kind: 'unsupported', unknown };
  if (known.length === ladder.length) return { kind: 'current' };
  return { kind: 'prefix', missing: ladder.slice(known.length) };
}
