import {
  OrkBodyConflictError,
  OrkObjectConflictError,
  SERVER_MANIFEST_FORMAT,
  assertStructuralPreconditions,
  bodyVersion,
  isStructuralOperation,
  newUlid,
  type CreateNodeInput,
  type Graph,
  type OrkNode,
  type OrkStore,
  type ServerMutationOptions,
  type ServerMutationOutcome,
  type StructuralOperation,
} from '@ork/core';
import { ORK_RECOVERY_REQUIRED, type ManagedStateService } from '@ork/core/managed-state';
import { DEFAULT_LIMITS, canonicalBody, isErrorCode, nodeVersions, type ErrorCode, type Receipt } from '@ork/core/remote';
import { OrkError } from '@ork/core/types';
import type { Authorizer } from './access.js';
import type { Principal } from './credentials.js';
import type { AuthorizationGate } from './gate.js';
import {
  finalizeCommitted,
  finalizeRejected,
  insertReservation,
  markCommitting,
  markUnknown,
  ORK_INTERRUPTED,
  readJournal,
  receiptOf,
  unresolvedOperations,
  type FinalizeFaults,
  type JournalRow,
} from './journal.js';
import { checkClaimWrite, describeClaimWrite, isClaimWrite, mutateClaimWrite, type ClaimWriteName } from './claims.js';
import {
  checkArtifactWrite,
  describeArtifactWrite,
  isArtifactWrite,
  mutateArtifactWrite,
  observeArtifactWrite,
  type ArtifactObservation,
  type ArtifactWriteName,
} from './artifacts.js';
import { structuralEdit } from './structural.js';

/**
 * GraphAuthority — one registered graph's write admission, serialized
 * transaction lane, immutable committed snapshot and managed-store adapter
 * (specification `01M44SZ5ZZ` §1, §3, §5, §6).
 *
 * **Reads** use the last immutable committed snapshot: a graph loaded inside
 * the lane while the worktree held exactly the accepted head, labelled with
 * that revision. A read never touches the worktree, so it never sees a
 * partially written file, and it may run while a write is in the lane.
 *
 * **Writes**, in order:
 *
 * 1. *Reservation* (outside the lane, synchronously, one protected
 *    transaction): the (graph, operation ID) row with actor, credential,
 *    canonical request digest, request generation and — for a create — a
 *    freshly minted node ID that is unique across the service. The same ID
 *    from the same actor with the same digest is the same operation: its
 *    existing outcome is returned (awaited while this process still runs
 *    it), never a second mutation. Any other actor or digest refuses
 *    `ORK_OPERATION_ID_REUSED`.
 * 2. *Lane validation*: generation and semantic preconditions against the
 *    lane-current snapshot. A refusal is a rejected receipt.
 * 3. *Committing transition* inside the authorization gate: credential, tier
 *    and graph availability rechecked, generation and preconditions
 *    rechecked, then the starting revision is captured from the current
 *    committed head and recorded with the checked credential. A revocation or
 *    suspension that entered the gate first rejects; one that comes after
 *    waits, and this write may finish.
 * 4. *Exactly one mutation* through the store's `server*` seam, which puts
 *    the operation marker in the content commit and reads the outcome back.
 * 5. *Finalization* in one protected transaction: receipt, audit, accepted
 *    head, publication target and recovery-needed sequence together. Then
 *    the snapshot moves.
 *
 * **Uncertainty closes write admission at once** and keeps it closed: an
 * `uncertain` store outcome, or a commit (or no-op) whose finalization did
 * not commit, latches this authority; the journal row stays committing or is
 * marked unknown, so a restart finds it and keeps writes closed too. Nothing
 * here retries, replays, or issues a fresh operation ID. Restart
 * reconciliation (`recovery.ts`) runs before any authority exists and
 * resolves what it can prove; an authority is created closed only if an
 * operation of its current generation is still unresolved after it.
 *
 * Only the store's `server*` methods are called. No legacy mutator, no
 * daemon dispatcher, no process or ATC execution is reachable from here.
 */

/** Test control at the lane's fault boundaries. Production passes none. */
export interface AuthorityFaults {
  /** Awaited inside the lane after the committing transition, before the store mutation. */
  beforeMutation?: (operationId: string) => void | Promise<void>;
  /** Replace the store's outcome — e.g. report a commit that landed as uncertain. */
  outcome?: (
    operationId: string,
    outcome: ServerMutationOutcome<unknown>,
  ) => ServerMutationOutcome<unknown> | Promise<ServerMutationOutcome<unknown>>;
  /** Called as the committed snapshot is (re)loaded inside the lane; throwing fails that load. */
  beforeLoad?: (revision: string) => void | Promise<void>;
  /** Inside the lane's finalization transactions. */
  finalize?: FinalizeFaults;
}

