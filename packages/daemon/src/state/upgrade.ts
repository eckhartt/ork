import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { fsyncDirectory, fsyncFile, localStatePath, migrationDirPath } from '@ork/core';
import { Kysely } from 'kysely';
import { BunSqliteDialect, BunSqliteDriver } from './driver.js';
import { LocalStateUnavailableError } from './errors.js';
import { killPoint } from './kill.js';
import { type Ladder, applyLadder } from './ladder.js';
import { readLedgerAt } from './ledger.js';
import { countBatch } from './progress.js';
import { type LocalStateRecord, writeRecord } from './record.js';
import type { LocalStateSchema } from './schema.js';
import {
  applyPragmas,
  backupName,
  checkpointTruncate,
  classifyFile,
  integrityProblems,
  openForReading,
  ownerOnly,
  removeDatabase,
  removeSidecars,
  verifiedLedger,
} from './verify.js';

/**
 * The schema-only upgrade: a database written by an older build, brought up to
 * this build's ladder, under maintenance, with a verified backup taken before
 * the first step runs.
 *
 * "Ledger is a strict prefix of the ladder, the empty ledger included →
 * Schema-only upgrade, under maintenance, entered automatically when the home
 * lock is won, with no operator command" (specification `01M21RJYQP`, decision
 * 6). No operator command is the point: the ledger *is* the schema version,
 * and a build that knows steps a database has not had is a build that must
 * apply them before it can serve — but never before it can restore what it
 * started from.
 *
 * Six phases, each made durable in the local-state record before the next
 * begins:
 *
 * | Phase | Written when | Resume means |
 * | --- | --- | --- |
 * | `backing-up` | before anything is copied | discard the partial copy, back up again |
 * | `backed-up` | the copy is complete, verified and hashed | check the hash, then apply what is missing |
 * | `applying` | before the first step runs | re-read the ledger, apply only what is missing |
 * | `applied` | the ledger equals the target | finish verification |
 * | `verified` | integrity checked and the ledger re-read | finish verification, then complete |
 * | `complete` | before the completing work | reopen, verify, mark complete |
 *
 * What it does not do is as fixed as what it does: "This path converts no
 * graph, clears no claim or tether, imports no legacy state, and reseeds no
 * preference; it touches only the local-state file." Nothing in this module
 * opens a Git store, reads a layout document, or writes an application row.
 */

export interface UpgradeOptions {
  home: string;
  ladder: Ladder;
  env: NodeJS.ProcessEnv;
  /** The migration ID this work is recorded under. */
  migration: string;
}

/** Where a migration's backup copy of the database lives. */
export function backupPath(home: string, migration: string): string {
  return join(migrationDirPath(home, migration), backupName());
}

/**
 * Take a database at a strict-prefix ledger all the way to the ladder.
 *
 * `source` is the ledger observed before this began, which is what the record
 * records and what a resume checks the live ledger against.
 */
export async function schemaUpgrade(opts: UpgradeOptions, source: readonly string[]): Promise<void> {
  const migration = opts.migration;
  const record: LocalStateRecord = {
    ork: 'local-state',
    version: 1,
    kind: 'upgrade',
    migration,
    // "Source is the ordered ledger observed before the operation began ...
    // target is the initiating build's ordered ladder; both are immutable for
    // the life of the record."
    source: [...source],
    target: [...opts.ladder.names],
    phase: 'backing-up',
    error: null,
    // The temporary file is the fresh path's; an upgrade works on the live
    // file in place, behind a backup.
    temp: null,
    completedAt: null,
    backup: null,
  };

  // Durable before any live mutation, and before the backup: a crash here
  // leaves a record at backing-up with no backup recorded, which is exactly
  // the state "discards the partial copy and backs up again" reconciles.
  writeRecord(opts.home, record);
  killPoint('upgrade-record', opts.env);

  const backed = await backUp(record, opts);
  await applyAndVerify(backed, opts);
}

/**
 * Finish an interrupted upgrade, from the phase its record records.
 *
 * The record's own checks — well formed, the only unfinished one, its target a
 * prefix of this build's ladder — are the caller's, and happen without opening
 * any database. This is the kind- and phase-specific half: "for kind upgrade,
 * the live ledger read directly must be a progress state of the record (a
 * prefix of the target, extending the source)", and then the phase.
 */
