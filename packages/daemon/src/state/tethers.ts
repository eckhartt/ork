import type { Kysely } from 'kysely';
import { ORK_TETHER_HELD, ORK_TETHERED } from '@ork/core';
import { LocalStateRefusalError } from './errors.js';
import type { LocalStateSchema } from './schema.js';

/**
 * The tether queries: which agent session is working which repository's node.
 *
 * A tether is "a machine-local association of an ATC agent-session UUID with a
 * repository-qualified node" (specification `01M21RJYQP`, decision 1), and
 * since the daemon became the home's rather than a repository's it is a row in
 * local state instead of a document beside a socket. What that buys is exactly
 * what decision 8 asks for: "The SQLite uniqueness constraints and transaction
 * enforce this across repositories."
 *
 * **Both sides are first-wins, and the database is what makes that true.**
 *
 * - The session side is the primary key. One row per agent session; a session
 *   already holding a different binding is refused `ORK_TETHERED` unless the
 *   caller said `--retether`.
 * - The node side is the unique `(registration_id, node)` index. A retether
 *   onto a node another session holds is refused `ORK_TETHER_HELD`, and
 *   because the refusal is raised inside the transaction that would have
 *   written, **both existing bindings survive it** — there is no window in
 *   which one has been moved and the other has not.
 *
 * Neither refusal is a storage failure: they are refusals about the *request*,
 * so they extend `LocalStateRefusalError` and pass through `LocalState.guard`
 * without marking this home's local state unavailable. A worker's mistyped
 * retether must not cost the window its arrangement.
 *
 * Nothing here knows what `verified` means. Verification is what a settled atc
 * snapshot says about a session right now, it is runtime state by ruling, and
 * it lives in `tethers.ts` beside the listener that observes it.
 */

type Db = Kysely<LocalStateSchema>;

export type TetherRow = LocalStateSchema['tethers'];

/** One stored tether, as the rest of the daemon names its fields. */
export interface StoredTether {
  agentSessionID: string;
  registration: string;
  node: string;
  createdAt: string;
}

/** A stored tether joined with the repository it is qualified by. */
export interface StoredTetherWithRepo extends StoredTether {
  /** The registration's display name, for a listing a human reads. */
  repo: string;
  /**
   * The checkout that registration last verified, or null for a row whose
   * registration is gone.
   *
   * Carried because a follow may have to *open* the repository: an attachment
   * event names a registration, `repo.open` takes a path, and a window with
   * that repository closed has no other way to resolve one (`01M21W893A`).
   */
  checkout: string | null;
  /** False where the registration has been superseded or invalidated. */
  available: boolean;
}

export function toTether(row: TetherRow): StoredTether {
  return {
    agentSessionID: row.agent_session_id,
    registration: row.registration_id,
    node: row.node,
    createdAt: row.created_at,
  };
}

/** The session side of first-wins: this session already holds another node. */
export class TetheredError extends LocalStateRefusalError {
  constructor(
    message: string,
    readonly held: StoredTether,
  ) {
    super(message, ORK_TETHERED);
    this.name = 'TetheredError';
  }
}

/** The node side of first-wins: another session holds the target node. */
export class TetherHeldError extends LocalStateRefusalError {
  constructor(
    message: string,
    readonly held: StoredTether,
  ) {
    super(message, ORK_TETHER_HELD);
    this.name = 'TetherHeldError';
  }
}

/**
 * Every tether this home holds, oldest first, each with its repository.
 *
 * A left join rather than an inner one: a registration marked unavailable is
 * still a registration and its tethers are still rows — "repository identity
 * failures make tethers unusable for follow" *without* deleting anything,
 * because retargeting a tether is the reader's call and not the daemon's.
 */
export async function listTethers(db: Db): Promise<StoredTetherWithRepo[]> {
  const rows = await db
    .selectFrom('tethers')
    .leftJoin('registrations', 'registrations.id', 'tethers.registration_id')
    .select([
      'tethers.agent_session_id as agent_session_id',
      'tethers.registration_id as registration_id',
      'tethers.node as node',
      'tethers.created_at as created_at',
      'registrations.display_name as display_name',
      'registrations.last_checkout as last_checkout',
      'registrations.availability as availability',
    ])
    .orderBy('tethers.created_at', 'asc')
    .execute();
  return rows.map((row) => ({
    agentSessionID: row.agent_session_id,
    registration: row.registration_id,
    node: row.node,
    createdAt: row.created_at,
    repo: row.display_name ?? row.registration_id,
    checkout: row.last_checkout ?? null,
    available: row.availability === 'available',
  }));
}

export interface ApplyTetherInput {
  agentSessionID: string;
  registration: string;
  node: string;
  retether: boolean;
  now?: string;
}

/** What applying a tether did, once it did it. */
export interface AppliedTether {
  tether: StoredTether;
  /** An existing binding was re-pointed by an explicit `--retether`. */
  moved: boolean;
  /** The exact binding was already held: a success, so restarts are safe. */
  noop: boolean;
}

