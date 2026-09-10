import { Database } from 'bun:sqlite';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fsyncDirectory, fsyncFile, localStatePath } from '@ork/core';
import { Kysely } from 'kysely';
import { BunSqliteDialect, BunSqliteDriver, yieldToTimerPhase } from './driver.js';
import { LocalStateHeldError, LocalStateUnavailableError } from './errors.js';
import { killPoint } from './kill.js';
import { type Ladder, applyLadder, ladderFromEnv } from './ladder.js';
import { beginWholeHomeWork, countBatch } from './progress.js';
import type { LocalStateSchema } from './schema.js';
import {
  MalformedRecordError,
  newMigrationId,
  type LocalStateRecord,
  readRecords,
  recordPath,
  unfinishedRecords,
  writeRecord,
} from './record.js';
import { checkUpgradeResumable, resumeUpgrade, schemaUpgrade } from './upgrade.js';
import {
  applyPragmas,
  checkpointTruncate,
  classifyFile,
  ownerOnly,
  removeDatabase,
  tempName,
  verifiedLedger,
} from './verify.js';

/**
 * Opening local state: classify what is there, finish what was interrupted,
 * build what is missing, upgrade what is behind, and refuse everything else
 * without touching it.
 *
 * The order below is the specification's order and the first matching row
 * wins (`01M21RJYQP`, decision 6). It is an order, not a set of cases: an
 * unfinished record is consulted "before any other row is considered", because
 * a home in the middle of a migration looks, to every later row, like a home
 * with a missing, half-built, or merely old file.
 *
 * Nothing in this module initializes over anything. Every refusal preserves
 * every file it found, and recovery is an explicit operator procedure
 * (decision 9), never something a start does on its own.
 */

export {
  LocalStateHeldError,
  LocalStateUnavailableError,
  SchemaUnsupportedError,
} from './errors.js';
export type { LocalStateHold } from './errors.js';
export { applyPragmas, tempName } from './verify.js';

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
  /**
   * The ladder to bring this home to. Defaults to this build's, plus any
   * synthetic steps `ORK_LOCAL_STATE_TEST_STEPS` names — the seam that makes a
   * multi-step ladder, and therefore a shorter non-empty ledger, expressible
   * while this build ships one step.
   */
  ladder?: Ladder;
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
  const ladder = opts.ladder ?? ladderFromEnv(env);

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
    await finishRecord(unfinished[0]!.record, opts, ladder);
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
    const migration = newMigrationId();
    await wholeHome(opts, migration, ladder.names.length + (opts.testBatches ?? 0), () =>
      freshInitialization(migration, opts, ladder),
    );
    initialized = true;
  } else {
    // A strict prefix — the empty ledger included — is a schema-only upgrade,
    // entered automatically, with no operator command. Every other verdict
    // this reading can reach is a refusal, and `classifyFile` raises it.
    //
    // A resumed record was finished to its *recorded* target above; if this
    // build's ladder extends beyond that, this is where it becomes a separate
    // upgrade with its own record.
    const verdict = classifyFile(target, ladder.names, 'this build');
    if (verdict.kind === 'prefix') {
      const migration = newMigrationId();
      await wholeHome(opts, migration, verdict.missing.length + (opts.testBatches ?? 0), () =>
        schemaUpgrade({ home, ladder, env, migration }, verdict.ledger),
      );
      initialized = true;
    }
  }

  const ledger = verifiedLedger(target, ladder.names, 'this build');
  return { ...openLive(target), ledger, initialized };
}

/**
 * Run whole-home work under maintenance, and turn a *failure* into a home that
 * stays in maintenance rather than a service that exits.
 *
 * The two are decision 2's two rows and they are not the same thing. A
 * classification refusal happens before this — before maintenance is entered,
 * before any record exists — and exits after recording a startup-failure
 * marker. A failure *inside* whole-home work has a durable record to write its
 * reason into, and "maintenance fails or is interrupted → maintenance, across
 * restarts, until explicit recovery" is what happens next: the service stays
 * up so its controls can say what went wrong, and the next start reads the
 * error in the record and holds again rather than trying the same thing twice.
 */
async function wholeHome(
  opts: OpenOptions,
  migration: string,
  total: number,
  work: () => Promise<void>,
): Promise<void> {
  const done = beginWholeHomeWork(total);
  try {
    await opts.onMaintenance?.();
    await work();
  } catch (err) {
    throw heldBy(opts.home, migration, err);
  } finally {
    done();
  }
}

/**
 * Write the failure into the record that was in flight, and raise the hold
 * that names it.
 *
 * Where there is no record on disk — a failure before the first durable write
 * — there is nothing for a later start to read and nothing to hold on to, so
 * the original refusal stands and the service exits with it.
 */