/** The immutable committed view reads are answered from. */
export interface CommittedSnapshot {
  readonly revision: string;
  readonly graph: Graph;
}

/**
 * One committed graph change, as the lane announces it to stream
 * subscribers: only a real content commit, finalized and reloaded — never a
 * no-op, a rejection, a `sync` request or publication news.
 */
export interface CommittedEvent {
  generation: string;
  /** The graph's stream sequence within this process (this service epoch): one per committed change. */
  sequence: number;
  previousRevision: string;
  revision: string;
  snapshot: CommittedSnapshot;
}

/** A stream subscriber's lane-side half. Called inside the lane; must not wait on it. */
export interface GraphEventListener {
  committed(event: CommittedEvent): void;
  /** The read view can no longer follow commits: the subscriber must end and resubscribe later. */
  lost(reason: 'snapshot-unavailable'): void;
}

/** What a subscription captured in one lane step, with the listener already installed. */
export interface SubscriptionBoundary {
  generation: string;
  sequence: number;
  snapshot: CommittedSnapshot;
  unsubscribe(): void;
}

/** A refusal with contract-safe details, and the receipt when the operation has one. */
export class GraphRefusal extends OrkError {
  constructor(
    message: string,
    code: ErrorCode,
    readonly details?: Record<string, unknown>,
    readonly receipt?: Receipt,
    /** The generation and revision the refusal describes, when safely known. */
    readonly at?: { generation: string; revision?: string },
  ) {
    super(message, code);
  }
}

export type WriteName = 'create' | 'setBody' | 'sync' | ClaimWriteName | ArtifactWriteName | StructuralOperation;

/** A write as GraphService prepared it: contract-validated arguments and their digest. */
export interface PreparedWrite {
  principal: Principal;
  operation: WriteName;
  args: Record<string, unknown>;
  digest: string;
}

/** A write's answer. Refusals and unknown outcomes are thrown as `GraphRefusal`, with their receipt. */
export interface WriteAnswer {
  receipt: Receipt;
  result: Record<string, unknown>;
  generation: string;
  revision: string;
}

export interface GraphAuthorityOptions {
  graphId: string;
  managed: ManagedStateService;
  authorizer: Authorizer;
  gate: AuthorizationGate;
  faults?: AuthorityFaults;
  queueLimit?: number;
  /**
   * Told after a finalization moved the graph's durable publication target:
   * a commit (`commit`) or a `sync` catch-up request (`sync`). A wake only —
   * the durable target is the publisher's source of truth.
   */
  onFinalized?: (graphId: string, how: 'commit' | 'sync') => void;
}

/** Map anything thrown to a contract code; codes outside the contract are unavailability. */
function contractCode(err: unknown): ErrorCode {
  const code = (err as OrkError)?.code;
  return isErrorCode(code) ? code : 'ORK_UNAVAILABLE';
}

/** Details a currently authorized reader may receive for a refusal: a body conflict's current text, a stale generation's current value. */
function detailsOf(err: unknown): Record<string, unknown> | undefined {
  if (err instanceof GraphRefusal) return err.details;
  if (err instanceof OrkObjectConflictError) return err.details;
  if (err instanceof OrkBodyConflictError) {
    return { nodeId: err.id, body: err.body, bodyVersion: err.bodyVersion, expectBodyVersion: err.expected };
  }
  return undefined;
}

const unknownMessage = 'the outcome of this operation is unknown; it is held for reconciliation — never resubmit it under a new ID';

export class GraphAuthority {
  readonly graphId: string;
  private tail: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private store: OrkStore | null = null;
  private current: CommittedSnapshot | null = null;
  private loading: Promise<CommittedSnapshot> | null = null;
  private writeClosed: string | null = null;
  private closing = false;
  /** Operations this process is running now, by operation ID. */
  private readonly inFlight = new Map<string, Promise<WriteAnswer>>();
  /** Committed changes announced in this process; a restart starts again under a new epoch. */
  private sequence = 0;
  private readonly listeners = new Set<GraphEventListener>();
  /** Set when a commit's snapshot could not be reloaded: the read view no longer follows commits. */
  private unstreamable = false;

