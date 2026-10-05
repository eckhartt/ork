import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, compareCodePoints } from '../remote/canonical.js';
import { OrkError } from '../types.js';
import {
  checkPrivateFile,
  DurableWriteError,
  present,
  readPrivate,
  replaceDurably,
  retain,
  type ReplaceFaults,
  type Retained,
} from './durable.js';

/**
 * A protected SQLite database and its independent expected-state witness
 * (specification `01M44SZ5ZZ` §9).
 *
 * The graph head cannot tell an older metadata copy from the current one: a
 * database restored from yesterday at an unchanged head may have lost a no-op
 * receipt or resurrected a revoked credential. So every protected database
 * carries a random **database incarnation** and a monotonically increasing
 * **transaction sequence**, and a small witness file, kept in protected host
 * state outside the replaceable managed tree, records the incarnation,
 * sequence and **canonical logical-state digest** the database is expected to
 * have. The service metadata and the OAuth database are protected separately,
 * by this same class, each with its own witness.
 *
 * The protocol, under the database's one serialized write lock:
 *
 * 1. Begin an immediate transaction; check that the database is still at the
 *    expected incarnation and sequence and that the witness on disk is still
 *    the one this process wrote.
 * 2. Apply the caller's changes and advance the sequence.
 * 3. Compute the resulting logical-state digest.
 * 4. Atomically replace and fsync the witness, marked *not yet committed*.
 *    If that fails, roll back: nothing commits.
 * 5. Commit (WAL, `synchronous=FULL`: durable on return).
 * 6. Atomically replace and fsync the witness again, now marked *committed*.
 *    Only then is anything acknowledged.
 *
 * The confirmation in 6 is what lets maintenance tell the two ways a database
 * can be exactly one transaction behind its witness. A crash between 4 and 5
 * leaves an *unconfirmed* lead: that transaction was never acknowledged, and
 * the database is provably the state before it. An older copy put in place
 * after an acknowledged transaction leaves a *confirmed* witness ahead of
 * it: an acknowledged record (a no-op receipt, a revocation) is missing, and
 * only a verified restore can proceed. Without the confirmation the two are
 * indistinguishable, and re-enrollment would silently drop an acknowledged
 * transaction.
 *
 * **Out-of-band writers while open.** Step 1 also compares SQLite's
 * `data_version` with the value this connection recorded, inside the same
 * write lock: any commit by another connection since this one last verified
 * the state — even one that leaves the sequence alone, such as un-revoking a
 * credential — changes it, and admission closes before the change can be
 * read, let alone blessed by the next witness. Reads check it too, inside a
 * read transaction, so a tampered row is never served. The baseline is taken
 * under the write lock together with the state it vouches for (at create and
 * open); this connection's own commits never change it. What `data_version`
 * cannot see is a write that bypasses SQLite (raw page edits by a same-user
 * program); like every deliberate bypass of these controls it is outside the
 * exclusion boundary (§9), and such a file may not even be coherent SQLite.
 *
 * If the process dies between 4 and 5, the witness leads the database and the
 * next start refuses into maintenance. If the witness may have advanced and
 * the commit then fails, or its outcome is unknown, admission to this
 * database closes at once — no later transaction runs, so none can overwrite
 * the mismatch, and nothing ever resets the witness to whatever was found.
 *
 * **Canonical encoding.** The digest is the SHA-256 of a sequence of
 * canonical-JSON lines: a header naming the encoding and database kind; every
 * schema object (`sqlite_master` minus SQLite's own `sqlite_*` entries) as
 * `["schema", type, name, sql]` ordered by type then name; then for every
 * table in code-point name order, every row as `["row", table, [values]]`,
 * columns in declared order, rows ordered by the table's primary key
 * (declared key order; tables without one by every column). Values are typed:
 * `["null"]`, `["integer", decimal]`, `["real", repr]`, `["text", s]`,
 * `["blob", hex]`. So the digest covers every durable logical record —
 * identity, ledger, and whatever later migrations add — and nothing physical:
 * page layout, free lists, WAL checkpoints and connections do not change it.
 * There is no opt-out: a table added by a later migration is protected
 * without anyone remembering to protect it.
 */