function heldBy(home: string, migration: string, err: unknown): Error {
  if (err instanceof LocalStateHeldError) return err;
  let current: LocalStateRecord | undefined;
  try {
    current = readRecords(home).find((r) => r.record.migration === migration)?.record;
  } catch {
    /* an unreadable record cannot be the one being held on */
  }
  if (current === undefined) return err as Error;
  const message = (err as Error).message;
  try {
    writeRecord(home, { ...current, error: message });
  } catch {
    /* the original failure is the one worth reporting */
  }
  return new LocalStateHeldError({
    kind: current.kind,
    migration,
    phase: current.phase,
    error: message,
  });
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
 * Fresh initialization: no file, so nothing to back up and nothing to lose —
 * but everything to be careful about, because the one thing that must never
 * happen is a half-built file appearing at the target's name.
 *
 * The rename is the publication, and it happens only inside the publishing
 * phase. That is what makes "a live file present while the record still says
 * building" foreign state rather than a crash state.
 */
async function freshInitialization(
  migration: string,
  opts: OpenOptions,
  ladder: Ladder,
): Promise<void> {
  const { home } = opts;
  const target = localStatePath(home);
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
    target: [...ladder.names],
    phase: 'building',
    error: null,
    temp,
    completedAt: null,
    backup: null,
  };

  writeRecord(home, record);
  killPoint('initial-record', opts.env);
  await buildAndPublish(record, opts, ladder, tempPath, target);
}

/**
 * The building, publishing and complete phases, from a record already durable
 * at `building`. Shared by a fresh start and by a resume that had to discard a
 * partial temporary file and build again.
 */
async function buildAndPublish(
  record: LocalStateRecord,
  opts: OpenOptions,
  ladder: Ladder,
  tempPath: string,
  target: string,
): Promise<void> {
  await buildStagedFile(tempPath, opts, ladder);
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
async function buildStagedFile(tempPath: string, opts: OpenOptions, ladder: Ladder): Promise<void> {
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

    await applyLadder(db, ladder, () => {
      countBatch();
      killPoint('mid-ladder', opts.env);
    });
    await synthesizeBatches(opts);

    checkpointTruncate(handle, tempPath);
  } finally {
    await db.destroy();
    handle.close();
  }

  // Reopened without creating, and its ledger verified equal to the ladder,
  // before anything renames it anywhere.
  verifiedLedger(tempPath, ladder.names, 'this build');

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
 * ladder. Then a *failed* record is held rather than retried, and only then
 * the kind- and phase-specific reconciliation.
 */
async function finishRecord(
  record: LocalStateRecord,
  opts: OpenOptions,
  ladder: Ladder,
): Promise<void> {
  const { home } = opts;
  const where = recordPath(home, record.migration);

  // Forward-only (decision 9): a record whose target is not a prefix of this
  // build's ladder was written by a build this one cannot finish for.
  const prefix = ladder.names.slice(0, record.target.length);
  if (
    record.target.length > ladder.names.length ||
    record.target.some((name, i) => name !== prefix[i])
  ) {
    throw new LocalStateUnavailableError(
      `the unfinished local-state record ${where} targets ${record.target.join(', ') || '(nothing)'}, ` +
        `which is not a prefix of this build's ladder (${ladder.names.join(', ')}). Every file is ` +
        'preserved; run the build that started this migration, or recover explicitly',
    );
  }

  // A record carrying an error stopped because something *failed*, not because
  // something died: "a *failed* step of either still stays here", in
  // maintenance, until explicit recovery. A crash writes nothing on its way
  // out, so an interrupted record has no error and resumes below; retrying a
  // failed one automatically is the thing that must not happen.
  if (record.error !== null) {
    await opts.onMaintenance?.();
    throw new LocalStateHeldError(
      {
        kind: record.kind,
        migration: record.migration,
        phase: record.phase,
        error: record.error,
      },
      where,
    );
  }

  // The kind- and phase-specific check, still before maintenance and before
  // anything is written: "for kind upgrade, the live ledger read directly must
  // be a progress state of the record (a prefix of the target, extending the
  // source)". A record that fails it refuses and every file is preserved; the
  // fresh path's equivalent is file presence, and lives in `resumeFresh`.
  if (record.kind === 'upgrade') checkUpgradeResumable(record, home);

  // The recorded target, not this build's ladder: "A compatible record is
  // finished to its recorded target first; if this build's ladder then extends
  // beyond it, that is classified afterwards as a separate schema-only upgrade
  // with its own record."
  const recorded: Ladder = {
    names: record.target,
    steps: Object.fromEntries(record.target.map((name) => [name, ladder.steps[name]!])),
  };

  await wholeHome(opts, record.migration, record.target.length + (opts.testBatches ?? 0), async () => {
    if (record.kind === 'upgrade') {
      await resumeUpgrade(record, {
        home,
        ladder: recorded,
        env: opts.env ?? process.env,
        migration: record.migration,
      });
      return;
    }
    await resumeFresh(record, opts, recorded);
  });
}

/** The fresh path's reconciliation: by the recorded phase and file presence. */
async function resumeFresh(
  record: LocalStateRecord,
  opts: OpenOptions,
  ladder: Ladder,
): Promise<void> {
  const { home } = opts;
  const target = localStatePath(home);
  const where = recordPath(home, record.migration);
  const tempPath = join(home, record.temp ?? tempName(record.migration));
  const liveThere = existsSync(target);
  const tempThere = existsSync(tempPath);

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
      await buildAndPublish(record, opts, ladder, tempPath, target);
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
        `the local-state record ${where} is in phase ${record.phase}, which is not a fresh ` +
          'initialization phase. Every file is preserved',
      );
  }
}
