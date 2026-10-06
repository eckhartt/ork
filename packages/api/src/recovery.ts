import type { Database } from 'bun:sqlite';
import { bodyVersion, parseNodeFile, type NodeFrontmatter } from '@ork/core';
import type { GraphDiagnosis, GraphRecoveryView, ManagedStateService, RecoveryCommit } from '@ork/core/managed-state';
import {
  finalizeCommitted,
  finalizeRejected,
  graphsToReconcile,
  holdForRecovery,
  ORK_INTERRUPTED,
  reconcilableOperations,
  type JournalPhase,
  type JournalRow,
} from './journal.js';
import { describeClaimWrite, isClaimWrite } from './claims.js';
import { artifactMarkerMismatch, isArtifactWrite, recoverArtifactResult } from './artifacts.js';

/**
 * Restart reconciliation of interrupted operations (specification
 * `01M44SZ5ZZ` §6, §9, §11; ticket `01M44WQV74`).
 *
 * Runs once at start, after ownership is acquired and the protected metadata
 * is admitted against its witness, and before any graph authority, service
 * or ingress exists — so no write is admitted while it runs. If the metadata
 * does not match its witness, start never gets here: nothing is repaired
 * until controlled maintenance has established the expected state.
 *
 * For every operation not terminal — `reserved`, `committing`, or a held
 * `unknown` — it reads the graph's history through the graph's supervised
 * Git seam and decides, never replaying anything:
 *
 * | Found | Outcome |
 * | --- | --- |
 * | exactly one commit after its base carries its marker, matching actor, generation, digest, operation, parent, reserved/affected IDs and one file — the affected node's, or for a taxonomy or layout write its one artifact (`artifacts.ts`); the worktree is clean | **committed**: receipt, audit, accepted head, publication target and recovery-needed sequence reconstructed in one protected transaction (the accepted head only when the commit is beyond it) |
 * | it never crossed the committing transition, no commit carries its marker, and it is of the current generation | **rejected**, `ORK_INTERRUPTED` |
 * | it crossed, no commit carries its marker, and the branch, the accepted head and its recorded base are one revision with a clean, attached worktree | **rejected**, `ORK_INTERRUPTED` |
 * | anything else: two markers, a marker that disagrees, history after its base missing or merged, dirt, a branch moved by something else, an unreadable committed file, an older generation | **held unknown** with its original ID; files preserved |
 *
 * Everything a graph's reconciliation decides commits in one protected
 * transaction; if it fails, nothing is recorded and the operations stay as
 * they were. An older generation's unresolved operation is never rejected:
 * a restore cannot know what happened after its checkpoint, so it stays
 * unknown — fenced by the new generation, so it does not close the graph,
 * and never a reason for a client to submit a fresh ID.
 */

export type RecoveryOutcome = 'committed' | 'rejected' | 'held';

export interface OperationRecovery {
  operationId: string;
  operation: string;
  from: JournalPhase;
  outcome: RecoveryOutcome;
  /** The marker commit (committed) or the unchanged base (rejected), when there is one. */
  revision?: string;
  reason: string;
}

export interface GraphRecovery {
  graphId: string;
  /** The graph's runtime state after reconciliation; `unreconciled` when it could not even be inspected. */
  state: GraphDiagnosis['state'] | 'unreconciled';
  acceptedHead: string | null;
  operations: OperationRecovery[];
  /** Why nothing could be recorded for this graph, when that happened. */
  error?: string;
}

/** Test control at reconciliation's own boundary. Production passes none. */
export interface RecoveryFaults {
  /** Inside each graph's reconciliation transaction, before anything in it is written; throwing fails it whole. */
  inTransaction?: (graphId: string) => void;
}

interface Plan {
  row: JournalRow;
  outcome: RecoveryOutcome;
  reason: string;
  commit?: RecoveryCommit;
  /** A committed plan's commit lies beyond the accepted head (adopted with it) rather than beneath it. */
  ahead?: boolean;
  result?: Record<string, unknown>;
}

/** Reconcile every graph that has an operation to reconcile. */
export async function reconcileOperations(managed: ManagedStateService, faults: RecoveryFaults = {}): Promise<GraphRecovery[]> {
  const graphIds = managed.metadata.read(graphsToReconcile);
  const out: GraphRecovery[] = [];
  for (const graphId of graphIds) out.push(await reconcileGraph(managed, graphId, faults));
  return out;
}

