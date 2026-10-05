import type { Database } from 'bun:sqlite';
import { canonicalJson, type Receipt, type ReceiptState } from '@ork/core/remote';
import { recordAudit } from './credentials.js';
import { advanceGraphRecoveryNeeded } from './registry.js';

/**
 * The durable operation journal (specification `01M44SZ5ZZ` §6): one row per
 * (graph, operation ID), kept for ever as that ID's tombstone.
 *
 * Phases, and the receipt state each is seen as:
 *
 * | Phase | Meaning | Receipt |
 * | --- | --- | --- |
 * | `reserved` | the ID (and a create's node ID) is durably held; the operation has not crossed the committing cutoff | `pending` while this process runs it, otherwise `unknown` |
 * | `committing` | crossed the cutoff with its starting revision and checked credential recorded | `pending` while this process runs it, otherwise `unknown` |
 * | `committed` | a durable successful outcome; `changed: false` is a no-op | `committed` |
 * | `rejected` | the server established no graph mutation | `rejected` |
 * | `unknown` | the outcome needs reconciliation | `unknown` |
 *
 * Every function here runs inside a caller's protected transaction
 * (`ProtectedDatabase.transact`), never on its own. Terminal outcomes
 * finalize their receipt, the minimal audit, the graph's publication target
 * and its recovery-needed sequence together (`finalize*`). No request body is
 * ever stored: the result descriptor holds identities and versions.
 */

export type JournalPhase = 'reserved' | 'committing' | 'committed' | 'rejected' | 'unknown';

export interface JournalRow {
  graph_id: string;
  operation_id: string;
  operation: string;
  actor_id: string;
  credential_id: string;
  committing_credential_id: string | null;
  request_digest: string;
  request_generation: string;
  reserved_node_id: string | null;
  starting_revision: string | null;
  phase: JournalPhase;
  changed: number | bigint | null;
  affected_ids: string;
  terminal_revision: string | null;
  result: string | null;
  error_code: string | null;
  reserved_at: string;
  committing_at: string | null;
  finished_at: string | null;
}

const now = (): string => new Date().toISOString();

export function readJournal(db: Database, graphId: string, operationId: string): JournalRow | null {
  return db
    .query<JournalRow, [string, string]>('select * from operation_journal where graph_id = ? and operation_id = ?')
    .get(graphId, operationId);
}

/** Operations of a graph that crossed into committing, or were held unknown, and are not resolved. */
export function unresolvedOperations(db: Database, graphId: string): JournalRow[] {
  return db
    .query<JournalRow, [string]>(
      "select * from operation_journal where graph_id = ? and phase in ('committing', 'unknown') order by reserved_at, operation_id",
    )
    .all(graphId);
}

export interface Reservation {
  graphId: string;
  operationId: string;
  operation: string;
  actorId: string;
  credentialId: string;
  requestDigest: string;
  requestGeneration: string;
  reservedNodeId: string | null;
}

