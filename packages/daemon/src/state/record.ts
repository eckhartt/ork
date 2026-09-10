import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { migrationDirPath, migrationsRoot, writeDurableDocument } from '@ork/core';

/**
 * The local-state record: the small external document that says a local-state
 * migration is in flight, what it is doing, and how far it got.
 *
 * It is not the cutover journal of decision 9 and it is not in the database —
 * it is a file, because the whole point is being readable when the database
 * cannot be opened, and durable when the process that was writing it has been
 * killed. It "is written durably before any live mutation and consulted before
 * every other row, so a crash after the last step but before verification
 * resumes verification rather than admitting ready" (specification
 * `01M21RJYQP`, decision 6).
 *
 * One document per migration, under `<home>/migrations/<migration id>/`,
 * outside `versions/` so a binary upgrade cannot take it away.
 */

export const RECORD_FILE = 'local-state.json';

/** What a local-state migration is: building a fresh file, or upgrading one. */
export type RecordKind = 'fresh' | 'upgrade';

/**
 * The phases of a fresh initialization, each made durable before the next
 * begins. A schema-only upgrade's phases (backing-up, backed-up, applying,
 * applied, verified) arrive with `01M21W81T4`; they are spelled here so a
 * record written by that build parses in this one rather than reading as
 * malformed.
 */
export const FRESH_PHASES = ['building', 'publishing', 'complete'] as const;
export const UPGRADE_PHASES = [
  'backing-up',
  'backed-up',
  'applying',
  'applied',
  'verified',
  'complete',
] as const;

export type FreshPhase = (typeof FRESH_PHASES)[number];
export type RecordPhase = FreshPhase | (typeof UPGRADE_PHASES)[number];

export interface LocalStateRecord {
  ork: 'local-state';
  /** Record format, so a future shape is refused rather than misread. */
  version: 1;
  kind: RecordKind;
  /** The migration ID, which is also the directory this document sits in. */
  migration: string;
  /**
   * The ordered ledger observed before the operation began — the empty
   * sequence for kind fresh — and the initiating build's ordered ladder.
   * Both immutable for the life of the record.
   */
  source: string[];
  target: string[];
  phase: RecordPhase;
  /** Why it stopped, where it stopped. Null while it is still going. */
  error: string | null;
  /**
   * The temporary file's name, for kind fresh. A bare basename: the file sits
   * beside the target in Ork home, and a record naming an absolute path would
   * survive a home being moved and point at the wrong file.
   */
  temp: string | null;
  /**
   * When the record stopped being unfinished. Null is what makes a record
   * *unfinished*, and the phase alone cannot: `complete` is written durably
   * *before* the complete phase's work, so a crash inside that phase leaves a
   * record whose phase says complete and which is not.
   */
  completedAt: string | null;
  /** The backup identity and hash, for kind upgrade only (`01M21W81T4`). */
  backup: { file: string; hash: string } | null;
}

/** A record file that is present and does not parse as one. */
export class MalformedRecordError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`the local-state record ${path} is malformed: ${reason}`);
    this.name = 'MalformedRecordError';
  }
}

export function parseRecord(text: string, path: string): LocalStateRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new MalformedRecordError(path, (err as Error).message);
  }
  if (raw === null || typeof raw !== 'object') {
    throw new MalformedRecordError(path, 'it is not an object');
  }
  const doc = raw as Record<string, unknown>;
  if (doc.ork !== 'local-state') throw new MalformedRecordError(path, "'ork' is not 'local-state'");
  if (doc.version !== 1) throw new MalformedRecordError(path, `version ${String(doc.version)} is not 1`);
  if (doc.kind !== 'fresh' && doc.kind !== 'upgrade') {
    throw new MalformedRecordError(path, `kind ${String(doc.kind)} is neither fresh nor upgrade`);
  }
  if (typeof doc.migration !== 'string' || doc.migration === '') {
    throw new MalformedRecordError(path, 'it names no migration');
  }
  const source = stringList(doc.source, 'source', path);
  const target = stringList(doc.target, 'target', path);
  const phases: readonly string[] = doc.kind === 'fresh' ? FRESH_PHASES : UPGRADE_PHASES;
  if (typeof doc.phase !== 'string' || !phases.includes(doc.phase)) {
    throw new MalformedRecordError(path, `phase ${String(doc.phase)} is not a ${doc.kind} phase`);
  }
  const temp = doc.temp === null || doc.temp === undefined ? null : String(doc.temp);
  if (temp !== null && temp !== basename(temp)) {
    throw new MalformedRecordError(path, `temp ${temp} is a path rather than a name`);
  }
  if (doc.kind === 'fresh' && temp === null) {
    throw new MalformedRecordError(path, 'a fresh record names no temporary file');
  }
  return {
    ork: 'local-state',
    version: 1,
    kind: doc.kind,
    migration: doc.migration,
    source,
    target,
    phase: doc.phase as RecordPhase,
    error: doc.error === null || doc.error === undefined ? null : String(doc.error),
    temp,
    completedAt:
      doc.completedAt === null || doc.completedAt === undefined ? null : String(doc.completedAt),
    backup: parseBackup(doc.backup, path),
  };
}

function stringList(value: unknown, field: string, path: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new MalformedRecordError(path, `${field} is not a list of step names`);
  }
  return value as string[];
}

function parseBackup(value: unknown, path: string): LocalStateRecord['backup'] {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object') throw new MalformedRecordError(path, 'backup is not an object');
  const doc = value as Record<string, unknown>;
  if (typeof doc.file !== 'string' || typeof doc.hash !== 'string') {
    throw new MalformedRecordError(path, 'backup names no file and hash');
  }
  return { file: doc.file, hash: doc.hash };
}

export function recordPath(home: string, migration: string): string {
  return join(migrationDirPath(home, migration), RECORD_FILE);
}

/**
 * Write the record where a crash leaves the old phase or the new one, never
 * half of either — and return before the caller does anything the record is
 * meant to explain.
 */
export function writeRecord(home: string, record: LocalStateRecord): void {
  const dir = migrationDirPath(home, record.migration);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeDurableDocument(join(dir, RECORD_FILE), JSON.stringify(record, null, 2) + '\n');
}

/** Every record under this home, with the path each was read from. */
export function readRecords(home: string): { path: string; record: LocalStateRecord }[] {
  const root = migrationsRoot(home);
  if (!existsSync(root)) return [];
  const found: { path: string; record: LocalStateRecord }[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name, RECORD_FILE);
    if (!existsSync(path)) continue;
    // A record that does not parse is not skipped: it is exactly the thing the
    // caller must refuse over, and swallowing it here would let a fresh
    // initialization run over a home in the middle of a migration.
    found.push({ path, record: parseRecord(readFileSync(path, 'utf8'), path) });
  }
  return found;
}

/** The records that have not finished. Emptiness is the ordinary case. */
export function unfinishedRecords(home: string): { path: string; record: LocalStateRecord }[] {
  return readRecords(home).filter((r) => r.record.completedAt === null);
}

/** A fresh migration ID: sortable by time, and unique without coordination. */
export function newMigrationId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${Math.random().toString(16).slice(2, 10)}`;
}