export async function resumeUpgrade(record: LocalStateRecord, opts: UpgradeOptions): Promise<void> {
  switch (record.phase) {
    case 'backing-up': {
      // "backing-up discards the partial copy and backs up again" — a copy
      // that was never recorded as verified is a copy whose completeness
      // nothing on disk vouches for.
      const backed = await backUp(record, opts);
      await applyAndVerify(backed, opts);
      return;
    }
    case 'backed-up':
    case 'applying': {
      // The backup is recorded, so it is the thing that must still be there.
      requireBackupIntact(record, opts);
      // "applying re-reads the ledger and applies only what is missing" — and
      // for backed-up, nothing has been applied yet, which the same re-read
      // discovers without being told.
      await applyAndVerify(record, opts);
      return;
    }
    case 'applied':
    case 'verified': {
      requireBackupIntact(record, opts);
      // "applied or verified finishes verification." Applying is re-entered
      // rather than skipped, because it applies only what is missing and there
      // is nothing missing — one ledger read, and then verification.
      await applyAndVerify(record, opts);
      return;
    }
    case 'complete': {
      requireBackupIntact(record, opts);
      await completeUpgrade(record, opts);
      return;
    }
    default:
      throw new LocalStateUnavailableError(
        `the unfinished local-state record for ${record.migration} is in phase ${record.phase}, ` +
          'which is not a schema-only upgrade phase. Every file is preserved',
      );
  }
}

/**
 * Whether an unfinished upgrade record may be resumed at all — the kind- and
 * phase-specific half of decision 6's resume checks, run before maintenance is
 * entered and before anything is written.
 *
 * The live ledger must be a progress state of the record: a prefix of its
 * target, extending its source.
 *
 * This is what distinguishes "this migration was interrupted" from "something
 * else has happened to this database since". A ledger that has gone backwards
 * from the source, or forwards past the target, or sideways into names the
 * record never mentioned, is not a state this migration could have produced,
 * and finishing it would be guessing.
 */
export function checkUpgradeResumable(record: LocalStateRecord, home: string): void {
  const target = localStatePath(home);

  // An upgrade upgrades something. A record that says one was in flight and a
  // home with no database do not describe the same history.
  if (!existsSync(target)) {
    throw new LocalStateUnavailableError(
      `the unfinished local-state record for ${record.migration} is a schema-only upgrade and ` +
        `${target} is not there. Every file is preserved; recover this home explicitly`,
    );
  }

  let live: string[];
  try {
    const reading = readLedgerAt(target);
    if (reading.rows === null || reading.malformed) {
      throw new LocalStateUnavailableError(
        `${target} holds no readable schema ledger while the local-state record for ` +
          `${record.migration} says a schema-only upgrade is in flight. Every file is preserved`,
      );
    }
    live = reading.rows.map((row) => row.name);
  } catch (err) {
    if (err instanceof LocalStateUnavailableError) throw err;
    throw new LocalStateUnavailableError(
      `${target} could not be read while resuming the local-state record for ` +
        `${record.migration}: ${(err as Error).message}. Every file is preserved`,
    );
  }

  const extendsSource =
    live.length >= record.source.length && record.source.every((name, i) => name === live[i]);
  const prefixOfTarget =
    live.length <= record.target.length && live.every((name, i) => name === record.target[i]);
  if (!extendsSource || !prefixOfTarget) {
    throw new LocalStateUnavailableError(
      `${target} is at ${live.join(', ') || '(nothing)'}, which is not a progress state of the ` +
        `local-state record for ${record.migration} (source ${record.source.join(', ') || '(nothing)'}, ` +
        `target ${record.target.join(', ') || '(nothing)'}): a resumed upgrade must find a ledger ` +
        'that extends its source and is a prefix of its target. Every file is preserved',
    );
  }
}

/**
 * The backup this record names must still be the file it hashed.
 *
 * "an upgrade record whose backup hash no longer matches its file stops in
 * maintenance until explicit recovery". The hash is read from the file alone,
 * with nothing opened: the recovery set has to be intact *before* the next
 * step is allowed to run, and opening it to find out would be one more thing
 * that could change it.
 */
