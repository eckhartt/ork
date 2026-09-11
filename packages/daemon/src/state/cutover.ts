import type { Kysely } from 'kysely';
import { randomBytes } from 'node:crypto';
import {
  type GlobalPreferences,
  type GraphPresentation,
  type LegacyRecent,
  type OpenEntry,
  type TabSnapshot,
} from '@ork/core';

import { StateReferenceError } from './errors.js';
import { recordJournalEntry, type JournalEntry } from './journal.js';
import { APPLICATION_STATE_ID, AVAILABLE, type LocalStateSchema } from './schema.js';

/**
 * The initial cutover's local-state half: staging the legacy imports, and the
 * one transaction that publishes them.
 *
 * Two moments and nothing between them (specification `01M21RJYQP`, decision
 * 9):
 *
 * - **Staged.** "Parse and validate local-state imports into staging SQLite
 *   rows." Every import lands here first, keyed by the canonical common
 *   directory, before any graph is converted — because the conversion is what
 *   destroys the sources these were parsed from.
 * - **Published.** "Commit staged registrations, views, open state and
 *   migration result heads atomically in SQLite." One transaction: the
 *   registrations move from the `staged` import phase to `published`, the view
 *   rows appear, the unresolved legacy recents appear, the application state
 *   gets its open list, its selection, the seeded preferences and the
 *   seed-completed flag, and the journal rows get their result heads. If any
 *   of it fails, none of it happened and the staging rows are still there.
 *
 * The seed flag is what makes "once" durable. `global_seed_completed` was
 * built by the arrangement ticket (`01M21W86W9`) with nothing writing it, and
 * this is its writer: publication sets it, and `stageSeed` refuses to stage a
 * seed against a home that already carries it. "Later imports never reseed."
 */

type Db = Kysely<LocalStateSchema>;

/** Which import a staging row is. */
export type StagingKind = 'preferences' | 'repository' | 'legacy-recent' | 'open-list';

/** One repository's imported presentation and tabs, keyed by common directory. */
export interface StagedRepository {
  commonDir: string;
  checkout: string;
  displayName: string;
  presentation: GraphPresentation;
  /** The tabs an export supplied, or the one root tab that stands in for them. */
  tabs: TabSnapshot;
  /** True where the tabs came from an export rather than from the fallback. */
  exported: boolean;
}

/** One recent that could not be resolved: a record, never a registration. */
export interface StagedLegacyRecent extends LegacyRecent {
  /**
   * View data imported for a repository nothing could resolve.
   *
   * "Unresolved legacy recents ... [may hold] any quarantined imported view
   * data", and quarantined is the operative word: it stays with this record
   * and "quarantined views remain with the unresolved record and are not
   * automatically adopted into the new registration" when an explicit Open
   * later resolves the path.
   */
  quarantinedView: unknown | null;
}