/** The database is not in the state its witness expects, or its admission closed; maintenance must decide. */
export const ORK_RECOVERY_REQUIRED = 'ORK_RECOVERY_REQUIRED';
/** The witness could not be written; the transaction did not commit. */
export const ORK_WITNESS_WRITE = 'ORK_WITNESS_WRITE';
/** A database, witness or enrollment already exists where an initialization would create one. */
export const ORK_ALREADY_INITIALIZED = 'ORK_ALREADY_INITIALIZED';
/** The database's migration ledger names a migration this build does not know. */
export const ORK_SCHEMA_NEWER = 'ORK_SCHEMA_NEWER';

/** One forward-only migration. Its checksum is the SHA-256 of `sql`; a known migration is never edited. */
export interface Migration {
  /** Unique and ordered, e.g. `0001-service-identity`. */
  name: string;
  sql: string;
  /**
   * Run inside a verified restore, after load: whatever this migration's
   * tables hold that must not survive a restore as usable access or live
   * authority (credential hashes, OAuth grants, authority generations).
   */
  onRestore?: (db: Database) => void;
}

/** The tables the protocol itself owns, created before any caller migration. */
export const PROTOCOL_MIGRATION: Migration = {
  name: '0000-protected-database',
  sql: `
    create table ork_migration_ledger (
      position integer primary key,
      name text not null unique,
      checksum text not null,
      applied_at text not null
    ) strict;
    create table ork_database (
      singleton integer primary key check (singleton = 1),
      kind text not null,
      incarnation text not null,
      sequence integer not null check (sequence >= 1),
      created_at text not null
    ) strict;
  `,
};

/** The expected state a witness records. Non-secret: identities, a sequence and digests. */
export interface ExpectedState {
  kind: string;
  incarnation: string;
  sequence: number;
  digest: string;
  /** The last applied migration's name. */
  schema: string;
}

/** The witness file: the expected state, and the one before it. */
export interface Witness extends ExpectedState {
  format: typeof WITNESS_FORMAT;
  /** The state before the last protected transaction, or null for the first. */
  previous: { sequence: number; digest: string } | null;
  /**
   * Whether this state's SQLite commit is known durable. False from the
   * moment the witness is written until the commit returns and the witness
   * is rewritten; a witness left unconfirmed leads by a transaction that was
   * never acknowledged.
   */
  committed: boolean;
}

export const WITNESS_FORMAT = 'ork-witness-v1';
const DIGEST_ENCODING = 'ork-protected-state-v1';

export const witnessName = (kind: string): string => `${kind}.witness.json`;

/** How a database's migration ledger stands against the migrations this build knows. */
export type LedgerVerdict =
  | { verdict: 'current' }
  | { verdict: 'behind'; missing: string[] }
  | { verdict: 'newer'; unknown: string[] }
  | { verdict: 'foreign'; why: string };

export const migrationChecksum = (m: Migration): string => createHash('sha256').update(m.sql).digest('hex');

/** Compare the ledger, in order, with the known migrations (protocol migration first). */
export function classifyLedger(
  rows: ReadonlyArray<{ name: string; checksum: string }>,
  known: readonly Migration[],
): LedgerVerdict {
  const all = [PROTOCOL_MIGRATION, ...known];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const expected = all[i];
    if (expected === undefined) {
      return { verdict: 'newer', unknown: rows.slice(i).map((r) => r.name) };
    }
    if (row.name !== expected.name) {
      return all.some((m) => m.name === row.name)
        ? { verdict: 'foreign', why: `ledger position ${i} is ${row.name}, expected ${expected.name}` }
        : { verdict: 'newer', unknown: rows.slice(i).map((r) => r.name) };
    }
    if (row.checksum !== migrationChecksum(expected)) {
      return { verdict: 'foreign', why: `migration ${row.name} was applied with different contents` };
    }
  }
  if (rows.length < all.length) return { verdict: 'behind', missing: all.slice(rows.length).map((m) => m.name) };
  return { verdict: 'current' };
}

const quoteId = (name: string): string => `"${name.replace(/"/g, '""')}"`;