  constructor(private readonly options: GraphAuthorityOptions) {
    this.graphId = options.graphId;
    let generation: string | undefined;
    try {
      generation = options.managed.generation(this.graphId);
    } catch {
      generation = undefined; // not enrolled: every unresolved row closes it
    }
    const unresolved = options.managed.metadata.read((db) => unresolvedOperations(db, this.graphId, generation));
    if (unresolved.length > 0) {
      this.writeClosed = `operation ${unresolved[0]!.operation_id} is ${unresolved[0]!.phase} and must be reconciled first`;
    }
  }

  private get metadata() {
    return this.options.managed.metadata;
  }

  /** Why writes are not admitted, or null. */
  get writeAdmission(): string | null {
    return this.closing ? 'the service is stopping' : this.writeClosed;
  }

  /** The current authority generation, read from the protected metadata. */
  generation(): string {
    return this.options.managed.generation(this.graphId);
  }

  /** One FIFO lane: `fn` runs after everything enqueued before it. */
  private lane<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Closed for reconciliation is recovery; closed because the service is stopping is unavailability. */
  private closedCode(): ErrorCode {
    return this.writeClosed === null && this.closing ? 'ORK_UNAVAILABLE' : ORK_RECOVERY_REQUIRED;
  }

  private closeWrites(reason: string): void {
    this.writeClosed ??= reason;
  }

  private async openStore(): Promise<OrkStore> {
    if (this.store !== null) return this.store;
    const graph = this.options.managed.graph(this.graphId);
    const format = this.metadata.read((db) =>
      Number(db.query<{ format: number | bigint }, [string]>('select format from graph_enrollment where graph_id = ?').get(this.graphId)?.format),
    );
    this.store = await graph.store(
      format === SERVER_MANIFEST_FORMAT ? { serverAuthority: { serviceId: this.options.managed.serviceId, graphId: this.graphId } } : {},
    );
    return this.store;
  }

  /** The accepted head the metadata records: the revision the clean worktree holds when no write is mid-lane. */
  private acceptedHead(): string {
    const row = this.metadata.read((db) =>
      db.query<{ accepted_head: string }, [string]>('select accepted_head from graph_enrollment where graph_id = ?').get(this.graphId),
    );
    if (row === null) throw new OrkError(`no graph ${this.graphId}`, 'ORK_GRAPH_NOT_FOUND');
    return row.accepted_head;
  }

  /** Load the snapshot. Only ever called inside the lane, when the worktree is the accepted head. */
  private async load(): Promise<CommittedSnapshot> {
    const store = await this.openStore();
    const revision = this.acceptedHead();
    await this.options.faults?.beforeLoad?.(revision);
    const graph = await store.load(true);
    this.current = Object.freeze({ revision, graph });
    return this.current;
  }

  /** The last immutable committed snapshot; the first one is loaded in the lane. */
  async snapshot(): Promise<CommittedSnapshot> {
    if (this.current !== null) return this.current;
    this.loading ??= this.lane(() => (this.current !== null ? Promise.resolve(this.current) : this.load())).finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  // ── the stream boundary ───────────────────────────────────────────────

  /**
   * Install a stream subscriber and capture what it starts from — the
   * immutable committed snapshot, the generation and the stream sequence —
   * as one step in the lane. A commit is announced from inside the lane
   * after its snapshot moved, so it is either already in this snapshot or
   * the listener hears it as the next sequence: never neither, never both.
   */
  subscribe(listener: GraphEventListener): Promise<SubscriptionBoundary> {
    return this.lane(async () => {
      if (this.unstreamable) {
        throw new GraphRefusal('the committed view cannot follow this graph until it is reconciled', 'ORK_UNAVAILABLE', {
          reason: 'snapshot-unavailable',
        });
      }
      const snapshot = this.current ?? (await this.load());
      const generation = this.generation();
      this.listeners.add(listener);
      return {
        generation,
        sequence: this.sequence,
        snapshot,
        unsubscribe: () => {
          this.listeners.delete(listener);
        },
      };
    });
  }

  /**
   * Announce one committed change. Only `run` calls this, inside the lane,
   * after the snapshot moved. The generation is the one the write was
   * checked against inside the lane — no further read that could fail after
   * the commit.
   */
  private announce(generation: string, previousRevision: string): void {
    this.sequence += 1;
    const event: CommittedEvent = {
      generation,
      sequence: this.sequence,
      previousRevision,
      revision: this.current!.revision,
      snapshot: this.current!,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener.committed(event);
      } catch {
        // A subscriber's failure is its own; the commit and the other subscribers stand.
      }
    }
  }

