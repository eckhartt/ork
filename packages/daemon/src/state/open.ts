import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, rmSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  LOCAL_STATE_FILE,
  ORK_LOCAL_STATE_UNAVAILABLE,
  ORK_SQLITE_SCHEMA_UNSUPPORTED,
  OrkError,
  fsyncDirectory,
  fsyncFile,
  localStatePath,
} from '@ork/core';
import { Kysely } from 'kysely';
import { BunSqliteDialect, BunSqliteDriver, yieldToTimerPhase } from './driver.js';
import { killPoint } from './kill.js';
import { LADDER, applyLadder } from './ladder.js';
import {
  UnreadableDatabaseError,
  applicationTablesIn,
  classifyLedger,
  readLedgerAt,
} from './ledger.js';
import { beginWholeHomeWork, countBatch } from './progress.js';
import type { LocalStateSchema } from './schema.js';
import {
  MalformedRecordError,
  newMigrationId,
  type LocalStateRecord,
  recordPath,
  unfinishedRecords,
  writeRecord,
} from './record.js';

/**
 * Opening local state: classify what is there, finish what was interrupted,
 * build what is missing, and refuse everything else without touching it.
 *
 * The order below is the specification's order and the first matching row
 * wins (`01M21RJYQP`, decision 6). It is an order, not a set of cases: an
 * unfinished record is consulted "before any other row is considered", because
 * a home in the middle of a migration looks, to every later row, like a home
 * with a missing or half-built file.
 *
 * Nothing in this module initializes over anything. Every refusal preserves
 * every file it found, and recovery is an explicit operator procedure
 * (decision 9), never something a start does on its own.
 */

/** Local state cannot be used, and nothing was changed to find that out. */
export class LocalStateUnavailableError extends OrkError {
  constructor(message: string) {
    super(message, ORK_LOCAL_STATE_UNAVAILABLE);
    this.name = 'LocalStateUnavailableError';
  }
}

/** The ledger names a step this build's ladder lacks. */
export class SchemaUnsupportedError extends OrkError {
  constructor(message: string) {
    super(message, ORK_SQLITE_SCHEMA_UNSUPPORTED);
    this.name = 'SchemaUnsupportedError';
  }
}

export interface OpenOptions {
  /** The canonical Ork home. Its `state.sqlite3` is what is being opened. */
  home: string;
  /**
   * Called once, before any live mutation, when this start has whole-home work
   * to do. The daemon uses it to enter `maintenance`: the state is entered
   * "automatically when the home lock is won", and the controls answer
   * throughout.
   */
  onMaintenance?: () => void | Promise<void>;
  /**
   * Extra synthetic whole-home batches, a declared test seam. Whole-home work
   * in this build is one ladder step long, which is too short for a test to
   * queue a request inside; this makes the batching itself observable without
   * inventing a fake service. Never set in production.
   */
  testBatches?: number;
  env?: NodeJS.ProcessEnv;
}

/** What a successful open produced. */
export interface OpenedLocalState {
  db: Kysely<LocalStateSchema>;
  driver: BunSqliteDriver;
  handle: Database;
  /** The live ledger, in execution order. Equal to the ladder, by definition. */
  ledger: string[];
  /** True where this start did whole-home work to get here. */
  initialized: boolean;
}

export async function openLocalState(opts: OpenOptions): Promise<OpenedLocalState> {
  const { home } = opts;
  const target = localStatePath(home);
  const env = opts.env ?? process.env;

  // ── row 1: an unfinished local-state record, before anything else ──────
  let unfinished: { path: string; record: LocalStateRecord }[];
  try {
    unfinished = unfinishedRecords(home);
  } catch (err) {
    if (err instanceof MalformedRecordError) {
      throw new LocalStateUnavailableError(
        `${err.message} — every file is preserved; recover this home explicitly before ` +
          'starting the service again',
      );
    }
    throw err;
  }

  if (unfinished.length > 1) {
    throw new LocalStateUnavailableError(
      `${home} holds ${unfinished.length} unfinished local-state records (` +
        `${unfinished.map((u) => u.record.migration).join(', ')}); exactly one may exist. ` +
        'Every file is preserved; recover this home explicitly',
    );
  }

  let initialized = false;
  if (unfinished.length === 1) {
    await resumeRecord(unfinished[0]!.record, opts);
    initialized = true;
  }

  // ── rows 2 to 7: the file itself ──────────────────────────────────────
  if (!existsSync(target)) {
    if (initialized) {
      // A record we just finished must have left a file behind. Reaching here
      // means the reconciliation and the filesystem disagree, which is not a
      // thing to paper over with a fresh initialization.
      throw new LocalStateUnavailableError(
        `${target} is missing after finishing an interrupted local-state migration`,
      );
    }
    await freshInitialization(opts);
    initialized = true;
  }

  const ledger = verifiedLedger(target, LADDER, 'this build');
  return { ...openLive(target), ledger, initialized };
}