async function reconcileGraph(managed: ManagedStateService, graphId: string, faults: RecoveryFaults): Promise<GraphRecovery> {
  const rows = managed.metadata.read((db) => reconcilableOperations(db, graphId));
  try {
    const { result, diagnosis } = await managed.reconcileGraph(graphId, (view) => decideAndRecord(managed, view, rows, faults));
    return { graphId, state: diagnosis.state, acceptedHead: diagnosis.acceptedHead, operations: result };
  } catch (err) {
    const message = (err as Error)?.message ?? String(err);
    return {
      graphId,
      state: 'unreconciled',
      acceptedHead: null,
      error: message,
      operations: rows.map((row) => ({
        operationId: row.operation_id,
        operation: row.operation,
        from: row.phase,
        outcome: 'held',
        reason: `reconciliation recorded nothing: ${message}`,
      })),
    };
  }
}

async function decideAndRecord(
  managed: ManagedStateService,
  view: GraphRecoveryView,
  rows: JournalRow[],
  faults: RecoveryFaults,
): Promise<OperationRecovery[]> {
  const generation = view.generation;
  const accepted = view.acceptedHead;
  const inspection = await view.inspect();
  const head = inspection.branchHead;
  const clean = inspection.reasons.length === 0;
  const dirt = inspection.reasons.map((r) => r.message).join('; ');
  // The commits beyond the accepted head: what an adoption would accept.
  const beyond = head === null ? null : await view.chain(accepted, head);

  const plans: Plan[] = [];
  for (const row of rows) {
    const hold = (reason: string): void => void plans.push({ row, outcome: 'held', reason });
    const base = row.starting_revision;
    const current = row.request_generation === generation;
    // Its commit, if any, has its base as parent; one that never crossed could only follow the accepted head.
    const range = head === null ? null : await view.chain(base ?? accepted, head);
    if (range === null) {
      hold(head === null ? 'the data branch is missing' : `the history after ${(base ?? accepted).slice(0, 12)} is missing, merged or not on the branch`);
      continue;
    }
    const mine = range.filter((c) => c.marker?.operationId === row.operation_id);
    if (mine.length > 1) {
      hold(`conflicting markers: ${mine.length} commits name this operation (${mine.map((c) => c.revision.slice(0, 12)).join(', ')})`);
      continue;
    }
    if (mine.length === 1) {
      const commit = mine[0]!;
      const mismatch = markerMismatch(row, commit);
      if (mismatch !== null) {
        hold(`a conflicting marker at ${commit.revision.slice(0, 12)}: ${mismatch}`);
        continue;
      }
      const ahead = beyond?.some((c) => c.revision === commit.revision) ?? false;
      const underneath = !ahead && isAtOrBefore(range, commit.revision, accepted, base);
      if (!ahead && !underneath) {
        hold(`its marker commit ${commit.revision.slice(0, 12)} is neither beyond nor beneath the accepted head`);
        continue;
      }
      plans.push({ row, outcome: 'committed', reason: 'a unique matching marker', commit, ahead });
      continue;
    }
    // No commit carries its marker.
    if (!current) {
      hold('requested under an older authority generation: the restored history holds no marker, and nothing can prove it never committed after that history');
    } else if (base === null) {
      plans.push({ row, outcome: 'rejected', reason: 'never crossed the committing transition, and no commit carries its marker' });
    } else if (head === base && accepted === base && clean) {
      plans.push({ row, outcome: 'rejected', reason: 'its base, the branch and the clean worktree are unchanged, and no commit carries its marker' });
    } else if (!clean) {
      hold(`the graph is not clean at its branch head: ${dirt}`);
    } else {
      hold(`the branch is at ${head?.slice(0, 12)} and the accepted head at ${accepted.slice(0, 12)}, not its base ${base.slice(0, 12)}`);
    }
  }

  // Adoption: every commit beyond the accepted head must be exactly one operation's, and the tree clean.
  const aheadPlans = plans.filter((p) => p.outcome === 'committed' && p.ahead === true);
  let adoptable = beyond !== null && beyond.length > 0 && clean;
  if (adoptable) {
    for (const commit of beyond!) {
      if (aheadPlans.filter((p) => p.commit!.revision === commit.revision).length !== 1) adoptable = false;
    }
  }
  const unadopted =
    beyond === null
      ? 'the branch is not a linear descendant of the accepted head'
      : !clean
        ? `the graph is not clean at its branch head: ${dirt}`
        : 'the branch also carries commits no reconciled operation explains';
  for (const plan of aheadPlans) {
    if (!adoptable) Object.assign(plan, { outcome: 'held', reason: `a matching marker, but ${unadopted}` });
  }

  // A recovered commit's result descriptor, read back from the committed bytes only.
  for (const plan of plans.filter((p) => p.outcome === 'committed')) {
    const commit = plan.commit!;
    const operation = plan.row.operation;
    // A taxonomy or layout write changed an artifact, not a node: its descriptor is read back from that artifact.
    const artifact = isArtifactWrite(operation);
    const content = artifact ? null : await view.committedFile(commit.revision, commit.files[0]!);
    let result: Record<string, unknown> | null = artifact ? await recoverArtifactResult(view, operation, commit) : null;
    if (content !== null) {
      try {
        const parsed = parseNodeFile(content);
        if (parsed.fm.id === commit.marker!.affectedIds[0]) {
          // A claim's token and a close-out's record come back from the committed node, as the live answer described them.
          result = isClaimWrite(operation)
            ? describeClaimWrite(operation, { fm: parsed.fm as unknown as NodeFrontmatter, body: parsed.body, file: commit.files[0]! })
            : {
                nodeId: parsed.fm.id,
                bodyVersion: bodyVersion(parsed.body),
                ...(operation === 'create' ? { type: parsed.fm.type } : {}),
              };
        }
      } catch {
        result = null;
      }
    }
    if (result === null) {
      Object.assign(plan, { outcome: 'held', reason: `its marker commit ${commit.revision.slice(0, 12)}'s content cannot be read back reliably` });
      // An unreadable adopted commit means nothing beyond the head is adopted.
      if (plan.ahead === true) adoptable = false;
    } else plan.result = result;
  }
  if (!adoptable) {
    for (const plan of plans) {
      if (plan.outcome === 'committed' && plan.ahead === true) {
        Object.assign(plan, { outcome: 'held', reason: `a matching marker, but another commit beyond the accepted head cannot be adopted with it` });
      }
    }
  }

  const apply = (db: Database): void => {
    faults.inTransaction?.(view.graphId);
    for (const plan of plans) {
      const { row } = plan;
      if (plan.outcome === 'committed') {
        const commit = plan.commit!;
        finalizeCommitted(
          db,
          row,
          { changed: true, revision: commit.revision, affectedIds: commit.marker!.affectedIds, result: plan.result! },
          { from: row.phase, proof: 'marker', markerRevision: commit.revision, publish: plan.ahead === true },
        );
      } else if (plan.outcome === 'rejected') {
        finalizeRejected(db, row, ORK_INTERRUPTED, row.starting_revision, { from: row.phase, proof: plan.reason });
      } else {
        holdForRecovery(db, row, plan.reason);
      }
    }
  };
  const changes = plans.some((p) => p.outcome !== 'held' || p.row.phase !== 'unknown');
  if (adoptable) await view.adopt(head!, apply);
  else if (changes) managed.metadata.transact(apply);

  return plans.map((plan) => ({
    operationId: plan.row.operation_id,
    operation: plan.row.operation,
    from: plan.row.phase,
    outcome: plan.outcome,
    ...(plan.outcome === 'committed'
      ? { revision: plan.commit!.revision }
      : plan.outcome === 'rejected' && plan.row.starting_revision !== null
        ? { revision: plan.row.starting_revision }
        : {}),
    reason: plan.reason,
  }));
}