  /** The read view stopped following commits: every subscriber ends, and none may start. */
  private unfollow(): void {
    this.unstreamable = true;
    const listeners = [...this.listeners];
    this.listeners.clear();
    for (const listener of listeners) {
      try {
        listener.lost('snapshot-unavailable');
      } catch {
        // As above.
      }
    }
  }

  // ── writes ────────────────────────────────────────────────────────────

  /**
   * Reserve and run one write. Resolves with the committed answer; throws a
   * `GraphRefusal` carrying the receipt for a rejected or unknown outcome,
   * or a plain refusal (no receipt) when nothing was reserved.
   */
  write(prepared: PreparedWrite): Promise<WriteAnswer> {
    const { principal, operation, args, digest } = prepared;
    const operationId = args.operationId as string;
    const closed = this.writeAdmission;
    // An existing operation is answered whatever the admission: it is a read of its outcome.
    const existing = this.metadata.read((db) => readJournal(db, this.graphId, operationId));
    if (existing !== null) return this.replay(existing, prepared);
    // A request naming another authority generation is refused before anything is reserved. It may be the identical
    // retry of an operation a former authority accepted and a restore lost: a durable rejection of its ID here would
    // turn that loss into a false definite outcome and claim the ID for ever. Nothing is recorded; the ID stays
    // unknown. (A generation that moves while a reserved write is queued is still rejected in the lane.)
    const current = this.generation();
    if (args.expectGeneration !== current) {
      throw new GraphRefusal(
        'the authority generation has moved; refresh and reconcile',
        'ORK_STALE_GENERATION',
        { currentGeneration: current, ...this.restoredDetails() },
        undefined,
        { generation: current },
      );
    }
    if (closed !== null) {
      throw new GraphRefusal(`graph ${this.graphId} is not admitting writes: ${closed}`, this.closedCode(), { reason: 'write-admission-closed' });
    }
    const limit = this.options.queueLimit ?? DEFAULT_LIMITS.queuedOperationsPerGraph;
    if (this.queued >= limit) throw new GraphRefusal('too many operations are queued for this graph', 'ORK_LIMIT', { limit: 'admission' });

    const reserved = this.metadata.transact((db) => {
      const raced = readJournal(db, this.graphId, operationId);
      if (raced !== null) return { row: raced, inserted: false };
      insertReservation(db, {
        graphId: this.graphId,
        operationId,
        operation,
        actorId: principal.actorId,
        credentialId: principal.credentialId,
        requestDigest: digest,
        requestGeneration: args.expectGeneration as string,
        reservedNodeId: operation === 'create' || operation === 'closeout' ? newUlid() : null,
      });
      return { row: readJournal(db, this.graphId, operationId)!, inserted: true };
    });
    const row = reserved.row;
    if (!reserved.inserted) return this.replay(row, prepared);
    this.queued += 1;
    const run = this.lane(() => this.run(row, prepared)).finally(() => {
      this.queued -= 1;
      this.inFlight.delete(operationId);
    });
    this.inFlight.set(operationId, run);
    return run;
  }

  /** The same operation ID again: the same actor and digest get its outcome; anyone else is refused. */
  private async replay(row: JournalRow, prepared: PreparedWrite): Promise<WriteAnswer> {
    if (row.actor_id !== prepared.principal.actorId || row.request_digest !== prepared.digest || row.operation !== prepared.operation) {
      throw new GraphRefusal(
        `operation ID ${row.operation_id} names a different operation; choose a new ID for a new request`,
        'ORK_OPERATION_ID_REUSED',
      );
    }
    const running = this.inFlight.get(row.operation_id);
    if (running !== undefined) return running;
    return this.answerFromRow(row);
  }