function encodeValue(value: unknown): unknown[] {
  if (value === null || value === undefined) return ['null'];
  if (typeof value === 'bigint') return ['integer', value.toString()];
  if (typeof value === 'number') return Number.isInteger(value) ? ['integer', String(value)] : ['real', String(value)];
  if (typeof value === 'string') return ['text', value];
  if (value instanceof Uint8Array) return ['blob', Buffer.from(value).toString('hex')];
  throw new OrkError(`cannot encode a ${typeof value} in the protected state digest`, ORK_RECOVERY_REQUIRED);
}

/**
 * The canonical logical-state digest of a database, as documented above.
 * Reads only; call it inside the transaction whose result it describes.
 */
export function protectedStateDigest(db: Database, kind: string): string {
  const hash = createHash('sha256');
  const line = (value: unknown): void => {
    hash.update(canonicalJson(value));
    hash.update('\n');
  };
  line([DIGEST_ENCODING, kind]);
  const objects = db
    .query<{ type: string; name: string; tbl: string; sql: string | null }, []>(
      "select type, name, tbl_name as tbl, sql from sqlite_master where name not like 'sqlite\\_%' escape '\\'",
    )
    .all()
    .sort((a, b) => compareCodePoints(a.type, b.type) || compareCodePoints(a.name, b.name));
  for (const o of objects) line(['schema', o.type, o.name, o.sql]);
  const tables = objects.filter((o) => o.type === 'table').map((o) => o.name);
  for (const table of tables) {
    const columns = db
      .query<{ cid: bigint | number; name: string; pk: bigint | number }, []>(`pragma table_info(${quoteId(table)})`)
      .all()
      .sort((a, b) => Number(a.cid) - Number(b.cid));
    const keys = columns.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk));
    const order = (keys.length > 0 ? keys : columns).map((c) => quoteId(c.name)).join(', ');
    const select = columns.map((c) => quoteId(c.name)).join(', ');
    const rows = db.query(`select ${select} from ${quoteId(table)} order by ${order}`).values();
    for (const row of rows) line(['row', table, (row as unknown[]).map(encodeValue)]);
  }
  return hash.digest('hex');
}

/** What a protected database holds, as read directly from it. */
export interface DatabaseState {
  incarnation: string;
  sequence: number;
  digest: string;
  schema: string;
  ledger: LedgerVerdict;
  kindRecorded: string;
}

/** Read a database's ledger, identity row and digest. Throws `ORK_RECOVERY_REQUIRED` if it is not one of ours. */
export function readDatabaseState(db: Database, kind: string, known: readonly Migration[]): DatabaseState {
  const tables = new Set(
    db.query<{ name: string }, []>("select name from sqlite_master where type = 'table'").all().map((r) => r.name),
  );
  if (!tables.has('ork_migration_ledger') || !tables.has('ork_database')) {
    throw new OrkError('the database has no protected-database ledger or identity: not one this service made', ORK_RECOVERY_REQUIRED);
  }
  const rows = db
    .query<{ name: string; checksum: string }, []>('select name, checksum from ork_migration_ledger order by position')
    .all();
  const identity = db
    .query<{ kind: string; incarnation: string; sequence: bigint | number }, []>(
      'select kind, incarnation, sequence from ork_database where singleton = 1',
    )
    .get();
  if (identity === null) {
    throw new OrkError('the database has no identity row', ORK_RECOVERY_REQUIRED);
  }
  return {
    incarnation: identity.incarnation,
    sequence: Number(identity.sequence),
    digest: protectedStateDigest(db, kind),
    schema: rows.at(-1)?.name ?? '',
    ledger: classifyLedger(rows, known),
    kindRecorded: identity.kind,
  };
}

/** Parse a witness strictly; null if it is not one. */
export function parseWitness(text: string): Witness | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const w = value as Record<string, unknown>;
  const hex = (v: unknown, len: number): boolean => typeof v === 'string' && new RegExp(`^[0-9a-f]{${len}}$`).test(v);
  const seq = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
  if (
    typeof w !== 'object' ||
    w === null ||
    w.format !== WITNESS_FORMAT ||
    typeof w.kind !== 'string' ||
    !hex(w.incarnation, 64) ||
    !seq(w.sequence) ||
    !hex(w.digest, 64) ||
    typeof w.schema !== 'string'
  ) {
    return null;
  }
  const prev = w.previous as Record<string, unknown> | null | undefined;
  if (prev !== null && (typeof prev !== 'object' || prev === undefined || !seq(prev.sequence) || !hex(prev.digest, 64))) {
    return null;
  }
  if (typeof w.committed !== 'boolean') return null;
  const keys = Object.keys(w).sort().join(',');
  if (keys !== 'committed,digest,format,incarnation,kind,previous,schema,sequence') return null;
  return w as unknown as Witness;
}