export function insertReservation(db: Database, r: Reservation): void {
  db.query(
    `insert into operation_journal (graph_id, operation_id, operation, actor_id, credential_id, request_digest,
       request_generation, reserved_node_id, phase, affected_ids, reserved_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
  ).run(
    r.graphId,
    r.operationId,
    r.operation,
    r.actorId,
    r.credentialId,
    r.requestDigest,
    r.requestGeneration,
    r.reservedNodeId,
    canonicalJson(r.reservedNodeId === null ? [] : [r.reservedNodeId]),
    now(),
  );
}

/** The committing transition: starting revision and the checked credential, recorded at the cutoff. */
export function markCommitting(db: Database, graphId: string, operationId: string, startingRevision: string, credentialId: string): void {
  const changed = db
    .query(
      `update operation_journal set phase = 'committing', starting_revision = ?, committing_credential_id = ?, committing_at = ?
       where graph_id = ? and operation_id = ? and phase = 'reserved'`,
    )
    .run(startingRevision, credentialId, now(), graphId, operationId).changes;
  if (changed !== 1) throw new Error(`operation ${operationId} is not reserved`);
}

function setPublicationTarget(db: Database, graphId: string, revision: string): void {
  db.query(
    `insert into graph_publication (graph_id, target_revision, published_revision, changed_at) values (?, ?, null, ?)
     on conflict (graph_id) do update set target_revision = excluded.target_revision, changed_at = excluded.changed_at`,
  ).run(graphId, revision, now());
}

export interface Committed {
  changed: boolean;
  revision: string;
  affectedIds: string[];
  /** Identities and versions only: never a body. */
  result: Record<string, unknown>;
}

/**
 * A committed outcome — changed or not — with its audit, the graph's
 * publication target at the accepted revision and its recovery-needed
 * sequence, in the caller's one transaction. The row must be committing:
 * every outcome that can succeed — a metadata-only one included — crossed
 * the authorization cutoff first.
 */
export function finalizeCommitted(db: Database, row: JournalRow, outcome: Committed): void {
  const changed = db
    .query(
      `update operation_journal set phase = 'committed', changed = ?, affected_ids = ?, terminal_revision = ?, result = ?,
         error_code = null, finished_at = ?
       where graph_id = ? and operation_id = ? and phase = 'committing'`,
    )
    .run(
      outcome.changed ? 1 : 0,
      canonicalJson(outcome.affectedIds),
      outcome.revision,
      canonicalJson(outcome.result),
      now(),
      row.graph_id,
      row.operation_id,
    ).changes;
  if (changed !== 1) throw new Error(`operation ${row.operation_id} is not committing`);
  recordAudit(db, {
    action: `graph.${row.operation}`,
    outcome: 'succeeded',
    actorId: row.actor_id,
    credentialId: row.committing_credential_id ?? row.credential_id,
    graphId: row.graph_id,
    detail: { operationId: row.operation_id, changed: outcome.changed, revision: outcome.revision, affectedIds: outcome.affectedIds },
  });
  setPublicationTarget(db, row.graph_id, outcome.revision);
  advanceGraphRecoveryNeeded(db, row.graph_id);
}

/**
 * A rejected outcome: the server established that this operation made no
 * graph mutation. Its receipt, a refused audit and the recovery-needed
 * sequence (its deduplication outcome belongs in the recovery export) commit
 * together; no publication target moves.
 */
export function finalizeRejected(db: Database, row: JournalRow, errorCode: string, revision: string | null): void {
  const changed = db
    .query(
      `update operation_journal set phase = 'rejected', terminal_revision = ?, error_code = ?, finished_at = ?
       where graph_id = ? and operation_id = ? and phase in ('reserved', 'committing')`,
    )
    .run(revision, errorCode, now(), row.graph_id, row.operation_id).changes;
  if (changed !== 1) throw new Error(`operation ${row.operation_id} is already terminal`);
  recordAudit(db, {
    action: `graph.${row.operation}`,
    outcome: 'refused',
    actorId: row.actor_id,
    credentialId: row.committing_credential_id ?? row.credential_id,
    graphId: row.graph_id,
    errorCode,
    detail: { operationId: row.operation_id },
  });
  advanceGraphRecoveryNeeded(db, row.graph_id);
}

/** Held unknown: the outcome needs reconciliation. Not terminal — reconciliation resolves and audits it. */
export function markUnknown(db: Database, row: JournalRow, errorCode: string): void {
  db.query(
    `update operation_journal set phase = 'unknown', error_code = ?, finished_at = ?
     where graph_id = ? and operation_id = ? and phase in ('reserved', 'committing')`,
  ).run(errorCode, now(), row.graph_id, row.operation_id);
}

/**
 * The receipt a row describes. `inFlight`: this process is running the
 * operation right now, so a nonterminal row is pending; otherwise a
 * nonterminal row is an outcome nobody is establishing — unknown.
 */
export function receiptOf(row: JournalRow, inFlight: boolean): Receipt {
  let state: ReceiptState;
  if (row.phase === 'committed' || row.phase === 'rejected' || row.phase === 'unknown') state = row.phase;
  else state = inFlight ? 'pending' : 'unknown';
  const receipt: Receipt = {
    operationId: row.operation_id,
    graphId: row.graph_id,
    generation: row.request_generation,
    state,
    affectedIds: JSON.parse(row.affected_ids) as string[],
  };
  if (state === 'committed') {
    receipt.changed = Number(row.changed) === 1;
    receipt.revision = row.terminal_revision!;
  } else if (state === 'rejected') {
    receipt.changed = false;
    if (row.terminal_revision !== null) receipt.revision = row.terminal_revision;
    receipt.errorCode = row.error_code!;
  } else if (state === 'unknown') {
    receipt.errorCode = row.error_code ?? 'ORK_RECOVERY_REQUIRED';
  }
  return receipt;
}