  /** The outcome a journal row records, as a write answers it. */
  private answerFromRow(row: JournalRow): WriteAnswer {
    const receipt = receiptOf(row, this.inFlight.has(row.operation_id));
    if (receipt.state === 'committed') {
      return {
        receipt,
        result: JSON.parse(row.result ?? '{}') as Record<string, unknown>,
        generation: row.request_generation,
        revision: receipt.revision!,
      };
    }
    if (receipt.state === 'rejected') {
      const code = isErrorCode(receipt.errorCode) ? receipt.errorCode : 'ORK_UNAVAILABLE';
      // Proven by restart reconciliation never to have committed: definite, and named as such.
      const details = receipt.errorCode === ORK_INTERRUPTED ? { reason: 'interrupted-before-commit' } : undefined;
      throw new GraphRefusal(`operation ${row.operation_id} was rejected (${receipt.errorCode ?? code})`, code, details, receipt, {
        generation: row.request_generation,
      });
    }
    throw new GraphRefusal(unknownMessage, ORK_RECOVERY_REQUIRED, undefined, receipt, { generation: row.request_generation });
  }

  private reread(row: JournalRow): JournalRow {
    return this.metadata.read((db) => readJournal(db, row.graph_id, row.operation_id))!;
  }

  /** Lane-current generation, then the operation's own preconditions against the snapshot and what the lane observed. */
  private check(prepared: PreparedWrite, row: JournalRow, snapshot: CommittedSnapshot, observed: ArtifactObservation = {}): void {
    const generation = this.generation();
    if (prepared.args.expectGeneration !== generation) {
      throw new GraphRefusal('the authority generation has moved; refresh and reconcile', 'ORK_STALE_GENERATION', {
        currentGeneration: generation,
      });
    }
    const { graph } = snapshot;
    if (prepared.operation === 'setBody') {
      const nodeId = prepared.args.nodeId as string;
      const node = graph.get(nodeId);
      if (node === undefined) throw new GraphRefusal(`no node ${nodeId}`, 'ORK_NOT_FOUND');
      const current = bodyVersion(node.body);
      if (current !== prepared.args.expectBodyVersion) {
        throw new OrkBodyConflictError(nodeId, node.body, current, prepared.args.expectBodyVersion as string);
      }
    } else if (prepared.operation === 'create') {
      const type = prepared.args.type as string;
      const config = this.store!.config;
      if (!Object.hasOwn(config.types, type)) throw new GraphRefusal(`no type ${type}`, 'ORK_VALIDATION', { field: 'type', reason: 'unknown type' });
      // The operation layer's own refusal: generic create never authors an app-authored record.
      if (config.types[type]!.humanAuthored === false) {
        throw new GraphRefusal(`'${type}' records are app-authored; generic create will not author one`, 'ORK_VALIDATION', {
          field: 'type',
          reason: 'app-authored type',
        });
      }
      if (row.reserved_node_id === null) throw new OrkError('a create has no reserved node ID', ORK_RECOVERY_REQUIRED);
    } else if (isClaimWrite(prepared.operation)) {
      checkClaimWrite(prepared.operation, prepared.args, snapshot, row.reserved_node_id);
    } else if (isArtifactWrite(prepared.operation)) {
      checkArtifactWrite(prepared.operation, prepared.args, snapshot, observed);
    } else if (isStructuralOperation(prepared.operation)) {
      // The edit's own versions against the lane-current snapshot; the store compares them again in its queue.
      const edit = structuralEdit(prepared.operation, prepared.args);
      const node = graph.get(edit.nodeId);
      if (node === undefined) throw new GraphRefusal(`no node ${edit.nodeId}`, 'ORK_NOT_FOUND');
      assertStructuralPreconditions(node.fm, edit);
    }
  }

  /** Finalize rejected; if even that cannot be made durable, the answer is unknown. */
  private reject(row: JournalRow, err: unknown, revision: string | null): never {
    const code = contractCode(err);
    try {
      this.metadata.transact((db) => finalizeRejected(db, row, code, revision));
    } catch {
      throw new GraphRefusal(unknownMessage, ORK_RECOVERY_REQUIRED, undefined, receiptOf({ ...row, phase: 'unknown', error_code: ORK_RECOVERY_REQUIRED }, false), {
        generation: row.request_generation,
      });
    }
    const receipt = receiptOf(this.reread(row), false);
    throw new GraphRefusal((err as Error)?.message ?? code, code, detailsOf(err), receipt, {
      generation: row.request_generation,
      ...(revision === null ? {} : { revision }),
    });
  }

