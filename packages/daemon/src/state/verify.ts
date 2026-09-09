import { Database } from 'bun:sqlite';
import { chmodSync, rmSync } from 'node:fs';
import { LOCAL_STATE_FILE } from '@ork/core';
import { LocalStateUnavailableError, SchemaUnsupportedError } from './errors.js';
import { UnreadableDatabaseError, applicationTablesIn, classifyLedger, readLedgerAt } from './ledger.js';

/**
 * Reading a database file and deciding whether it may be used — the part of
 * decision 6's classification table that both the fresh path and the
 * schema-only upgrade need, and the handful of file manipulations they share.
 *
 * Nothing here creates a database, and nothing here writes to one it did not
 * already decide it may write to. Every refusal preserves every file.
 */

/**
 * Read a database's ledger and require it to be exactly `expected`, refusing
 * with the specification's own codes where it is not.
 *
 * This is rows 3 to 7 of the classification table, and it is one function
 * because every caller — a staged file's verification, a published file's
 * verification, an upgraded file's verification — has to reach the same
 * verdict from the same reading. Admission itself calls `classifyFile` below,
 * which stops short of refusing a strict prefix, because a strict prefix is
 * what the schema-only upgrade exists for.
 */
export function verifiedLedger(path: string, expected: readonly string[], whose: string): string[] {
  const verdict = classifyFile(path, expected, whose);
  if (verdict.kind === 'prefix') {
    throw new LocalStateUnavailableError(
      `${path} did not reach the schema it was verified against: ${verdict.missing.join(', ')} ` +
        `${verdict.missing.length === 1 ? 'is' : 'are'} missing from its ledger. Every file is ` +
        'preserved',
    );
  }
  return verdict.ledger;
}

/** A file that may be used as it stands, or that is one upgrade away. */
export type FileVerdict =
  | { kind: 'current'; ledger: string[] }
  | { kind: 'prefix'; ledger: string[]; missing: string[] };

/**
 * Classify one database file against a ladder, refusing everything decision 6
 * says to refuse and returning the two verdicts that are not refusals.
 *
 * The order below is the specification's order and the first matching row
 * wins: unreadable, then no ledger, then a malformed ledger, then an invalid
 * sequence, then an unknown name, and only then current or strict prefix.
 */
export function classifyFile(path: string, ladder: readonly string[], whose: string): FileVerdict {
  let reading;
  try {
    reading = readLedgerAt(path);
  } catch (err) {
    if (err instanceof UnreadableDatabaseError) {
      throw new LocalStateUnavailableError(
        `${err.message} — it is not initialized over; every file is preserved`,
      );
    }
    throw err;
  }

  if (reading.malformed) {
    throw new LocalStateUnavailableError(
      `${path} has a malformed schema ledger: ${reading.malformedReason} — it is not ` +
        'initialized over; every file is preserved',
    );
  }

  if (reading.rows === null) {
    const app = applicationTablesIn(reading.tables);
    const what =
      app.length > 0
        ? `it holds application tables (${app.join(', ')}) and no schema ledger`
        : reading.tables.length > 0
          ? `it holds tables (${reading.tables.join(', ')}) and no schema ledger`
          : 'it holds no schema ledger and no tables at all';
    throw new LocalStateUnavailableError(
      `${path} is not an ork local-state database: ${what} — it is foreign or corrupt, it is ` +
        'not initialized over, and every file is preserved',
    );
  }

  const ledger = reading.rows.map((row) => row.name);
  const verdict = classifyLedger(reading.rows, ladder);
  switch (verdict.kind) {
    case 'current':
      return { kind: 'current', ledger };
    case 'prefix':
      return { kind: 'prefix', ledger, missing: verdict.missing };
    case 'invalid':
      throw new LocalStateUnavailableError(
        `${path} has a corrupt schema ledger: ${verdict.reason} — every file is preserved`,
      );
    case 'unsupported':
      throw new SchemaUnsupportedError(
        `${path} was written by a later ork: its schema ledger holds ` +
          `${verdict.unknown.join(', ')}, which ${whose} does not know. Run the installation ` +
          'that wrote it, or upgrade this one',
      );
  }
}

/**
 * SQLite's own verdict on a file, as a boolean with its reason.
 *
 * `integrity_check` is what the specification means by "integrity verified"
 * for a backup copy and "integrity check passed" for an upgraded database. It
 * answers a single row reading `ok` when the file is sound, and one row per
 * problem when it is not.
 */