/**
 * Bind one agent session to one repository's node, under both first-wins rules.
 *
 * One transaction, and the order inside it is the contract: read this
 * session's row, read the target node's row, then write. A refusal raised
 * between those reads and that write rolls back to exactly the state it found,
 * which is what "preserves both existing bindings" means when the two bindings
 * are two rows.
 */
export function applyTether(db: Db, input: ApplyTetherInput): Promise<AppliedTether> {
  const now = input.now ?? new Date().toISOString();
  return db.transaction().execute(async (tx) => {
    const mine = await tx
      .selectFrom('tethers')
      .selectAll()
      .where('agent_session_id', '=', input.agentSessionID)
      .executeTakeFirst();

    if (
      mine !== undefined &&
      mine.registration_id === input.registration &&
      mine.node === input.node
    ) {
      // The exact binding, again. A no-op success rather than a rewrite: a
      // restarted worker runs its tether step a second time, and re-stamping
      // `created_at` would make an unchanged fact look like a new one.
      return { tether: toTether(mine), moved: false, noop: true };
    }

    if (mine !== undefined && !input.retether) {
      throw new TetheredError(
        `this session is already tethered to ${mine.node}; pass --retether to move it`,
        toTether(mine),
      );
    }

    const holder = await tx
      .selectFrom('tethers')
      .selectAll()
      .where('registration_id', '=', input.registration)
      .where('node', '=', input.node)
      .executeTakeFirst();
    if (holder !== undefined && holder.agent_session_id !== input.agentSessionID) {
      throw new TetherHeldError(
        `another atc session already holds a tether on ${input.node}`,
        toTether(holder),
      );
    }

    const row: TetherRow = {
      agent_session_id: input.agentSessionID,
      registration_id: input.registration,
      node: input.node,
      created_at: now,
    };
    if (mine === undefined) {
      await tx.insertInto('tethers').values(row).execute();
    } else {
      await tx
        .updateTable('tethers')
        .set({ registration_id: row.registration_id, node: row.node, created_at: row.created_at })
        .where('agent_session_id', '=', input.agentSessionID)
        .execute();
    }
    return { tether: toTether(row), moved: mine !== undefined, noop: false };
  });
}

/**
 * Clear one repository's node tether, whoever holds it.
 *
 * Qualified by registration, so `ork untether` in one clone cannot reach the
 * matching node ID in another. It touches no claim: a claim is graph ownership
 * and lives in node frontmatter, and the two have independent lifetimes
 * (decision 1). Idempotent — a close-out step must be safe to run twice.
 */
export async function removeTether(
  db: Db,
  registration: string,
  node: string,
): Promise<StoredTether[]> {
  return db.transaction().execute(async (tx) => {
    const rows = await tx
      .selectFrom('tethers')
      .selectAll()
      .where('registration_id', '=', registration)
      .where('node', '=', node)
      .execute();
    if (rows.length === 0) return [];
    await tx
      .deleteFrom('tethers')
      .where('registration_id', '=', registration)
      .where('node', '=', node)
      .execute();
    return rows.map(toTether);
  });
}

/**
 * Drop the tethers of the named agent sessions, in one transaction.
 *
 * "A live exit removes the tether transactionally." The whole reconcile is one
 * commit rather than one per session: a partial removal would leave some
 * exited sessions presenting as valid presence while the caller believed it
 * had finished, and the failure path — mark unverified, report, retry after
 * storage recovery — can only be honest about what it did if there is one
 * outcome to be honest about.
 */
export async function removeTethersFor(db: Db, agentSessionIDs: readonly string[]): Promise<number> {
  if (agentSessionIDs.length === 0) return 0;
  faultIfAsked();
  return db.transaction().execute(async (tx) => {
    const result = await tx
      .deleteFrom('tethers')
      .where('agent_session_id', 'in', [...agentSessionIDs])
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0n);
  });
}

/**
 * The local-state fault seam, in the same declared family as
 * `ORK_LOCAL_STATE_KILL_AT` and `ORK_REPO_IDENTITY_UNSUPPORTED`.
 *
 * "A live exit removes the tether transactionally. If that persistence fails,
 * mark it unverified, report the failure, and retry reconciliation after
 * storage recovery" is a rule about a disk that said no, and no fixture can
 * make a healthy SQLite refuse one statement on cue. Set to `1`, the reconcile
 * commit throws exactly the way a failing transaction throws; unset — which is
 * every production process ever — this is a comparison against undefined.
 *
 * It is aimed at the *reconcile* commit and nothing else, so a suite proving
 * the retry can still read the table it is asserting against.
 */
export const TETHER_FAULT_ENV = 'ORK_TETHER_STORE_FAIL';

function faultIfAsked(): void {
  if (process.env[TETHER_FAULT_ENV] !== '1') return;
  throw new Error('simulated local-state failure (ORK_TETHER_STORE_FAIL)');
}