function requireBackupIntact(record: LocalStateRecord, opts: UpgradeOptions): void {
  const backup = record.backup;
  if (backup === null) {
    throw new LocalStateUnavailableError(
      `the local-state record for ${record.migration} says ${record.phase} and names no backup. ` +
        'No step may run against a database with no recovery set. Every file is preserved',
    );
  }
  const path = join(migrationDirPath(opts.home, record.migration), backup.file);
  if (!existsSync(path)) {
    throw new LocalStateUnavailableError(
      `the backup ${path} the local-state record for ${record.migration} names is not there. ` +
        'Every file is preserved',
    );
  }
  const found = hashFile(path);
  if (found !== backup.hash) {
    throw new LocalStateUnavailableError(
      `the backup ${path} no longer matches the hash the local-state record for ` +
        `${record.migration} recorded (${backup.hash}; it is now ${found}). This home stays in ` +
        'maintenance until explicit recovery. Every file is preserved',
    );
  }
}

/**
 * Backing-up: checkpoint the WAL, copy the file into the migration-ID
 * directory, hash it, verify the copy, and record it.
 *
 * The checkpoint is not optional. A copy of a WAL database's main file alone
 * is a copy that is missing everything still in the `-wal` sidecar, which is
 * to say it is a backup of an older database than the one being upgraded.
 */
async function backUp(record: LocalStateRecord, opts: UpgradeOptions): Promise<LocalStateRecord> {
  const { home } = opts;
  const target = localStatePath(home);
  const dir = migrationDirPath(home, record.migration);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const copy = join(dir, backupName());

  // Whatever is there from an interrupted attempt goes: its state is exactly
  // what cannot be trusted.
  removeDatabase(copy);

  // The checkpoint, on the live file, on its own connection, with no pragmas
  // applied — nothing about the database changes before it has been backed up
  // beyond folding its own log into itself.
  const source = new Database(target, { readwrite: true, create: false });
  try {
    checkpointTruncate(source, target);
  } finally {
    source.close();
  }

  copyThrough(target, copy, opts);

  // "the copy's integrity verified and its hash recorded; only now may the
  // first step run". Integrity first, then the hash, so the hash is of the
  // file as it stands after anything the verification itself touched.
  const handle = openForReading(copy);
  let problems: string[];
  try {
    problems = integrityProblems(handle);
  } finally {
    handle.close();
  }
  if (problems.length > 0) {
    throw new LocalStateUnavailableError(
      `the local-state backup ${copy} did not pass an integrity check: ${problems.join('; ')}. ` +
        'Every file is preserved',
    );
  }
  // A read-write fallback open may have left sidecars beside the copy; they
  // are empty by construction after the checkpoint, and leaving them would
  // make the backup look like something it is not.
  removeSidecars(copy);
  ownerOnly(copy);
  fsyncFile(copy);
  fsyncDirectory(dir);

  // The copy is also verified to be the database it claims to be: its ledger
  // is the record's source, because that is what was copied.
  verifiedLedger(copy, record.source, 'the record this migration was started for');

  const backed: LocalStateRecord = {
    ...record,
    phase: 'backed-up',
    backup: { file: backupName(), hash: hashFile(copy) },
  };
  writeRecord(home, backed);
  killPoint('upgrade-backed-up', opts.env);
  return backed;
}

/**
 * Copy one file to another in chunks, with the mid-copy interruption point in
 * the middle of it.
 *
 * A `copyFileSync` would be shorter and would leave nothing for a SIGKILL to
 * land inside: "Interruption during backing-up" has to be able to happen
 * *during* the copy, and leave the partial file the resume then discards.
 */
function copyThrough(from: string, to: string, opts: UpgradeOptions): void {
  const CHUNK = 32 * 1024;
  const src = openSync(from, 'r');
  const dst = openSync(to, 'w', 0o600);
  try {
    const buffer = Buffer.allocUnsafe(CHUNK);
    let chunks = 0;
    for (;;) {
      const read = readSync(src, buffer, 0, CHUNK, null);
      if (read === 0) break;
      let written = 0;
      while (written < read) written += writeSync(dst, buffer, written, read - written);
      chunks += 1;
      // After the first chunk, so the file on disk is genuinely partial for
      // any source larger than one chunk.
      if (chunks === 1) killPoint('upgrade-backing-up', opts.env);
    }
    fsyncSync(dst);
  } finally {
    closeSync(src);
    closeSync(dst);
  }
  if (statSync(to).size !== statSync(from).size) {
    throw new LocalStateUnavailableError(
      `the local-state backup ${to} is ${statSync(to).size} bytes where ${from} is ` +
        `${statSync(from).size}. Every file is preserved`,
    );
  }
}