export function integrityProblems(handle: Database): string[] {
  const rows = handle.query<{ integrity_check: string }, []>('pragma integrity_check').all();
  const lines = rows.map((row) => row.integrity_check);
  if (lines.length === 1 && lines[0]?.toLowerCase() === 'ok') return [];
  return lines;
}

/**
 * Open a file for reading without creating it, falling back the way the
 * ledger read does.
 *
 * A database in WAL mode needs its shared-memory index to be opened at all,
 * building that index *is* a write, and SQLite answers a read-only open of a
 * WAL database whose `-shm` is gone with a bare "unable to open database
 * file" — which is precisely what a cleanly closed local-state file is. Both
 * attempts hold `create: false`, which is the guarantee that matters.
 */
export function openForReading(path: string): Database {
  // `bun:sqlite` opens lazily: the constructor succeeds and the *first
  // statement* is what actually opens the file. A probe here is what makes the
  // fallback engage, rather than the caller's first real query failing with a
  // read-only handle in its hand.
  let readonly: Database | null = null;
  try {
    readonly = new Database(path, { readonly: true, create: false });
    readonly.query('select count(*) from sqlite_master').get();
    return readonly;
  } catch {
    readonly?.close();
  }
  return new Database(path, { readwrite: true, create: false });
}

/**
 * Owner-only, re-asserted rather than assumed.
 *
 * "Enforce owner-only directories and files" (specification `01M21RJYQP`,
 * decision 2). `bun:sqlite` creates a database with the process umask, which
 * on a default macOS account is world-readable — and this file holds every
 * repository this user has open. Best effort: a filesystem that cannot express
 * the mode has not made the database unusable.
 */
export function ownerOnly(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      chmodSync(path + suffix, 0o600);
    } catch {
      /* the sidecars may not exist yet, and often will not */
    }
  }
}

/**
 * WAL, synchronous FULL, foreign keys on: the three the specification fixes,
 * re-asserted on every connection because two of them are per-connection
 * settings that no file remembers.
 */
export function applyPragmas(handle: Database): void {
  handle.exec('pragma journal_mode = WAL');
  handle.exec('pragma synchronous = FULL');
  handle.exec('pragma foreign_keys = ON');
  const mode = handle.query<{ journal_mode: string }, []>('pragma journal_mode').get();
  if (mode?.journal_mode.toLowerCase() !== 'wal') {
    throw new LocalStateUnavailableError(
      `the local-state database refused write-ahead logging (journal_mode is ${
        mode?.journal_mode ?? 'unreadable'
      })`,
    );
  }
}

/**
 * Checkpoint a database's write-ahead log into the file itself, so the file
 * alone is the whole database.
 *
 * Renaming or copying a WAL database without checkpointing first loses
 * committed content: the content is in the `-wal` sidecar, which the rename
 * leaves behind under the old name and which a copy of the main file does not
 * carry. TRUNCATE is the strong form, and its result is checked rather than
 * assumed — busy means a reader held it back, and remaining frames mean it did
 * not finish.
 *
 * A database that is not in WAL mode has nothing to checkpoint and answers
 * with negative counts; that is not a failure.
 */
export function checkpointTruncate(handle: Database, path: string): void {
  const mode = handle.query<{ journal_mode: string }, []>('pragma journal_mode').get();
  const result = handle
    .query<{ busy: number; log: number; checkpointed: number }, []>('pragma wal_checkpoint(TRUNCATE)')
    .get();
  if (mode?.journal_mode.toLowerCase() !== 'wal') return;
  if (result === null || result.busy !== 0 || result.log !== 0) {
    throw new LocalStateUnavailableError(
      `${path} would not checkpoint cleanly: ${JSON.stringify(result)}`,
    );
  }
}

/** A database file and the two sidecars WAL leaves beside it. */
export function removeDatabase(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
}

/** The two sidecars alone: the main file stays. */
export function removeSidecars(path: string): void {
  for (const suffix of ['-wal', '-shm']) rmSync(path + suffix, { force: true });
}

/** The temporary file a fresh initialization builds, beside the target. */
export function tempName(migration: string): string {
  return `${LOCAL_STATE_FILE}.${migration}.building`;
}

/** The backup a schema-only upgrade takes, inside its migration directory. */
export function backupName(): string {
  return `${LOCAL_STATE_FILE}.backup`;
}
