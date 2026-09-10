/**
 * The whole-home cutover's own record: the document that says how far the
 * initial batch got, and what it is holding open while it gets there.
 *
 * Decision 9 gives a cutover three durable documents and they are three
 * because they answer three different questions:
 *
 * - the **maintenance fence** (`fence.ts`), one per repository, is what denies
 *   ordinary admission to that repository — a file, checked under its lock;
 * - the **migration journal** (`migrationJournal.ts`), one per batch, is the
 *   per-repository checkpoint trail an operator reads when the database will
 *   not open;
 * - and **this**, one per initial batch, is the whole-home part of the same
 *   story: the phase the home is in, what preparation found, what the seed
 *   decided, and which managed entry points are currently switched to
 *   maintenance refusal and therefore have to be switched back.
 *
 * The last of those is the reason it cannot be folded into the journal. A
 * cutover that dies at `staged` has moved the CLI shim aside and stood
 * responders up on retired endpoints; nothing else on disk records that it
 * did, and a resume that did not know would leave a home whose `ork` command
 * refuses forever.
 *
 * Written durably before the phase it records is entered — the same
 * temp/fsync/rename/fsync-parent sequence every other record here uses — and
 * parsed strictly, because a record this build cannot read is a home it must
 * refuse to resume rather than one it guesses at.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeDurableDocument } from './service.js';
import type { GlobalPreferences } from './viewState.js';

export const CUTOVER_RECORD_FILE = 'cutover.json';

/**
 * The phases of the initial batch, in order.
 *
 * They are decision 9's ordered checkpoints, minus the two that are
 * per-repository: `backed up` and `graph converted` belong to one
 * repository's conversion and are recorded in its fence and its journal
 * entry. What is left is what is true of the *home*.
 *
 * `failed` is not a phase the cutover moves through; it is where one stops.
 * "Any unexpected head, dirty worktree, changed identity, or unrecognized
 * partial state stops for explicit recovery" — a stopped cutover keeps its
 * files, keeps its fences, and keeps the home in maintenance until an
 * operator says otherwise.
 */
export const CUTOVER_PHASES = ['prepared', 'staged', 'published', 'ready'] as const;
export type CutoverPhase = (typeof CUTOVER_PHASES)[number];

/** How far a cutover got, plus the one state that is not progress. */
export type CutoverState = CutoverPhase | 'failed';

/** A declared repository, as preparation resolved it. */
export interface DeclaredRepository {
  /** The path the operator or the legacy recents named. */
  declared: string;
  /** The canonical common directory, where preparation could resolve one. */
  commonDir: string | null;
  /** The checkout that resolved to it. */
  checkout: string | null;
  /** A repository preparation could resolve and open; false is unavailable. */
  available: boolean;
  /** Why it is unavailable, where it is. */
  reason: string | null;
  /** Its position in the legacy recents list, or null where it named none. */
  recentsOrder: number | null;
  /** ISO 8601 last-opened time from the legacy recents, where there was one. */
  lastOpened: string | null;
  /** The display name to register it under. */
  displayName: string;
}

/** A managed launch entry point switched to maintenance refusal. */
export interface RetiredEntryPoint {
  /** The path that now holds a refusal. */
  path: string;
  /** Where its original bytes are kept, under the migration directory. */
  saved: string;
  /** The mode the original carried, so restoring puts it back. */
  mode: number;
}

/** A legacy source, as preparation read it. */
export interface SourceRecord {
  path: string;
  state: 'absent' | 'malformed' | 'present';
  /** Why it is malformed, or the note that records an absence. */
  note: string | null;
}

export interface CutoverRecord {
  ork: 'cutover';
  version: 1;
  /** The migration ID: names the directory under `<home>/migrations/`. */
  migration: string;
  /** The canonical Ork home this cutover owns. */
  home: string;
  startedAt: string;
  updatedAt: string;
  state: CutoverState;
  /** Why it stopped, where it stopped. */
  error: string | null;
  /** Every repository the operator declared, available or not. */
  repositories: DeclaredRepository[];
  /** The legacy sources, and whether each was there. */
  sources: {
    recents: SourceRecord;
    tabExport: SourceRecord;
  };
  /** Managed entry points currently answering with maintenance refusal. */
  retiredEntryPoints: RetiredEntryPoint[];
  /** Old endpoints currently carrying an upgrade-required responder. */
  legacyEndpoints: string[];
  /** The one-time seed, once staging has decided it. */
  seed: { source: string | null; why: string; preferences: GlobalPreferences } | null;
  /** True once the publication transaction has committed. */
  published: boolean;
  /**
   * The phase this cutover had reached when it stopped for explicit recovery.
   *
   * `state` becomes `failed` at a recovery stop, and a state that replaced the
   * phase would throw away the one fact a resume needs: how far it got. So the
   * phase moves here and `ork migrate resume` puts it back — which is the
   * command that clears a `failed` record, and the reason a failed cutover is
   * no longer a home nothing can finish.
   */
  stoppedAt?: CutoverPhase | null;
}