  /** Hold the outcome unknown: close writes first, then record it as far as the metadata allows. */
  private holdUnknown(row: JournalRow, why: string): never {
    this.closeWrites(`operation ${row.operation_id}: ${why}`);
    try {
      this.metadata.transact((db) => markUnknown(db, row, ORK_RECOVERY_REQUIRED));
    } catch {
      // The row stays committing: a restart still finds it unresolved.
    }
    throw new GraphRefusal(unknownMessage, ORK_RECOVERY_REQUIRED, { reason: 'outcome-unknown' }, receiptOf({ ...row, phase: 'unknown', error_code: ORK_RECOVERY_REQUIRED }, false), {
      generation: row.request_generation,
    });
  }

  private async run(reserved: JournalRow, prepared: PreparedWrite): Promise<WriteAnswer> {
    const { principal } = prepared;
    let row = reserved;
    let snapshot: CommittedSnapshot | null = this.current;
    // An artifact write's addressed layout, read once in the lane; nothing else writes the store until this settles.
    let observed: ArtifactObservation = {};
    try {
      const closed = this.writeAdmission;
      if (closed !== null) throw new GraphRefusal(`graph ${this.graphId} is not admitting writes: ${closed}`, this.closedCode());
      snapshot = this.current ?? (await this.load());
      if (isArtifactWrite(prepared.operation)) observed = await observeArtifactWrite(this.store!, prepared.operation, prepared.args);
      this.check(prepared, row, snapshot, observed);
      if (prepared.operation === 'sync') await this.checkSyncRevision(prepared.args, snapshot);
    } catch (err) {
      return this.reject(row, err, snapshot?.revision ?? null);
    }

    // The committing transition, inside the authorization gate.
    let starting: string | null = null;
    try {
      await this.options.gate.commitTransition(
        row.operation_id,
        () => {
          this.options.authorizer.recheck(principal, 'write', this.graphId);
          this.check(prepared, row, this.current!, observed);
        },
        () => {
          const head = this.current!.revision;
          this.metadata.transact((db) => markCommitting(db, this.graphId, row.operation_id, head, principal.credentialId));
          starting = head;
        },
      );
    } catch (err) {
      if (starting === null) return this.reject(this.reread(row), err, this.current!.revision);
      // Recorded as committing, then the gate's own bookkeeping failed: nothing has run.
    }
    row = this.reread(row);
    if (starting === null) return this.reject(row, new OrkError('the committing transition was not recorded', 'ORK_UNAVAILABLE'), this.current!.revision);
    const base: string = starting;

    if (prepared.operation === 'sync') return this.finishMetadataOnly(row, base);

    // Exactly one mutation, through the server seam.
    let outcome: ServerMutationOutcome<unknown>;
    try {
      await this.options.faults?.beforeMutation?.(row.operation_id);
      const identity: ServerMutationOptions = {
        operationId: row.operation_id,
        operation: row.operation,
        actorId: row.actor_id,
        generation: row.request_generation,
        requestDigest: row.request_digest,
        expectRevision: base,
      };
      const store = this.store!;
      if (prepared.operation === 'create') {
        outcome = await store.serverCreateNode(row.reserved_node_id!, createInput(prepared.args), identity);
      } else if (isClaimWrite(prepared.operation)) {
        outcome = await mutateClaimWrite(store, prepared.operation, prepared.args, row.reserved_node_id, identity);
      } else if (isArtifactWrite(prepared.operation)) {
        outcome = await mutateArtifactWrite(store, prepared.operation, prepared.args, identity);
      } else if (isStructuralOperation(prepared.operation)) {
        outcome = await store.serverEditNode(structuralEdit(prepared.operation, prepared.args), identity);
      } else {
        const a = prepared.args;
        outcome = await store.serverSetBody(a.nodeId as string, a.body as string, a.expectBodyVersion as string, identity);
      }
      if (this.options.faults?.outcome !== undefined) outcome = await this.options.faults.outcome(row.operation_id, outcome);
    } catch (err) {
      return this.holdUnknown(row, `the mutation threw (${(err as Error)?.message ?? err})`);
    }

    switch (outcome.outcome) {
      case 'precommit-failure':
        return this.reject(row, outcome.error, outcome.revision ?? base);
      case 'uncertain':
        return this.holdUnknown(row, `the store could not establish the outcome: ${outcome.error.message}`);
      case 'noop': {
        if (outcome.revision !== base) return this.holdUnknown(row, `a no-op answered at ${outcome.revision}, not the starting ${base}`);
        const result = describe(prepared.operation, outcome.result);
        try {
          this.metadata.transact((db) =>
            finalizeCommitted(db, row, { changed: false, revision: base, affectedIds: [], result }, undefined, this.options.faults?.finalize),
          );
        } catch (err) {
          return this.holdUnknown(row, `the no-op's receipt was not made durable (${(err as Error).message})`);
        }
        return { receipt: receiptOf(this.reread(row), false), result: liveResult(prepared.operation, result, outcome.result), generation: row.request_generation, revision: base };
      }
      case 'committed': {
        if (outcome.parentRevision !== base || outcome.marker.parentRevision !== base || outcome.marker.operationId !== row.operation_id) {
          return this.holdUnknown(row, `the commit ${outcome.revision} is not on the starting revision ${base}`);
        }
        const result = describe(prepared.operation, outcome.result);
        const affectedIds = outcome.marker.affectedIds;
        try {
          this.options.managed.recordAcceptedHead(this.graphId, base, outcome.revision, (db) =>
            finalizeCommitted(db, row, { changed: true, revision: outcome.revision, affectedIds, result }, undefined, this.options.faults?.finalize),
          );
        } catch (err) {
          return this.holdUnknown(row, `committed at ${outcome.revision} but not finalized (${(err as Error).message})`);
        }
        this.notify('commit');
        try {
          await this.load();
        } catch (err) {
          // The outcome is durable; only the read view could not move. Writes wait for a reload that works.
          this.closeWrites(`the committed snapshot could not be reloaded: ${(err as Error).message}`);
          // Subscribers cannot be shown this commit: they end rather than skip it.
          this.unfollow();
        }
        if (!this.unstreamable) {
          // The reloaded view must be exactly this commit; anything else is a chain subscribers cannot follow.
          if (this.current!.revision === outcome.revision) this.announce(row.request_generation, base);
          else this.unfollow();
        }
        return {
          receipt: receiptOf(this.reread(row), false),
          result: liveResult(prepared.operation, result, outcome.result),
          generation: row.request_generation,
          revision: outcome.revision,
        };
      }
    }
  }