/** Why a marker commit is not this operation's commit, or null when it is, field for field. */
function markerMismatch(row: JournalRow, commit: RecoveryCommit): string | null {
  const m = commit.marker!;
  if (row.starting_revision === null) return 'the operation never crossed the committing transition';
  if (m.operation !== row.operation) return `operation ${m.operation}, not ${row.operation}`;
  if (m.actorId !== row.actor_id) return 'another actor';
  if (m.generation !== row.request_generation) return 'another generation';
  if (m.requestDigest !== row.request_digest) return 'another request digest';
  if (m.parentRevision !== row.starting_revision) return 'another parent revision in the marker';
  if (commit.parents.length !== 1 || commit.parents[0] !== row.starting_revision) return 'the commit is not made on the recorded base';
  if (commit.files.length !== 1) return `the commit touches ${commit.files.length} files`;
  if (isArtifactWrite(row.operation)) return artifactMarkerMismatch(row.operation, commit);
  const reserved = row.reserved_node_id === null ? [] : [row.reserved_node_id];
  if (m.reservedIds.join(',') !== reserved.join(',')) return 'other reserved IDs';
  if (m.affectedIds.length !== 1) return 'more than one affected node';
  if (row.reserved_node_id !== null && m.affectedIds[0] !== row.reserved_node_id) return 'the created node is not the reserved one';
  const file = commit.files[0]!;
  if (!file.startsWith(`nodes/${m.affectedIds[0]}`) || !file.endsWith('.md')) return `the commit's file ${file} is not the affected node's`;
  return null;
}

/** Whether `revision` sits at or before the accepted head on the linear range after `base`. */
function isAtOrBefore(range: RecoveryCommit[], revision: string, accepted: string, base: string | null): boolean {
  if (accepted === base) return false;
  const at = range.findIndex((c) => c.revision === revision);
  const head = range.findIndex((c) => c.revision === accepted);
  return at >= 0 && head >= 0 && at <= head;
}