/** Lowercase-hex SHA-256 of a file's bytes, read and not opened. */
export function hashFile(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Applying, applied, verified and complete, from a record whose backup is
 * recorded and intact.
 *
 * Re-entrant by construction: the migrator applies only what the ledger does
 * not already record, so a resume from `applying` and a resume from `applied`
 * differ only in how much work the same call finds to do.
 */
async function applyAndVerify(record: LocalStateRecord, opts: UpgradeOptions): Promise<void> {
  const { home } = opts;
  const target = localStatePath(home);

  // Only where there is something to apply. A resume from `applied` or
  // `verified` re-enters this function to finish verification, and moving the
  // record's phase *backwards* to say so would be the one thing the phase
  // sequence is supposed to rule out.
  const applying = record.phase !== 'applied' && record.phase !== 'verified';
  if (applying) writeRecord(home, { ...record, phase: 'applying' });

  const handle = new Database(target, { readwrite: true, create: false });
  ownerOnly(target);
  const driver = new BunSqliteDriver(handle);
  const db = new Kysely<LocalStateSchema>({ dialect: new BunSqliteDialect(driver) });
  let problems: string[];
  try {
    applyPragmas(handle);
    ownerOnly(target);

    // "steps applied one at a time as above, the ledger itself recording
    // each" — one step per transaction, each result checked, and one
    // timer-phase yield per step, which is this work's batch boundary.
    await applyLadder(db, opts.ladder, () => {
      countBatch();
      killPoint('upgrade-mid-ladder', opts.env);
    });

    // Self-contained before anything verifies it or reopens it.
    checkpointTruncate(handle, target);
    problems = integrityProblems(handle);
  } finally {
    await db.destroy();
    handle.close();
  }

  // "applied (the ledger equals the ladder)": established by a direct read,
  // not by trusting the migrator's own account of what it did.
  verifiedLedger(target, record.target, 'the record this migration was started for');
  if (applying) writeRecord(home, { ...record, phase: 'applied' });
  killPoint('upgrade-applied', opts.env);

  // "verified (integrity check passed and the ledger re-read)".
  if (problems.length > 0) {
    throw new LocalStateUnavailableError(
      `${target} did not pass an integrity check after its schema-only upgrade: ` +
        `${problems.join('; ')}. Every file is preserved, including the backup this migration took`,
    );
  }
  verifiedLedger(target, record.target, 'the record this migration was started for');
  if (record.phase !== 'verified') writeRecord(home, { ...record, phase: 'verified' });
  killPoint('upgrade-verified', opts.env);

  await completeUpgrade(record, opts);
}

/**
 * Complete: reopen the upgraded file at its own path, verify its ledger once
 * more, and mark the record finished.
 *
 * `complete` is written durably *before* this phase's work, so a crash inside
 * it leaves a record whose phase says complete and which is not; `completedAt`
 * is the terminal marker and null is what makes a record unfinished.
 */
async function completeUpgrade(record: LocalStateRecord, opts: UpgradeOptions): Promise<void> {
  const target = localStatePath(opts.home);
  writeRecord(opts.home, { ...record, phase: 'complete' });
  // Reopened at its own path, and classified rather than assumed: the same
  // reading admission itself will do a moment later.
  const verdict = classifyFile(target, record.target, 'the record this migration was started for');
  if (verdict.kind !== 'current') {
    throw new LocalStateUnavailableError(
      `${target} is at ${verdict.ledger.join(', ') || '(nothing)'} where the local-state record ` +
        `for ${record.migration} targets ${record.target.join(', ') || '(nothing)'}. Every file ` +
        'is preserved',
    );
  }
  writeRecord(opts.home, {
    ...record,
    phase: 'complete',
    completedAt: new Date().toISOString(),
  });
  await Promise.resolve();
}