/** Read the witness for `kind` from a held directory; null when absent, throws when present but unreadable. */
export function readWitness(dir: Retained, kind: string): Witness | null {
  const path = join(dir.path, witnessName(kind));
  if (!present(path)) return null;
  const parsed = parseWitness(readPrivate(path, 'the witness'));
  if (parsed === null) {
    throw new OrkError(`${path} is not a witness this service wrote`, ORK_RECOVERY_REQUIRED);
  }
  return parsed;
}

/** Write a witness durably. Throws `DurableWriteError` naming the stage it stopped at. */
export function writeWitness(dir: Retained, witness: Witness, faults?: ReplaceFaults): void {
  replaceDurably(dir, witnessName(witness.kind), `${canonicalJson(witness)}\n`, faults);
}

/** The same logical state: incarnation, sequence and digest all equal. */
export const sameState = (
  a: { incarnation: string; sequence: number; digest: string },
  b: { incarnation: string; sequence: number; digest: string },
): boolean => a.incarnation === b.incarnation && a.sequence === b.sequence && a.digest === b.digest;

/** A fresh random 256-bit identifier, lowercase hex. */
export const random256 = (): string => randomBytes(32).toString('hex');

/** Test-only interruption points in the transaction protocol. */
export interface TransactionFaults {
  /** After the caller's changes and the digest, before the witness is written. */
  beforeWitness?: () => void;
  /** Inside the witness replacement. */
  witness?: ReplaceFaults;
  /** After the witness is durable, before COMMIT. */
  beforeCommit?: () => void;
  /** In place of COMMIT's success: throwing here is a commit that failed. */
  commit?: () => void;
  /** After COMMIT, before the witness confirms it. */
  afterCommit?: () => void;
  /** Inside the confirming witness replacement. */
  confirm?: ReplaceFaults;
}

/** Why a database is not admitting transactions. */
export interface DatabaseAdmission {
  open: boolean;
  /** `maintenance` once closed: the witness and database no longer provably agree. */
  state: 'ready' | 'maintenance';
  reason: string | null;
}

export interface ProtectedDatabaseOptions {
  kind: string;
  /** The SQLite main file. */
  path: string;
  /** The held directory witnesses live in, outside the managed tree. */
  witnessDir: Retained;
  /** This build's forward-only migrations, after the protocol's own. */
  migrations: readonly Migration[];
  /** Further boundary checks before every transaction (held roots); throws to refuse. */
  boundary?: () => void;
  /** Told once when admission closes. */
  onClosed?: (reason: string) => void;
  faults?: TransactionFaults;
}

const SQLITE_OPEN = { safeIntegers: true, strict: true } as const;

function configure(db: Database): void {
  db.run('pragma foreign_keys = on');
  db.run('pragma synchronous = full');
  db.run('pragma trusted_schema = off');
}

const now = (): string => new Date().toISOString();

/** This connection's `data_version`: changes whenever another connection commits. */
const dataVersion = (db: Database): number =>
  Number(db.query<{ data_version: bigint | number }, []>('pragma data_version').get()!.data_version);

/** What `ProtectedDatabase.open` found. */
export interface OpenVerdict {
  state: 'ready' | 'maintenance';
  /** Codes and messages, most decisive first; empty when ready. */
  reasons: Array<{ code: string; message: string }>;
  witness: Witness | null;
  database: DatabaseState | null;
}

/**
 * One protected database. Open it with `ProtectedDatabase.open` (never
 * creates) or create it with `ProtectedDatabase.create` (explicit
 * initialization only).
 */
export class ProtectedDatabase {
  private expectedState: Witness;
  private readonly admissionState: DatabaseAdmission = { open: true, state: 'ready', reason: null };
  private inTransaction = false;