/**
 * Read a database's ledger and require it to be exactly `expected`, refusing
 * with the specification's own codes where it is not.
 *
 * This is rows 3 to 7 of the classification table, and it is one function
 * because every caller — admission, a staged file's verification, a published
 * file's verification — has to reach the same verdict from the same reading.
 */
function verifiedLedger(path: string, expected: readonly string[], whose: string): string[] {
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

  const verdict = classifyLedger(reading.rows, expected);
  switch (verdict.kind) {
    case 'current':
      return reading.rows.map((row) => row.name);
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
    case 'prefix':
      // The schema-only upgrade path — backup, then apply the missing steps —
      // is `01M21W81T4`. Until it lands the safe answer is to refuse: the one
      // thing this build must never do is apply steps to a database it has not
      // backed up.
      throw new LocalStateUnavailableError(
        `${path} is at an older schema: ${verdict.missing.join(', ')} ` +
          `${verdict.missing.length === 1 ? 'is' : 'are'} missing from its ledger. The ` +
          'schema-only upgrade that applies them, after backing the file up, is not in this ' +
          'build (`01M21W81T4`). Every file is preserved',
      );
  }
}

/** The live handle the service uses, at the target's own path. */
function openLive(target: string): { db: Kysely<LocalStateSchema>; driver: BunSqliteDriver; handle: Database } {
  const handle = new Database(target, { readwrite: true, create: false });
  // Twice: once before the pragmas so a `-wal` created by turning WAL on
  // inherits an owner-only mode, and once after so the sidecars themselves are
  // narrowed if they already existed.
  ownerOnly(target);
  applyPragmas(handle);
  ownerOnly(target);
  const driver = new BunSqliteDriver(handle);
  const db = new Kysely<LocalStateSchema>({ dialect: new BunSqliteDialect(driver) });
  return { db, driver, handle };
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
function ownerOnly(path: string): void {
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

/** The temporary file a fresh initialization builds, beside the target. */
export function tempName(migration: string): string {
  return `${LOCAL_STATE_FILE}.${migration}.building`;
}

/** A database file and the two sidecars WAL leaves beside it. */
function removeDatabase(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
}

/**
 * Fresh initialization: no file, so nothing to back up and nothing to lose —
 * but everything to be careful about, because the one thing that must never
 * happen is a half-built file appearing at the target's name.
 *
 * The rename is the publication, and it happens only inside the publishing
 * phase. That is what makes "a live file present while the record still says
 * building" foreign state rather than a crash state.
 */
async function freshInitialization(opts: OpenOptions): Promise<void> {
  const { home } = opts;
  const target = localStatePath(home);
  const migration = newMigrationId();
  const temp = tempName(migration);
  const tempPath = join(home, temp);

  const record: LocalStateRecord = {
    ork: 'local-state',
    version: 1,
    kind: 'fresh',
    migration,
    // "Source is the ordered ledger observed before the operation began, the
    // empty sequence for kind fresh; target is the initiating build's ordered
    // ladder; both are immutable for the life of the record."
    source: [],
    target: [...LADDER],
    phase: 'building',
    error: null,
    temp,
    completedAt: null,
    backup: null,
  };

  const done = beginWholeHomeWork(LADDER.length + (opts.testBatches ?? 0));
  try {
    await opts.onMaintenance?.();
    writeRecord(home, record);
    killPoint('initial-record', opts.env);
    await buildAndPublish(record, opts, tempPath, target);
  } catch (err) {
    // "A failed step ... stops in maintenance until explicit recovery, per
    // decision 2, and preserves the recovery set." The reason goes into the
    // record, where the next start reads it before it considers anything else.
    try {
      writeRecord(home, { ...record, error: (err as Error).message });
    } catch {
      /* the original failure is the one worth reporting */
    }
    throw err;
  } finally {
    done();
  }
}

/**
 * The building, publishing and complete phases, from a record already durable
 * at `building`. Shared by a fresh start and by a resume that had to discard a
 * partial temporary file and build again.
 */
async function buildAndPublish(
  record: LocalStateRecord,
  opts: OpenOptions,
  tempPath: string,
  target: string,
): Promise<void> {
  await buildStagedFile(tempPath, opts);
  killPoint('staged', opts.env);

  await publish(record, opts, tempPath, target);
}

/** From a staged, verified, fsynced temporary file to a live one. */
async function publish(
  record: LocalStateRecord,
  opts: OpenOptions,
  tempPath: string,
  target: string,
): Promise<void> {
  const { home } = opts;

  // The record says the staged file is complete and publication is intended,
  // and it says so *durably*, before the rename. A crash between the two is
  // what the publishing row of the resume table is for.
  writeRecord(home, { ...record, phase: 'publishing' });
  killPoint('publishing-record', opts.env);

  renameSync(tempPath, target);
  killPoint('renamed', opts.env);
  killPoint('pre-parent-fsync', opts.env);
  fsyncDirectory(home);
  killPoint('published', opts.env);

  await completePhase(record, opts, target);
}

/** Reopen the published file at its own path, verify it, and finish. */
async function completePhase(
  record: LocalStateRecord,
  opts: OpenOptions,
  target: string,
): Promise<void> {
  writeRecord(opts.home, { ...record, phase: 'complete' });
  verifiedLedger(target, record.target, 'the record this migration was started for');
  writeRecord(opts.home, {
    ...record,
    phase: 'complete',
    completedAt: new Date().toISOString(),
  });
  await Promise.resolve();
}

/**
 * Build the temporary file: every ladder step, then the sequence that makes
 * the file self-contained before anything renames it.
 *
 * Renaming a WAL database without checkpointing and closing it first loses
 * committed content — the content is in the `-wal` sidecar, which the rename
 * leaves behind under the old name. Checkpoint TRUNCATE, check the result for
 * zero busy and zero remaining frames, close, reopen without creating, verify
 * the ledger, close, fsync the file and its parent: that is the whole fix, and
 * every step of it is in the specification for that reason.
 */
async function buildStagedFile(tempPath: string, opts: OpenOptions): Promise<void> {
  removeDatabase(tempPath);
  const handle = new Database(tempPath, { create: true });
  // Before the pragmas, because turning WAL on is what creates the `-wal` and
  // `-shm` sidecars and SQLite gives them the main file's mode. Narrow the
  // main file first and the sidecars are born narrow too.
  ownerOnly(tempPath);
  const driver = new BunSqliteDriver(handle);
  const db = new Kysely<LocalStateSchema>({ dialect: new BunSqliteDialect(driver) });
  try {
    applyPragmas(handle);
    ownerOnly(tempPath);

    await applyLadder(db, () => {
      countBatch();
      killPoint('mid-ladder', opts.env);
    });
    await synthesizeBatches(opts);

    const checkpoint = handle
      .query<{ busy: number; log: number; checkpointed: number }, []>(
        'pragma wal_checkpoint(TRUNCATE)',
      )
      .get();
    if (checkpoint === null || checkpoint.busy !== 0 || checkpoint.log !== 0) {
      throw new LocalStateUnavailableError(
        `the staged local-state file ${tempPath} would not checkpoint cleanly: ` +
          `${JSON.stringify(checkpoint)}`,
      );
    }
  } finally {
    await db.destroy();
    handle.close();
  }

  // Reopened without creating, and its ledger verified equal to the ladder,
  // before anything renames it anywhere.
  verifiedLedger(tempPath, LADDER, 'this build');

  // The sidecars are empty by construction after a TRUNCATE checkpoint and a
  // clean close, and the rename moves only the main file — so they are removed
  // here rather than left to be mistaken for content.
  for (const suffix of ['-wal', '-shm']) rmSync(tempPath + suffix, { force: true });
  fsyncFile(tempPath);
  fsyncDirectory(dirname(tempPath));
}

/**
 * The whole-home batching the specification fixes, exercised.
 *
 * "at most 500 rows or one ladder step, whichever is smaller, and takes one
 * timer-phase yield at every batch boundary whether or not anything is
 * waiting". The ladder takes its yield per step in `applyLadder`; this is the
 * row-batch half, and until real rows arrive (`01M21W88E2`'s cutover staging)
 * it runs only under the test seam.
 */
export const WHOLE_HOME_BATCH_ROWS = 500;

async function synthesizeBatches(opts: OpenOptions): Promise<void> {
  const batches = opts.testBatches ?? 0;
  for (let i = 0; i < batches; i += 1) {
    // A batch that costs something: a health request has to arrive *during*
    // one for the boundary to be the thing under test.
    const until = performance.now() + 1;
    while (performance.now() < until) {
      /* the work a real batch would be doing */
    }
    countBatch();
    await yieldToTimerPhase();
  }
}

/**
 * Finish an interrupted migration, or refuse it.
 *
 * The checks come first and in the specification's order, "without opening or
 * creating any database": well formed (already, by parsing), exactly one
 * (already, by the caller), and the recorded target a prefix of this build's
 * ladder. Then the kind- and phase-specific reconciliation, which for kind
 * fresh is by the two files' presence and never by opening the live path.
 */
async function resumeRecord(record: LocalStateRecord, opts: OpenOptions): Promise<void> {
  const { home } = opts;
  const target = localStatePath(home);
  const where = recordPath(home, record.migration);

  // Forward-only (decision 9): a record whose target is not a prefix of this
  // build's ladder was written by a build this one cannot finish for.
  const prefix = LADDER.slice(0, record.target.length);
  if (
    record.target.length > LADDER.length ||
    record.target.some((name, i) => name !== prefix[i])
  ) {
    throw new LocalStateUnavailableError(
      `the unfinished local-state record ${where} targets ${record.target.join(', ') || '(nothing)'}, ` +
        `which is not a prefix of this build's ladder (${LADDER.join(', ')}). Every file is ` +
        'preserved; run the build that started this migration, or recover explicitly',
    );
  }

  if (record.kind === 'upgrade') {
    throw new LocalStateUnavailableError(
      `the unfinished local-state record ${where} is a schema-only upgrade, which this build ` +
        'cannot resume (`01M21W81T4`). Every file is preserved',
    );
  }

  const tempPath = join(home, record.temp ?? tempName(record.migration));
  const liveThere = existsSync(target);
  const tempThere = existsSync(tempPath);

  const done = beginWholeHomeWork(LADDER.length + (opts.testBatches ?? 0));
  try {
    await opts.onMaintenance?.();
    switch (record.phase) {
      case 'building': {
        if (liveThere) {
          // The rename happens only inside publishing, so a live file under a
          // building record was not put there by this migration.
          throw new LocalStateUnavailableError(
            `${target} exists while the local-state record ${where} still says building. The ` +
              'rename that publishes a fresh database happens only in the publishing phase, so ' +
              'this file is foreign state, not a crash. Every file is preserved',
          );
        }
        // "discards the temporary file, whatever its state, and starts
        // building again" — its state is exactly what cannot be trusted.
        removeDatabase(tempPath);
        await buildAndPublish(record, opts, tempPath, target);
        return;
      }
      case 'publishing': {
        if (tempThere && !liveThere) {
          verifiedLedger(tempPath, record.target, 'the record this migration was started for');
          renameSync(tempPath, target);
          fsyncDirectory(home);
          await completePhase(record, opts, target);
          return;
        }
        if (liveThere && !tempThere) {
          verifiedLedger(target, record.target, 'the record this migration was started for');
          fsyncDirectory(home);
          await completePhase(record, opts, target);
          return;
        }
        throw new LocalStateUnavailableError(
          `the local-state record ${where} says publishing, and ` +
            (liveThere
              ? `both ${basename(target)} and ${basename(tempPath)} are present`
              : `neither ${basename(target)} nor ${basename(tempPath)} is present`) +
            '. Which of them is the published database cannot be decided from here. Every file ' +
            'is preserved',
        );
      }
      case 'complete': {
        if (!liveThere) {
          throw new LocalStateUnavailableError(
            `the local-state record ${where} says complete and ${target} is not there. Every ` +
              'file is preserved',
          );
        }
        // "for kind fresh in complete, the live ledger must equal the target."
        await completePhase(record, opts, target);
        return;
      }
      default:
        throw new LocalStateUnavailableError(
          `the local-state record ${where} is in phase ${record.phase}, which this build does ` +
            'not resume. Every file is preserved',
        );
    }
  } catch (err) {
    try {
      writeRecord(home, { ...record, error: (err as Error).message });
    } catch {
      /* the original failure is the one worth reporting */
    }
    throw err;
  } finally {
    done();
  }
}