export function cutoverRecordPath(migrationDir: string): string {
  return join(migrationDir, CUTOVER_RECORD_FILE);
}

/**
 * Read a cutover record, or null.
 *
 * Null covers absence and every shape this build does not recognize alike,
 * because the caller's next question is the same for both: is there an
 * interrupted cutover here that I am the owner of? A document that is not one
 * is not one, and the files beside it are preserved either way.
 */
export function readCutoverRecord(migrationDir: string): CutoverRecord | null {
  let text: string;
  try {
    text = readFileSync(cutoverRecordPath(migrationDir), 'utf8');
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const doc = value as Record<string, unknown> | null;
  if (doc === null || doc.ork !== 'cutover' || doc.version !== 1) return null;
  if (typeof doc.migration !== 'string' || typeof doc.home !== 'string') return null;
  if (typeof doc.state !== 'string') return null;
  if (!Array.isArray(doc.repositories)) return null;
  return doc as unknown as CutoverRecord;
}

/** Write the record durably: on disk before the phase it records begins. */
export function writeCutoverRecord(migrationDir: string, record: CutoverRecord): void {
  writeDurableDocument(
    cutoverRecordPath(migrationDir),
    JSON.stringify({ ...record, updatedAt: new Date().toISOString() }, null, 2) + '\n',
  );
}

/**
 * Move the record on, durably, and answer with it as it now stands.
 *
 * The same merge-and-write shape as the journal's `checkpoint`, and for the
 * same reason: a phase write for one part of the cutover must not be the
 * thing that forgets what another part recorded.
 */
export function checkpointCutover(
  migrationDir: string,
  record: CutoverRecord,
  patch: Partial<CutoverRecord>,
): CutoverRecord {
  const next: CutoverRecord = { ...record, ...patch, updatedAt: new Date().toISOString() };
  writeCutoverRecord(migrationDir, next);
  return next;
}

/**
 * Every cutover record under this home, newest directory first.
 *
 * The home's `migrations/` directory holds a directory per migration — one
 * per schema upgrade, one per repository import, one for the cutover — so
 * finding an interrupted cutover means reading the records, not guessing from
 * directory names. A home that has never been cut over has none.
 */
export function findCutovers(
  migrationsRoot: string,
  dirs: readonly string[],
): { dir: string; record: CutoverRecord }[] {
  const found: { dir: string; record: CutoverRecord }[] = [];
  for (const name of [...dirs].sort().reverse()) {
    const dir = join(migrationsRoot, name);
    const record = readCutoverRecord(dir);
    if (record !== null) found.push({ dir, record });
  }
  return found;
}

/**
 * The cutover that is still in play, if there is one.
 *
 * `ready` is the only finished state. A cutover that stopped for explicit
 * recovery is emphatically *not* history: decision 2's table says
 * "maintenance fails or is interrupted → maintenance, **across restarts,
 * until explicit recovery**", so a `failed` record keeps its home in
 * maintenance exactly as an interrupted one does. It was history in the first
 * draft of this file, and the consequence was a home that came back ready
 * with every repository still fenced, its imports unpublished, and no command
 * that could finish or undo any of it.
 *
 * What separates the two now is not whether the home waits, but what may move
 * it on: an interrupted cutover resumes on its own when the operation runs
 * again, while a `failed` one resumes only when an operator says so by name
 * (`ork migrate resume <id>`).
 */
export function unfinishedCutover(
  cutovers: readonly { dir: string; record: CutoverRecord }[],
): { dir: string; record: CutoverRecord } | null {
  return cutovers.find(({ record }) => record.state !== 'ready') ?? null;
}