  private constructor(
    private readonly options: ProtectedDatabaseOptions,
    readonly db: Database,
    /** The held SQLite main file. */
    readonly mainFile: Retained,
    expected: Witness,
    /** `data_version` when the state above was last verified on this connection. */
    private readonly baselineVersion: number,
  ) {
    this.expectedState = expected;
  }

  get kind(): string {
    return this.options.kind;
  }

  get path(): string {
    return this.options.path;
  }

  /** The state the witness records, and so the state this database is in. */
  get expected(): Witness {
    return { ...this.expectedState };
  }

  get admission(): DatabaseAdmission {
    return { ...this.admissionState };
  }

  /**
   * Explicit initialization: create the file (it must not exist, nor its
   * witness), apply every migration in one transaction with the ledger, give
   * it a fresh incarnation at sequence 1, run `init`, and commit through the
   * same witness protocol as every later transaction.
   */
  static create(options: ProtectedDatabaseOptions, init: (db: Database) => void = () => {}): ProtectedDatabase {
    const { path, kind } = options;
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      if (present(`${path}${suffix}`)) {
        throw new OrkError(`${path}${suffix} already exists; initialization never adopts or resets a database`, ORK_ALREADY_INITIALIZED);
      }
    }
    if (present(join(options.witnessDir.path, witnessName(kind)))) {
      throw new OrkError(`a ${kind} witness already exists; initialization never resets one`, ORK_ALREADY_INITIALIZED);
    }
    // Created owner-only and exclusively; SQLite gives its -wal and -shm the same mode.
    closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    // Until the witness may exist, a failure removes only what this call just
    // created. After that, both are left exactly as they are for maintenance.
    let witnessMayExist = false;
    const discardOwn = (): void => {
      if (witnessMayExist) return;
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try {
          unlinkSync(`${path}${suffix}`);
        } catch {
          // Not created.
        }
      }
    };
    let mainFile: Retained;
    try {
      mainFile = retain(path, 'file', `the ${kind} database`);
    } catch (err) {
      discardOwn();
      throw err;
    }
    const db = new Database(path, { readwrite: true, create: false, ...SQLITE_OPEN });
    try {
      const mode = db.query<{ journal_mode: string }, []>('pragma journal_mode = wal').get();
      if (mode?.journal_mode !== 'wal') throw new OrkError(`could not put ${path} in WAL mode`, ORK_RECOVERY_REQUIRED);
      configure(db);
      mainFile.verify();
      const incarnation = random256();
      db.run('begin immediate');
      try {
        const all = [PROTOCOL_MIGRATION, ...options.migrations];
        all.forEach((m, position) => {
          db.run(m.sql);
          db.query('insert into ork_migration_ledger (position, name, checksum, applied_at) values (?, ?, ?, ?)').run(
            position,
            m.name,
            migrationChecksum(m),
            now(),
          );
        });
        db.query('insert into ork_database (singleton, kind, incarnation, sequence, created_at) values (1, ?, ?, 1, ?)').run(
          kind,
          incarnation,
          now(),
        );
        init(db);
        const witness: Witness = {
          format: WITNESS_FORMAT,
          kind,
          incarnation,
          sequence: 1,
          digest: protectedStateDigest(db, kind),
          schema: all.at(-1)!.name,
          previous: null,
          committed: false,
        };
        try {
          writeWitness(options.witnessDir, witness, options.faults?.witness);
        } catch (err) {
          witnessMayExist = !(err instanceof DurableWriteError) || err.stage === 'after-rename';
          throw err;
        }
        witnessMayExist = true;
        options.faults?.beforeCommit?.();
        const baseline = dataVersion(db);
        db.run('commit');
        const confirmed = { ...witness, committed: true };
        writeWitness(options.witnessDir, confirmed, options.faults?.confirm);
        return new ProtectedDatabase(options, db, mainFile, confirmed, baseline);
      } catch (err) {
        if (db.inTransaction) db.run('rollback');
        throw err;
      }
    } catch (err) {
      db.close();
      mainFile.close();
      discardOwn();
      throw err;
    }
  }

  /**
   * Open an existing database — never creating one — and check it against its
   * witness. Returns the database (admitting only when `verdict.state` is
   * `ready`) and what was found; returns no database when the file is absent
   * or cannot be read as one of ours.
   *
   * Opening changes nothing a check depends on: the journal mode is read, not
   * set, and nothing is migrated. A database whose ledger is behind this
   * build's migrations needs explicit maintenance; one naming a migration this
   * build does not know is newer and refuses; both report maintenance.
   */
  static open(options: ProtectedDatabaseOptions): { database: ProtectedDatabase | null; verdict: OpenVerdict } {
    const { path, kind } = options;
    const verdict: OpenVerdict = { state: 'maintenance', reasons: [], witness: null, database: null };
    const refuse = (code: string, message: string): { database: null; verdict: OpenVerdict } => {
      verdict.reasons.push({ code, message });
      return { database: null, verdict };
    };
    try {
      verdict.witness = readWitness(options.witnessDir, kind);
    } catch (err) {
      verdict.reasons.push({ code: ORK_RECOVERY_REQUIRED, message: (err as Error).message });
    }
    if (!present(path)) {
      return refuse(ORK_RECOVERY_REQUIRED, `the ${kind} database ${path} is missing; ordinary start never creates one`);
    }
    let mainFile: Retained;
    try {
      checkPrivateFile(path, `the ${kind} database`);
      mainFile = retain(path, 'file', `the ${kind} database`);
    } catch (err) {
      return refuse((err as OrkError).code ?? ORK_RECOVERY_REQUIRED, (err as Error).message);
    }
    let db: Database;
    try {
      db = new Database(path, { readwrite: true, create: false, ...SQLITE_OPEN });
    } catch (err) {
      mainFile.close();
      return refuse(ORK_RECOVERY_REQUIRED, `${path} cannot be opened as a database: ${(err as Error).message}`);
    }
    const close = (): void => {
      db.close();
      mainFile.close();
    };
    try {
      mainFile.verify();
      const mode = db.query<{ journal_mode: string }, []>('pragma journal_mode').get();
      if (mode?.journal_mode !== 'wal') {
        close();
        return refuse(ORK_RECOVERY_REQUIRED, `${path} is in ${mode?.journal_mode ?? 'no'} journal mode; this service only writes WAL`);
      }
      configure(db);
      // The state and the data_version baseline are read under the write
      // lock together, so no other connection can commit between them.
      let state: DatabaseState;
      let baseline: number;
      db.run('begin immediate');
      try {
        state = readDatabaseState(db, kind, options.migrations);
        baseline = dataVersion(db);
      } finally {
        db.run('rollback');
      }
      verdict.database = state;
      if (state.kindRecorded !== kind) {
        verdict.reasons.push({ code: ORK_RECOVERY_REQUIRED, message: `${path} is a ${state.kindRecorded} database, not ${kind}` });
      }
      if (state.ledger.verdict === 'newer') {
        verdict.reasons.push({
          code: ORK_SCHEMA_NEWER,
          message: `${path} has migrations this build does not know (${state.ledger.unknown.join(', ')}); never downgraded`,
        });
      } else if (state.ledger.verdict === 'foreign') {
        verdict.reasons.push({ code: ORK_RECOVERY_REQUIRED, message: `${path}'s migration ledger is foreign: ${state.ledger.why}` });
      } else if (state.ledger.verdict === 'behind') {
        verdict.reasons.push({
          code: ORK_RECOVERY_REQUIRED,
          message: `${path} needs migrations ${state.ledger.missing.join(', ')}, applied only in maintenance after a consistent backup`,
        });
      }
      const witness = verdict.witness;
      if (witness === null && verdict.reasons.length === 0) {
        verdict.reasons.push({ code: ORK_RECOVERY_REQUIRED, message: `the ${kind} witness is missing; the database's state cannot be confirmed` });
      } else if (witness !== null) {
        if (witness.kind !== kind) {
          verdict.reasons.push({ code: ORK_RECOVERY_REQUIRED, message: `the ${kind} witness names kind ${witness.kind}` });
        } else if (!sameState(witness, state) || witness.schema !== state.schema) {
          verdict.reasons.push({ code: ORK_RECOVERY_REQUIRED, message: describeMismatch(witness, state) });
        }
      }
      if (verdict.reasons.length > 0) {
        close();
        return { database: null, verdict };
      }
      verdict.state = 'ready';
      return { database: new ProtectedDatabase(options, db, mainFile, witness!, baseline), verdict };
    } catch (err) {
      close();
      return refuse((err as OrkError).code ?? ORK_RECOVERY_REQUIRED, (err as Error).message);
    }
  }

  /** Close admission: from now on every transaction refuses. The witness is left exactly as it is. */
  closeAdmission(reason: string): void {
    if (!this.admissionState.open) return;
    this.admissionState.open = false;
    this.admissionState.state = 'maintenance';
    this.admissionState.reason = reason;
    this.options.onClosed?.(reason);
  }

  private refuseClosed(): never {
    throw new OrkError(
      `the ${this.kind} database is in maintenance: ${this.admissionState.reason}`,
      ORK_RECOVERY_REQUIRED,
    );
  }

  /** The held boundary: main file, witness directory, and the caller's roots. Closes admission on failure. */
  private checkBoundary(): void {
    try {
      this.mainFile.verify();
      this.options.witnessDir.verify();
      this.options.boundary?.();
    } catch (err) {
      this.closeAdmission((err as Error).message);
      throw err;
    }
  }

  /** Read without a write transaction. Admission and the held boundary are checked first. */
  read<T>(fn: (db: Database) => T): T {
    if (!this.admissionState.open) this.refuseClosed();
    this.checkBoundary();
    if (this.inTransaction) return fn(this.db);
    // One read snapshot: started by the first select, checked against the
    // baseline, then read. A commit by another connection after the check
    // is outside this snapshot and is caught by the next check.
    const db = this.db;
    db.run('begin');
    try {
      db.query('select sequence from ork_database where singleton = 1').get();
      this.checkNoOtherWriter();
      return fn(db);
    } finally {
      if (db.inTransaction) db.run('rollback');
    }
  }

  /** Close admission if another connection has committed since the state was verified. */
  private checkNoOtherWriter(): void {
    const now = dataVersion(this.db);
    if (now !== this.baselineVersion) {
      this.closeAdmission(
        `the ${this.kind} database was written by another connection while this service held it (data_version ${this.baselineVersion} → ${now})`,
      );
      this.refuseClosed();
    }
  }

  /**
   * Run one protected write transaction. `fn` makes its changes on `db`
   * synchronously and returns the result to acknowledge; it must not begin,
   * commit or roll back itself. The result is returned only after the
   * witness and then the SQLite commit are both durable.
   */
  transact<T>(fn: (db: Database) => T): T {
    if (!this.admissionState.open) this.refuseClosed();
    if (this.inTransaction) throw new OrkError('protected transactions do not nest', ORK_RECOVERY_REQUIRED);
    this.checkBoundary();
    const db = this.db;
    const expected = this.expectedState;
    const faults = this.options.faults ?? {};
    this.inTransaction = true;
    try {
      db.run('begin immediate');
      let next: Witness;
      let result: T;
      try {
        this.checkStillExpected(expected);
        result = fn(db);
        if (!db.inTransaction) {
          throw new OrkError('a protected transaction ended its own SQLite transaction', ORK_RECOVERY_REQUIRED);
        }
        const sequence = expected.sequence + 1;
        db.query('update ork_database set sequence = ? where singleton = 1').run(sequence);
        next = {
          format: WITNESS_FORMAT,
          kind: this.kind,
          incarnation: expected.incarnation,
          sequence,
          digest: protectedStateDigest(db, this.kind),
          schema: expected.schema,
          previous: { sequence: expected.sequence, digest: expected.digest },
          committed: false,
        };
        faults.beforeWitness?.();
      } catch (err) {
        if (db.inTransaction) db.run('rollback');
        throw err;
      }
      try {
        writeWitness(this.options.witnessDir, next, faults.witness);
      } catch (err) {
        if (db.inTransaction) db.run('rollback');
        const stage = err instanceof DurableWriteError ? err.stage : 'after-rename';
        if (stage === 'after-rename') {
          // The new witness may be visible and the database will not have it:
          // nothing can be trusted to agree any more.
          this.closeAdmission(
            `the ${this.kind} witness may have advanced to sequence ${next.sequence} but the transaction rolled back: ${(err as Error).message}`,
          );
        }
        throw new OrkError(
          `the ${this.kind} witness could not be written, so nothing was committed: ${(err as Error).message}`,
          stage === 'after-rename' ? ORK_RECOVERY_REQUIRED : ORK_WITNESS_WRITE,
        );
      }
      try {
        faults.beforeCommit?.();
        if (faults.commit !== undefined) faults.commit();
        db.run('commit');
      } catch (err) {
        try {
          if (db.inTransaction) db.run('rollback');
        } catch {
          // The outcome is unknown either way; admission closes below.
        }
        this.closeAdmission(
          `the ${this.kind} witness advanced to sequence ${next.sequence} and the commit failed or is uncertain: ${(err as Error).message}`,
        );
        throw new OrkError(
          `the ${this.kind} transaction's outcome is uncertain; the database is in maintenance: ${(err as Error).message}`,
          ORK_RECOVERY_REQUIRED,
        );
      }
      // Committed and durable. The witness says so before anything is acknowledged.
      const confirmed: Witness = { ...next, committed: true };
      try {
        faults.afterCommit?.();
        writeWitness(this.options.witnessDir, confirmed, faults.confirm);
      } catch (err) {
        this.closeAdmission(
          `the ${this.kind} transaction at sequence ${next.sequence} committed but its witness could not confirm it: ${(err as Error).message}`,
        );
        throw new OrkError(
          `the ${this.kind} transaction committed but was not confirmed; the database is in maintenance: ${(err as Error).message}`,
          ORK_RECOVERY_REQUIRED,
        );
      }
      this.expectedState = confirmed;
      return result;
    } finally {
      this.inTransaction = false;
    }
  }

  /** Inside the write lock: the database and the witness on disk must both still be what this process left. */
  private checkStillExpected(expected: Witness): void {
    this.checkNoOtherWriter();
    const row = this.db
      .query<{ incarnation: string; sequence: bigint | number }, []>(
        'select incarnation, sequence from ork_database where singleton = 1',
      )
      .get();
    let onDisk: Witness | null;
    try {
      onDisk = readWitness(this.options.witnessDir, this.kind);
    } catch (err) {
      onDisk = null;
      this.closeAdmission((err as Error).message);
    }
    const problem =
      row === null || row.incarnation !== expected.incarnation || Number(row.sequence) !== expected.sequence
        ? `the ${this.kind} database changed outside this service (now ${row === null ? 'no identity' : `sequence ${row.sequence}`}, expected ${expected.sequence})`
        : onDisk === null ||
            !sameState(onDisk, expected) ||
            onDisk.schema !== expected.schema ||
            onDisk.committed !== expected.committed ||
            canonicalJson(onDisk.previous) !== canonicalJson(expected.previous)
          ? `the ${this.kind} witness changed outside this service`
          : null;
    if (problem !== null) {
      this.closeAdmission(problem);
      this.refuseClosed();
    }
    if (!this.admissionState.open) this.refuseClosed();
  }

  /** Close the database and its held main file. */
  close(): void {
    this.closeAdmission('the database is closing');
    this.db.close();
    this.mainFile.close();
  }
}

/** A single-line account of how a database and its witness disagree. */
export function describeMismatch(witness: ExpectedState, state: DatabaseState): string {
  if (witness.incarnation !== state.incarnation) {
    return `the ${witness.kind} database is incarnation ${state.incarnation.slice(0, 12)}…, the witness expects ${witness.incarnation.slice(0, 12)}…: a replaced or foreign database`;
  }
  if (state.sequence < witness.sequence) {
    return `the ${witness.kind} database is at sequence ${state.sequence}, behind the witness's ${witness.sequence}: an older copy, or a commit that never landed`;
  }
  if (state.sequence > witness.sequence) {
    return `the ${witness.kind} database is at sequence ${state.sequence}, ahead of the witness's ${witness.sequence}: written outside this service`;
  }
  if (witness.schema !== state.schema) {
    return `the ${witness.kind} database's schema is ${state.schema}, the witness expects ${witness.schema}`;
  }
  return `the ${witness.kind} database's logical state differs from the witness at the same sequence ${state.sequence}`;
}