  /**
   * A metadata-only outcome — the shape `sync` has: its receipt, audit,
   * publication target at the accepted revision and recovery-needed sequence
   * in one transaction; no graph commit and no event. Its result names the
   * accepted revision and the target it scheduled — never a publication
   * outcome, which the publisher reports separately.
   */
  private finishMetadataOnly(row: JournalRow, base: string): WriteAnswer {
    const result = { acceptedRevision: base, scheduledTarget: base };
    try {
      this.metadata.transact((db) =>
        finalizeCommitted(db, row, { changed: false, revision: base, affectedIds: [], result }, undefined, this.options.faults?.finalize),
      );
    } catch (err) {
      return this.holdUnknown(row, `the metadata-only outcome was not made durable (${(err as Error).message})`);
    }
    this.notify('sync');
    return { receipt: receiptOf(this.reread(row), false), result, generation: row.request_generation, revision: base };
  }

  /** Wake publication; a wake is an optimization and never fails a write. */
  private notify(how: 'commit' | 'sync'): void {
    try {
      this.options.onFinalized?.(this.graphId, how);
    } catch {
      // The durable target stands; the publisher's scan finds it.
    }
  }

  /**
   * A requested `sync` revision must be this graph's accepted history: the
   * accepted head or an ancestor of it. The target is always the accepted
   * head, so an older request never moves it backwards.
   */
  private async checkSyncRevision(args: Record<string, unknown>, snapshot: CommittedSnapshot): Promise<void> {
    const wanted = args.revision as string | undefined;
    if (wanted === undefined || wanted === snapshot.revision) return;
    const { seam, repository } = this.options.managed.graph(this.graphId);
    // Present here, and nothing reachable from it is outside the accepted head.
    const contained =
      (await seam.gitOk(repository, 'cat-file', '-e', `${wanted}^{commit}`)) &&
      (await seam.git(repository, 'rev-list', '-n1', `${snapshot.revision}..${wanted}`).catch(() => 'unknown')) === '';
    if (!contained) {
      throw new GraphRefusal('that revision is not in this graph\'s accepted history', 'ORK_NOT_FOUND', { field: 'revision' });
    }
  }

  // ── recovery checkpoint barrier ───────────────────────────────────────

