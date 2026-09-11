import type { Kysely } from 'kysely';
import {
  DEFAULT_PRESENTATION,
  readPresentation,
  readPresentationPatch,
  readSnapshot,
  type GraphPresentation,
  type RepositoryView,
  type RepositoryViewPatch,
} from '@ork/core';
import { StateReferenceError, StateRequestError, ViewShapeError } from './errors.js';
import type { LocalStateSchema } from './schema.js';

/**
 * One repository's view row: its tabs, and how its graph is drawn.
 *
 * Two rules from decision 6 live here, and neither is obvious from the table:
 *
 * - **An unknown snapshot shape is refused and preserved.** A document this
 *   build cannot read is never handed back as tabs and never overwritten in
 *   place: the only moment a stored document is at risk is the write that
 *   would replace it, so that write moves it into
 *   `tab_snapshot_quarantine` first. "Preserved for diagnosis" is a column,
 *   not a promise.
 * - **Presentation is patched field by field**, for the same reason
 *   preferences are: two edits to different fields must not replace each
 *   other's stale whole object.
 *
 * "Closing does not delete this row." Nothing in this module deletes anything.
 */

type Db = Kysely<LocalStateSchema>;
type ViewRow = LocalStateSchema['repository_views'];

function nowIso(): string {
  return new Date().toISOString();
}

function parse(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

async function rowOf(db: Db, registration: string): Promise<ViewRow | null> {
  const row = await db
    .selectFrom('repository_views')
    .selectAll()
    .where('registration_id', '=', registration)
    .executeTakeFirst();
  return row ?? null;
}

function presentationOf(row: ViewRow | null): GraphPresentation {
  if (row === null || row.presentation === null) return { ...DEFAULT_PRESENTATION };
  return readPresentation(parse(row.presentation));
}

/** The row read back: tabs, presentation, and why the tabs are missing. */
function viewOf(registration: string, row: ViewRow | null): RepositoryView {
  const presentation = presentationOf(row);
  if (row === null || row.tab_snapshot === null) {
    return { registration, tabs: null, presentation, refusal: null };
  }
  const parsed = parse(row.tab_snapshot);
  if (parsed === undefined) {
    return {
      registration,
      tabs: null,
      presentation,
      refusal: 'the stored tab snapshot is not valid JSON',
    };
  }
  const read = readSnapshot(parsed);
  if (!read.ok) return { registration, tabs: null, presentation, refusal: read.reason };
  return { registration, tabs: read.snapshot, presentation, refusal: null };
}

export async function readRepositoryView(db: Db, registration: string): Promise<RepositoryView> {
  return viewOf(registration, await rowOf(db, registration));
}

/**
 * Write a patch onto one registration's view, and answer with the result.
 *
 * One transaction: the read, the quarantine of an unreadable document, the
 * field-wise merge and the upsert all commit together, so a concurrent write
 * cannot land between the merge and the commit.
 */
export async function writeRepositoryView(
  db: Db,
  registration: string,
  patch: RepositoryViewPatch,
): Promise<RepositoryView> {
  const tabs = patch.tabs === undefined ? undefined : validateSnapshot(patch.tabs);
  const presentation =
    patch.presentation === undefined ? undefined : validatePresentation(patch.presentation);
  if (tabs === undefined && presentation === undefined) {
    throw new StateRequestError('a view patch names neither tabs nor presentation');
  }

  return db.transaction().execute(async (tx) => {
    const row = await rowOf(tx, registration);
    const current = viewOf(registration, row);

    // The one moment a stored document could be erased. An unreadable snapshot
    // being replaced moves aside rather than away, and only if nothing is
    // already held there: the first unknown shape is the one worth keeping,
    // and a later build's second attempt must not push the evidence out.
    const quarantine =
      tabs !== undefined && current.refusal !== null && row?.tab_snapshot_quarantine == null
        ? (row?.tab_snapshot ?? null)
        : (row?.tab_snapshot_quarantine ?? null);

    const nextTabs = tabs === undefined ? (row?.tab_snapshot ?? null) : JSON.stringify(tabs);
    const nextPresentation: GraphPresentation = {
      ...current.presentation,
      ...(presentation ?? {}),
    };

    const values = {
      registration_id: registration,
      tab_snapshot: nextTabs,
      tab_snapshot_quarantine: quarantine,
      presentation: JSON.stringify(nextPresentation),
      updated_at: nowIso(),
    };

    if (row === null) {
      try {
        await tx.insertInto('repository_views').values(values).execute();
      } catch (err) {
        // The foreign key. A view row cannot exist for a registration this
        // home has no record of, and the constraint is what says so — caught
        // here so the caller gets the reference refusal rather than a raw
        // SQLite message wrapped as "local state is unavailable".
        if (/FOREIGN KEY/i.test((err as Error).message)) {
          throw new StateReferenceError(
            `this home has no registration ${registration} to store a view against`,
          );
        }
        throw err;
      }
    } else {
      await tx
        .updateTable('repository_views')
        .set(values)
        .where('registration_id', '=', registration)
        .execute();
    }

    return {
      registration,
      // Read back through the same validator that wrote it: what the caller is
      // told was stored is what a later read will actually produce.
      tabs: tabs === undefined ? current.tabs : tabs,
      presentation: nextPresentation,
      refusal: tabs === undefined ? current.refusal : null,
    };
  });
}

/** The document a caller sent, checked before it can reach a row. */
function validateSnapshot(value: unknown) {
  const read = readSnapshot(value);
  if (!read.ok) {
    throw new ViewShapeError(
      `this tab snapshot is not a shape this build stores: ${read.reason}. nothing was written`,
    );
  }
  return read.snapshot;
}

function validatePresentation(value: unknown): Partial<GraphPresentation> {
  const read = readPresentationPatch(value);
  if (!read.ok) throw new StateRequestError(read.reason);
  return read.patch;
}

/**
 * Every legacy recent, in the order the legacy list recorded them.
 *
 * Read-only here: importing them is the cutover's (`01M21W8A89`). It exists
 * now because an open-list entry may be tagged at one, and a reader of this
 * home's state has to be able to see what those entries point at.
 */
export async function listLegacyRecents(db: Db): Promise<LocalStateSchema['legacy_recents'][]> {
  return db
    .selectFrom('legacy_recents')
    .selectAll()
    .orderBy('recorded_order', 'asc')
    .execute();
}