/** The open list and the selection, as staging decided them. */
export interface StagedOpenList {
  /** Tagged entries whose registration half is a *common directory* until publication. */
  entries: { kind: 'registration' | 'legacy-recent'; key: string }[];
  /** The entry to select, by the same key, or null. */
  selected: { kind: 'registration' | 'legacy-recent'; key: string } | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function stagingId(migration: string, kind: StagingKind, key: string): string {
  return `${migration}:${kind}:${key}`;
}

async function putStagingRow(
  db: Db,
  migration: string,
  kind: StagingKind,
  key: string,
  ordinal: number,
  payload: unknown,
): Promise<void> {
  const row: LocalStateSchema['cutover_staging'] = {
    id: stagingId(migration, kind, key),
    migration_id: migration,
    kind,
    key,
    ordinal,
    payload: JSON.stringify(payload),
    created_at: nowIso(),
  };
  await db
    .insertInto('cutover_staging')
    .values(row)
    .onConflict((conflict) => conflict.column('id').doUpdateSet(row))
    .execute();
}

async function stagingRows(
  db: Db,
  migration: string,
  kind: StagingKind,
): Promise<LocalStateSchema['cutover_staging'][]> {
  return db
    .selectFrom('cutover_staging')
    .selectAll()
    .where('migration_id', '=', migration)
    .where('kind', '=', kind)
    .orderBy('ordinal', 'asc')
    .execute();
}

function payloadOf<T>(row: LocalStateSchema['cutover_staging']): T {
  return JSON.parse(row.payload) as T;
}

// ── staging ─────────────────────────────────────────────────────────────

/**
 * Stage the one-time seed, or refuse because it has already happened.
 *
 * "Seed global pane settings once ... and mark the seed complete so later
 * imports never reseed." The flag is read here rather than only checked at
 * publication because a second cutover against a seeded home should stop
 * before it converts anything, not after.
 */
export async function stageSeed(
  db: Db,
  migration: string,
  preferences: GlobalPreferences,
): Promise<void> {
  const row = await db
    .selectFrom('application_state')
    .select('global_seed_completed')
    .where('id', '=', APPLICATION_STATE_ID)
    .executeTakeFirst();
  if (row !== undefined && row.global_seed_completed !== 0) {
    throw new StateReferenceError(
      "this home's global pane settings were already seeded by an earlier import, and the seed " +
        'happens once. a later import brings its own repositories in without reseeding the ' +
        'window arrangement',
    );
  }
  await putStagingRow(db, migration, 'preferences', '', 0, preferences);
}

/** Has the one-time seed already run on this home? */
export async function seedCompleted(db: Db): Promise<boolean> {
  const row = await db
    .selectFrom('application_state')
    .select('global_seed_completed')
    .where('id', '=', APPLICATION_STATE_ID)
    .executeTakeFirst();
  return row !== undefined && row.global_seed_completed !== 0;
}

/** Stage one repository's imported presentation and tabs. */
export async function stageRepository(
  db: Db,
  migration: string,
  ordinal: number,
  staged: StagedRepository,
): Promise<void> {
  await putStagingRow(db, migration, 'repository', staged.commonDir, ordinal, staged);
}

/** Stage one unresolved legacy recent. */
export async function stageLegacyRecent(
  db: Db,
  migration: string,
  ordinal: number,
  recent: StagedLegacyRecent,
): Promise<void> {
  await putStagingRow(db, migration, 'legacy-recent', recent.path, ordinal, recent);
}

/** Stage the open list and the selection. */
export async function stageOpenList(
  db: Db,
  migration: string,
  list: StagedOpenList,
): Promise<void> {
  await putStagingRow(db, migration, 'open-list', '', 0, list);
}

/** Everything staged for one migration, read back in order. */
export async function readStaging(
  db: Db,
  migration: string,
): Promise<{
  preferences: GlobalPreferences | null;
  repositories: StagedRepository[];
  legacyRecents: StagedLegacyRecent[];
  openList: StagedOpenList | null;
}> {
  const [prefs, repos, recents, open] = await Promise.all([
    stagingRows(db, migration, 'preferences'),
    stagingRows(db, migration, 'repository'),
    stagingRows(db, migration, 'legacy-recent'),
    stagingRows(db, migration, 'open-list'),
  ]);
  return {
    preferences: prefs.length === 0 ? null : payloadOf<GlobalPreferences>(prefs[0]!),
    repositories: repos.map((row) => payloadOf<StagedRepository>(row)),
    legacyRecents: recents.map((row) => payloadOf<StagedLegacyRecent>(row)),
    openList: open.length === 0 ? null : payloadOf<StagedOpenList>(open[0]!),
  };
}

// ── publication ─────────────────────────────────────────────────────────

/** What publication needs beyond the staging rows: the conversions' results. */
export interface CutoverPublication {
  migration: string;
  /** One journal entry per converted repository, with its result head. */
  journal: readonly JournalEntry[];
}

/** What publication did, for the report and for the record. */
export interface PublishedCutover {
  registrations: number;
  views: number;
  legacyRecents: number;
  open: number;
  selected: OpenEntry | null;
  preferences: GlobalPreferences;
}

/**
 * Commit the whole batch: registrations, views, open state and result heads,
 * in one transaction.
 *
 * "Mark the target batch ready only when every available declared repository
 * succeeds" is the caller's rule — it decides which repositories reached
 * publication and hands their journal entries here. What this owes is
 * atomicity: either every staged import lands and the seed is marked
 * complete, or none of it does and the staging rows are still there for the
 * resume.
 *
 * The join from a staged common directory to a registration happens here,
 * inside the transaction, against the live registration rows. A staged
 * repository with no live registration is a repository whose conversion did
 * not finish, and it is refused rather than published half-way — the whole
 * batch is one commit.
 */
export async function publishCutover(
  db: Db,
  input: CutoverPublication,
): Promise<PublishedCutover> {
  return db.transaction().execute(async (tx) => {
    const staged = await readStaging(tx, input.migration);

    // Every live registration this home has, by common directory: the join
    // key staging deliberately used instead of an ID that did not exist yet.
    const live = await tx
      .selectFrom('registrations')
      .select(['id', 'common_dir'])
      .where('availability', '=', AVAILABLE)
      .execute();
    const byDirectory = new Map(live.map((row) => [row.common_dir, row.id]));

    // 1. The registrations move out of the staged import phase. They were
    //    inserted when each repository was opened for its conversion; what
    //    makes them *published* is this transaction and nothing earlier.
    const registrations: string[] = [];
    for (const repository of staged.repositories) {
      const id = byDirectory.get(repository.commonDir);
      if (id === undefined) {
        throw new StateReferenceError(
          `${repository.commonDir} was staged for import and this home has no live registration ` +
            'for it. the batch publishes together or not at all',
        );
      }
      registrations.push(id);
      await tx
        .updateTable('registrations')
        .set({ import_phase: 'published', display_name: repository.displayName })
        .where('id', '=', id)
        .execute();
    }

    // 2. The view rows: one per registration, its tabs and its presentation.
    let views = 0;
    for (const [index, repository] of staged.repositories.entries()) {
      const id = registrations[index]!;
      const values: LocalStateSchema['repository_views'] = {
        registration_id: id,
        tab_snapshot: JSON.stringify(repository.tabs),
        tab_snapshot_quarantine: null,
        presentation: JSON.stringify(repository.presentation),
        updated_at: nowIso(),
      };
      await tx
        .insertInto('repository_views')
        .values(values)
        .onConflict((conflict) => conflict.column('registration_id').doUpdateSet(values))
        .execute();
      views += 1;
    }

    // 3. The unresolved legacy recents. "No common directory, fingerprint, or
    //    availability columns; never referenced by a handle or a tether" —
    //    the missing columns are the mechanism, so there is nothing to write
    //    here that could be mistaken for a verified repository.
    const recentIds = new Map<string, string>();
    for (const recent of staged.legacyRecents) {
      const id = randomBytes(16).toString('hex');
      recentIds.set(recent.path, id);
      await tx
        .insertInto('legacy_recents')
        .values({
          id,
          checkout_path: recent.path,
          display_name: recent.name,
          recorded_order: recent.order,
          recorded_at: recent.lastOpened,
          quarantined_view:
            recent.quarantinedView === null ? null : JSON.stringify(recent.quarantinedView),
        })
        .execute();
    }

    // 4. The application state: the open list, the selection, the seeded
    //    preferences and the flag that says the seed happened.
    const resolveEntry = (entry: {
      kind: 'registration' | 'legacy-recent';
      key: string;
    }): OpenEntry => {
      const id =
        entry.kind === 'registration' ? byDirectory.get(entry.key) : recentIds.get(entry.key);
      if (id === undefined) {
        throw new StateReferenceError(
          `the imported open list names ${entry.kind} ${entry.key}, which this publication did ` +
            'not create',
        );
      }
      return { kind: entry.kind, id };
    };

    const entries = (staged.openList?.entries ?? []).map(resolveEntry);
    const selected =
      staged.openList?.selected === null || staged.openList?.selected === undefined
        ? null
        : resolveEntry(staged.openList.selected);
    if (selected !== null && !entries.some((e) => e.kind === selected.kind && e.id === selected.id)) {
      throw new StateReferenceError(
        'the imported selection is not in the imported open list; open and selected move together',
      );
    }

    const preferences = staged.preferences;
    if (preferences === null) {
      throw new StateReferenceError(
        'nothing was staged for the global pane settings. the seed is decided at staging, even ' +
          'when what it decides is the defaults',
      );
    }
    const existing = await tx
      .selectFrom('application_state')
      .selectAll()
      .where('id', '=', APPLICATION_STATE_ID)
      .executeTakeFirst();
    const values: LocalStateSchema['application_state'] = {
      id: APPLICATION_STATE_ID,
      open_entries: JSON.stringify(entries),
      selected_kind: selected === null ? null : selected.kind,
      selected_id: selected === null ? null : selected.id,
      preferences: JSON.stringify(preferences),
      // The seed, marked complete in the same commit that applies it. A flag
      // set before the preferences landed would be a home that never got its
      // arrangement and can never be given one.
      global_seed_completed: 1,
      updated_at: nowIso(),
    };
    if (existing === undefined) await tx.insertInto('application_state').values(values).execute();
    else {
      await tx
        .updateTable('application_state')
        .set(values)
        .where('id', '=', APPLICATION_STATE_ID)
        .execute();
    }

    // 5. The result heads, in the same commit. Each conversion already wrote
    //    its own row when it published — this rewrites them here so that the
    //    batch's atomicity covers "registration/views/open state and
    //    migration result heads" as one thing, which is how decision 9 words
    //    it.
    for (const entry of input.journal) await recordJournalEntry(tx, entry);

    // 6. And the staging rows go. They held imports that existed nowhere else
    //    on disk; once the tables they were destined for hold them, keeping a
    //    second copy would be keeping a second authority.
    await tx.deleteFrom('cutover_staging').where('migration_id', '=', input.migration).execute();

    return {
      registrations: registrations.length,
      views,
      legacyRecents: recentIds.size,
      open: entries.length,
      selected,
      preferences,
    };
  });
}

/**
 * Mark one repository's registration as staged for this import.
 *
 * `import_phase` was built by step `0001` with nothing setting it. This is its
 * writer: `staged` while the batch is in flight, `published` once the
 * transaction above commits. A registration that carries `staged` after a
 * crash is one whose repository this cutover was in the middle of, and the
 * resume finds it by that.
 */
export async function markImportPhase(
  db: Db,
  registration: string,
  phase: string | null,
): Promise<void> {
  await db
    .updateTable('registrations')
    .set({ import_phase: phase })
    .where('id', '=', registration)
    .execute();
}
