import { randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { RepoIncarnation, RepoRegistration } from '@ork/core';
import { AVAILABLE, UNAVAILABLE, type LocalStateSchema } from './schema.js';

/**
 * The registration queries: repositories, as local state records them.
 *
 * A registration is "a machine-local record of that repository at a verified
 * filesystem incarnation" (specification `01M21RJYQP`, decision 1). Its table
 * arrived with ladder step `0001` and nothing wrote to it until now; these are
 * the writes.
 *
 * They live in their own module rather than in `open.ts` because that file is
 * the fresh-initialization and classification path — the thing that decides
 * whether local state may be used at all — and an application query has no
 * business inside it.
 *
 * Every function here is a query over data already in memory, which is what
 * lets the caller run it inside `LocalState.guard` without breaking "no
 * local-state transaction spans an external process invocation" (decision 6).
 * Notably, resolving the checkout and taking the repository lock happen
 * *outside* these calls, never inside one.
 */

export type RegistrationRow = LocalStateSchema['registrations'];

type Db = Kysely<LocalStateSchema>;

/** A fresh registration ID: random, and opaque to everything but this table. */
export function newRegistrationId(): string {
  return randomBytes(16).toString('hex');
}

/** The row shape, as the wire names a registration. */
export function toRegistration(row: RegistrationRow): RepoRegistration {
  return {
    id: row.id,
    commonDir: row.common_dir,
    incarnation: {
      device: row.fingerprint_device,
      inode: row.fingerprint_inode,
      birth: row.fingerprint_birth,
    },
    checkout: row.last_checkout,
    displayName: row.display_name,
    availability: row.availability === AVAILABLE ? 'available' : 'unavailable',
  };
}

/**
 * The live registration for a common directory, if there is one.
 *
 * "Unique live canonical-directory/incarnation pair. Historical unavailable
 * registrations remain distinct" — so at most one row can come back here, and
 * the partial unique index the ladder built is what guarantees it.
 */
export async function liveRegistrationFor(db: Db, commonDir: string): Promise<RegistrationRow | null> {
  const row = await db
    .selectFrom('registrations')
    .selectAll()
    .where('common_dir', '=', commonDir)
    .where('availability', '=', AVAILABLE)
    .executeTakeFirst();
  return row ?? null;
}

export async function registrationById(db: Db, id: string): Promise<RegistrationRow | null> {
  const row = await db.selectFrom('registrations').selectAll().where('id', '=', id).executeTakeFirst();
  return row ?? null;
}

/**
 * Record a repository at a verified incarnation, and answer with its row.
 *
 * Three outcomes, and the middle one is the whole point of the fingerprint:
 *
 * - No live row: insert one.
 * - A live row at *this* incarnation: it is the same repository. Touch its
 *   last-opened time and the checkout that reached it, and reuse it — which is
 *   how linked worktrees and symlink aliases share one registration without
 *   either being a special case.
 * - A live row at a *different* incarnation: the directory at that path has
 *   been replaced. The old row is marked unavailable and stays that way, and a
 *   new row is inserted for the new incarnation. Nothing transfers
 *   (specification `01M21RJYQP`, decision 3).
 */
export async function registerRepository(
  db: Db,
  input: {
    commonDir: string;
    incarnation: RepoIncarnation;
    checkout: string;
    displayName: string;
    now?: string;
  },
): Promise<{ row: RegistrationRow; superseded: RegistrationRow | null; created: boolean }> {
  const now = input.now ?? new Date().toISOString();
  const live = await liveRegistrationFor(db, input.commonDir);
  if (live !== null) {
    const same =
      live.fingerprint_device === input.incarnation.device &&
      live.fingerprint_inode === input.incarnation.inode &&
      live.fingerprint_birth === input.incarnation.birth;
    if (same) {
      await db
        .updateTable('registrations')
        .set({ last_checkout: input.checkout, last_opened_at: now })
        .where('id', '=', live.id)
        .execute();
      return {
        row: { ...live, last_checkout: input.checkout, last_opened_at: now },
        superseded: null,
        created: false,
      };
    }
    await db
      .updateTable('registrations')
      .set({ availability: UNAVAILABLE })
      .where('id', '=', live.id)
      .execute();
    const row = await insert(db, input, now);
    return { row, superseded: { ...live, availability: UNAVAILABLE }, created: true };
  }
  return { row: await insert(db, input, now), superseded: null, created: true };
}

async function insert(
  db: Db,
  input: { commonDir: string; incarnation: RepoIncarnation; checkout: string; displayName: string },
  now: string,
): Promise<RegistrationRow> {
  const row: RegistrationRow = {
    id: newRegistrationId(),
    common_dir: input.commonDir,
    fingerprint_device: input.incarnation.device,
    fingerprint_inode: input.incarnation.inode,
    fingerprint_birth: input.incarnation.birth,
    last_checkout: input.checkout,
    display_name: input.displayName,
    last_opened_at: now,
    availability: AVAILABLE,
    // Nothing imports yet: the cutover (`01M21W88E2`) is what sets a phase
    // here. Null is "this registration was never part of an import".
    import_phase: null,
  };
  await db.insertInto('registrations').values(row).execute();
  return row;
}

/**
 * Mark a registration unavailable: its directory is gone or is no longer the
 * one that was registered.
 *
 * Idempotent, and never a delete. "Historical unavailable registrations remain
 * distinct": the row is what a tab, a draft or a tether is still attached to,
 * and removing it would silently reassign that state to whatever opens next.
 */
export async function markUnavailable(db: Db, id: string): Promise<void> {
  await db
    .updateTable('registrations')
    .set({ availability: UNAVAILABLE })
    .where('id', '=', id)
    .execute();
}