  /**
   * Hold this graph's lane for the recovery checkpoint barrier
   * (`checkpoint.ts`): resolves, with the release, once everything enqueued
   * before it has settled; writes enqueued meanwhile wait behind it until
   * released. It only occupies a lane step — the write path, snapshot and
   * events are untouched — and the holder releases it promptly.
   */
  hold(): Promise<() => void> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    return new Promise((entered) => {
      void this.lane(async () => {
        entered(release);
        await released;
      });
    });
  }

  // ── receipts ──────────────────────────────────────────────────────────

  /** The receipt for an operation ID on this graph, or `ORK_OPERATION_NOT_FOUND`. A read: no resubmission. */
  receipt(operationId: string): Receipt {
    const row = this.metadata.read((db) => readJournal(db, this.graphId, operationId));
    if (row === null) {
      const restored = this.restoredDetails();
      throw new GraphRefusal(
        `no operation ${operationId} is recorded for this graph; that is not proof a lost request never ran across a restore`,
        'ORK_OPERATION_NOT_FOUND',
        // On a restored graph, machine-readably: an operation the restored checkpoint does not hold is unknown, not absent.
        restored.restored === undefined ? undefined : { outcome: 'unknown', ...restored },
      );
    }
    return receiptOf(row, this.inFlight.has(operationId));
  }

  /**
   * Safe, machine-readable provenance of the restore this graph's authority
   * came from, when it did: the restore, the checkpoint it restored, when it
   * was activated and what the restore knew about changes accepted after it.
   * Empty for a graph that was never restored.
   */
  private restoredDetails(): { restored?: Record<string, unknown> } {
    const row = this.metadata.read((db) =>
      db
        .query<{ at: string; detail: string }, [string]>("select at, detail from registration_event where graph_id = ? and event = 'restored' order by position desc limit 1")
        .get(this.graphId),
    );
    if (row === null) return {};
    let detail: Record<string, unknown>;
    try {
      detail = JSON.parse(row.detail) as Record<string, unknown>;
    } catch {
      detail = {};
    }
    const pick = (k: string) => (typeof detail[k] === 'string' ? { [k]: detail[k] } : {});
    return {
      restored: {
        restoredAt: row.at,
        ...pick('restoreId'),
        ...pick('checkpointId'),
        ...pick('mode'),
        ...pick('acceptedAfterCheckpoint'),
      },
    };
  }

  /** Stop admitting writes and let everything in the lane settle. */
  async close(): Promise<void> {
    this.closing = true;
    await this.tail;
  }
}

/** A create's store input from its contract arguments; null bindings mean "not set". */
function createInput(args: Record<string, unknown>): CreateNodeInput {
  const input: CreateNodeInput = { type: args.type as string, title: args.title as string };
  if (args.body !== undefined) input.body = args.body as string;
  if (args.status !== undefined) input.status = args.status as string;
  if (args.parent !== undefined) input.parent = args.parent as string;
  if (args.edges !== undefined) input.edges = args.edges as CreateNodeInput['edges'];
  if (args.meta !== undefined) input.meta = args.meta as Record<string, unknown>;
  if (args.bindings !== undefined) {
    const bindings = Object.fromEntries(Object.entries(args.bindings as Record<string, unknown>).filter(([, v]) => v !== null));
    if (Object.keys(bindings).length > 0) input.bindings = bindings as CreateNodeInput['bindings'];
  }
  return input;
}

/** A live write answer: the descriptor, plus the node a node write produced. An artifact write's answer is its descriptor. */
function liveResult(operation: WriteName, result: Record<string, unknown>, outcome: unknown): Record<string, unknown> {
  return isArtifactWrite(operation) ? result : { ...result, node: nodeView(outcome as OrkNode) };
}

/**
 * A node as reads and write answers show it: its frontmatter, canonical body,
 * bodyVersion and every structural version token. No file path.
 */
export function nodeView(node: OrkNode): Record<string, unknown> {
  return { fm: node.fm, body: canonicalBody(node.body), bodyVersion: bodyVersion(node.body), versions: nodeVersions(node.fm) };
}

/** The result descriptor a journal keeps: identities and versions, never a body or an artifact's content. */
function describe(operation: WriteName, outcome: unknown): Record<string, unknown> {
  if (isArtifactWrite(operation)) return describeArtifactWrite(operation, outcome as Parameters<typeof describeArtifactWrite>[1]);
  const node = outcome as OrkNode;
  if (isClaimWrite(operation)) return describeClaimWrite(operation, node);
  return { nodeId: node.fm.id, bodyVersion: bodyVersion(node.body), ...(operation === 'create' ? { type: node.fm.type } : {}) };
}
