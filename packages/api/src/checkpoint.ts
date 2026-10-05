import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { newUlid } from '@ork/core';
import type { ManagedStateService } from '@ork/core/managed-state';
import { canonicalJson } from '@ork/core/remote';
import type { CheckpointRequest, CheckpointTarget } from '@ork/core/supervised';
import { OrkError } from '@ork/core/types';
import { realClock, retryDelay, type PublicationClock, type PublicationConfig } from './publication.js';

/**
 * The Checkpointer — automatic private recovery checkpoints (specification
 * `01M44SZ5ZZ` §11, §6, §9; rulings `01M42P64PD`, `01M42P6BKR`,
 * `01M42P6CQ4`). A recovery checkpoint pairs a pinned graph revision with a
 * versioned, private, non-secret export of the service metadata about that
 * graph, both verified on the graph's configured private recovery target.
 *
 * **Durable obligations are the source of truth.** Every transaction that
 * changes something a checkpoint includes — graph finalization (commit,
 * no-op, rejection, held unknown, marker recovery), `sync`, registration,
 * access/suspension, configuration, import provenance, credential and OAuth
 * audit outcomes — advances its graph's `recovery_sequence.needed` in that
 * same transaction (`advanceGraphRecoveryNeeded`, `advanceRecoveryNeeded`,
 * generically, whatever the operation). This worker compares `needed` with
 * `covered` and works until they meet. Its own bookkeeping (in-flight
 * checkpoint, failures, retry time, last recoverable checkpoint) advances
 * nothing, so a completed checkpoint never schedules another.
 *
 * **Cadence.** One coalesced pass at a time, service-wide. A graph commit
 * wakes it after at most thirty seconds (`CHECKPOINT_COALESCE_MS`) from the
 * oldest uncovered wake; `sync` wakes it at once. Failed graphs retry on
 * their own durable backoff (five seconds to five minutes). Wakes are an
 * optimization: `start()` scans after restart reconciliation, and a durable
 * scan every thirty seconds (`CHECKPOINT_SCAN_MS`) catches metadata-only
 * changes nothing woke it for and any lost timer.
 *
 * **One pass**:
 *
 * 1. *Barrier and capture.* Every eligible graph — a configured private
 *    recovery target, lifecycle active (connected or suspended: suspension
 *    does not stop the administrator's export of known clean history), work
 *    outstanding, no checkpoint already in flight, not backing off — has its
 *    write lane held (`hold`): everything already queued drains and new
 *    writes wait. Then one protected metadata transaction, serialized with
 *    every registration, credential and finalization transaction, rechecks
 *    each graph (no committing or unknown operation, write admission open,
 *    graph ready), captures its accepted head and `needed` sequence, writes
 *    its export file and records the immutable checkpoint and its parts and
 *    each graph's in-flight checkpoint. The lanes are released.
 * 2. *Upload* each in-flight part, independently: the pinned revision gets a
 *    create-only local ref; the export and manifest become commits with the
 *    checkpoint's own date; the immutable checkpoint graph and export refs
 *    are pushed to the private recovery repository and verified there; only
 *    then the final manifest naming every ref, object and hash is pushed —
 *    its immutable ref and the recovery branch, fast-forward only — and
 *    verified.
 * 3. *Complete* every part verified in this pass in one durable transaction:
 *    each part completed, each graph's last recoverable checkpoint and its
 *    `covered` sequence moved to the captured sequence — never further,
 *    so edits after capture stay pending for the next pass.
 *
 * A failed or partial upload records a failure and keeps the part in flight:
 * the previous recoverable checkpoint stays current and nothing claims a
 * backup. A restart resumes the pinned part (its export file is checked
 * against its recorded hash) and never captures newer content under its ID.
 * One graph's failure never blocks or clears another's work.
 */

/** New checkpoint construction coalesces for at most this long while work is unblocked. */
export const CHECKPOINT_COALESCE_MS = 30_000;
/** The durable scan's period: a lost wake or a metadata-only change is found within it. */
export const CHECKPOINT_SCAN_MS = 30_000;
/** How long the barrier waits for a graph's lane to drain before leaving it to the next pass. */
export const BARRIER_WAIT_MS = 5_000;
/** One pass's uploads, end to end. */
export const CHECKPOINT_DEADLINE_MS = 300_000;
/** The export document's schema version. */
export const EXPORT_SCHEMA = 1;

const EXPORT_KIND = 'ork-recovery-export';
/** The durable reason a recovery target that is not (or no longer) private is blocked. */
export const RECOVERY_NOT_PRIVATE = 'recovery-target-not-private';
const MANIFEST_KIND = 'ork-recovery-manifest';

/** Where a checkpoint step is, for test control at every upload and finalization boundary. */
export type CheckpointStep = 'pin' | 'artifacts' | 'verify-artifacts' | 'manifest' | 'verify-manifest' | 'complete';

/** Test control. Production passes none. */
export interface CheckpointHooks {
  /** Inside the barrier: every selected lane is held, before the capture transaction. */
  inBarrier?: (graphIds: readonly string[]) => void | Promise<void>;
  /** After the capture is durable and the lanes are released, before any upload. */
  afterCapture?: (checkpointId: string, graphIds: readonly string[]) => void | Promise<void>;
  /** Before each upload step of one part. Throwing fails that part at that boundary. */
  before?: (step: CheckpointStep, graphId: string, checkpointId: string) => void | Promise<void>;
  /** After a push's remote inspection decided what to push, immediately before the push itself: a racer's window. */
  beforePush?: (graphId: string, refs: readonly string[]) => void | Promise<void>;
  /** Inside the completion transaction, before it commits. Throwing fails it. */
  completing?: (checkpointIds: readonly string[]) => void;
}

/** The write lanes the barrier holds (`GraphService`). */
export interface CheckpointLanes {
  /** Hold each graph's lane once everything queued before has settled; graphs not held within `waitMs` are left out. */
  hold(graphIds: readonly string[], waitMs: number): Promise<{ held: string[]; release(): void }>;
  /** Why a graph's writes are closed for reconciliation, or null. */
  writeAdmission(graphId: string): string | null;
}

export interface CheckpointerOptions {
  managed: ManagedStateService;
  /** The publication transport and connector credentials; absent: nothing uploads, obligations are kept. */
  config: PublicationConfig | null;
  lanes: CheckpointLanes;
  clock?: PublicationClock;
  hooks?: CheckpointHooks;
  log?: (record: CheckpointLogRecord) => void;
  /** Real-time bound on one pass's uploads; default `CHECKPOINT_DEADLINE_MS`. */
  deadlineMs?: number;
  /** The durable scan period; default `CHECKPOINT_SCAN_MS`; 0 disables it (tests drive `wake`). */
  scanMs?: number;
  /** How long the barrier waits for a lane; default `BARRIER_WAIT_MS`. */
  barrierWaitMs?: number;
}

/** Diagnostics: never a credential, URL, path or Git output. */
export interface CheckpointLogRecord {
  graphId: string;
  checkpointId?: string;
  outcome: 'captured' | 'completed' | 'failed' | 'abandoned' | 'skipped';
  reason?: string;
}

export type RecoveryState = 'not-configured' | 'blocked' | 'idle' | 'covered' | 'pending' | 'in-flight' | 'retrying';

/**
 * Recovery status, separately from acceptance and publication: the
 * recovery-needed and covered sequences, any checkpoint in flight, and the
 * last recoverable checkpoint. `upToDate` is true only when every included
 * change through `needed` is covered by a verified checkpoint.
 */
export interface RecoveryStatus {
  state: RecoveryState;
  target: { repositoryId: string; ref: string } | null;
  recoveryNeededSequence: number;
  recoveryCoveredSequence: number;
  upToDate: boolean;
  failures: number;
  reason?: string;
  retryAt?: string;
  lastAttemptAt?: string;
  inFlight?: { checkpointId: string; sequence: number; revision: string };
  lastRecoverable?: { checkpointId: string; sequence: number; revision: string; manifestCommit: string; at: string };
}

/** What one pass did. */
export interface PassReport {
  captured: string | null;
  completed: string[];
  failed: Array<{ graphId: string; reason: string }>;
  abandoned: Array<{ graphId: string; reason: string }>;
  cancelled?: true;
}

class PassCancelled extends Error {
  constructor(readonly reason: 'deadline' | 'stopping') {
    super(reason);
  }
}

class PartFailure extends Error {
  constructor(
    readonly reason: string,
    readonly abandon = false,
  ) {
    super(reason);
  }
}

interface CandidateRow {
  graph_id: string;
  needed: number | bigint;
  covered: number | bigint;
  retry_at: string | null;
  failures: number | bigint | null;
}

interface PartRow {
  checkpoint_id: string;
  graph_id: string;
  captured_sequence: number | bigint;
  revision: string;
  provenance_generation: string;
  format: number | bigint;
  recovery_repository_id: string;
  recovery_ref: string;
  previous_manifest: string | null;
  export_sha256: string;
  export_bytes: number | bigint;
  created_at: string;
  service_id: string;
  installation_id: string | null;
  failures: number | bigint | null;
  retry_at: string | null;
}

interface Verified {
  part: PartRow;
  exportCommit: string;
  manifestCommit: string;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const FULL_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The remote immutable refs of one part, and the recovery branch. */
export function checkpointRefs(checkpointId: string, graphId: string): { graph: string; export: string; manifest: string } {
  const base = `refs/ork-recovery/checkpoints/${checkpointId}/${graphId}`;
  return { graph: `${base}/graph`, export: `${base}/export`, manifest: `${base}/manifest` };
}

/** A graph's own checkpoint file: `<graph root>/checkpoints/`, the one directory core's checkpoint capability reads from. */
export function checkpointFile(graphRoot: string, checkpointId: string, kind: 'export' | 'manifest'): string {
  return join(graphRoot, 'checkpoints', `${checkpointId}.${kind}.json`);
}

/** Write a checkpoint file once: owner-only, exclusive, fsynced with its directory. An existing file must hold exactly these bytes. */
function writeOnce(path: string, bytes: string): void {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const d = lstatSync(dir);
  if (!d.isDirectory() || (d.mode & 0o077) !== 0) throw new OrkError('the checkpoint directory is not an owner-only directory', 'ORK_UNAVAILABLE');
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (readFileSync(path, 'utf8') !== bytes) throw new PartFailure('checkpoint-file-mismatch', true);
    return;
  }
  try {
    const buffer = Buffer.from(bytes, 'utf8');
    let at = 0;
    while (at < buffer.length) at += writeSync(fd, buffer, at, buffer.length - at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dfd = openSync(dir, 'r');
  try {
    fsyncSync(dfd);
  } finally {
    closeSync(dfd);
  }
}

const num = (v: number | bigint | null | undefined): number => Number(v ?? 0);
const parse = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

/**
 * The export of one graph at capture, read inside the capture transaction.
 * Selected-graph isolation: this graph's registration, access, enrollment,
 * publication configuration, import provenance, registration history,
 * terminal receipts and tombstones, its checkpoint history and its audit
 * rows, plus service-wide non-secret facts — principals, credential records
 * without their hashes, and audit outcomes that belong to no graph. Nothing
 * of any other graph or repository; no key hash, no OAuth state (its
 * database is never read), no App secret, stream ticket, device draft,
 * cache or presence. The generation is provenance only.
 */
export function buildExport(db: Database, input: { checkpointId: string; createdAt: string; serviceId: string; graphId: string }): Record<string, unknown> {
  const { graphId } = input;
  const one = <T>(sql: string, ...params: string[]): T | null => db.query<T, string[]>(sql).get(...params);
  const all = <T>(sql: string, ...params: string[]): T[] => db.query<T, string[]>(sql).all(...params);
  const reg = one<Record<string, unknown>>('select * from graph_registration where graph_id = ?', graphId);
  const enrollment = one<Record<string, unknown>>('select format, branch, accepted_head, generation, enrolled_at from graph_enrollment where graph_id = ?', graphId);
  if (reg === null || enrollment === null) throw new OrkError(`graph ${graphId} is not registered and enrolled`, 'ORK_GRAPH_NOT_FOUND');
  const access = one<Record<string, unknown>>('select access_state, reason, changed_at from graph_access where graph_id = ?', graphId);
  const publication = one<Record<string, unknown>>(
    'select target_revision, published_revision, paused_reason, paused_remote, paused_at, last_published_at from graph_publication where graph_id = ?',
    graphId,
  );
  const sequence = one<{ needed: number | bigint }>('select needed from recovery_sequence where scope = ?', `graph:${graphId}`);
  const imported = one<Record<string, unknown>>('select * from graph_import where graph_id = ?', graphId);
  const service = one<Record<string, unknown>>('select service_id, initialized_at, initialized_by from service_identity where singleton = 1');
  return {
    kind: EXPORT_KIND,
    schema: EXPORT_SCHEMA,
    checkpointId: input.checkpointId,
    createdAt: input.createdAt,
    service: {
      serviceId: input.serviceId,
      initializedAt: service?.initialized_at ?? null,
      initializedBy: service?.initialized_by ?? null,
      migrations: all<{ name: string }>('select name from ork_migration_ledger order by position').map((r) => r.name),
    },
    graph: {
      graphId,
      registration: {
        provider: reg.provider,
        repositoryId: reg.repository_id,
        displayOwner: reg.display_owner,
        displayName: reg.display_name,
        installationId: reg.installation_id,
        forkOf: reg.fork_of,
        lifecycle: reg.lifecycle,
        lifecycleReason: reg.lifecycle_reason,
        storage: reg.storage,
        importId: reg.import_id,
        importMode: reg.import_mode,
        verificationHealth: reg.verification_health,
        verificationReason: reg.verification_reason,
        lastVerifiedAt: reg.last_verified_at,
        publication: reg.publication_ref === null ? null : { ref: reg.publication_ref },
        recovery:
          reg.recovery_repository_id === null
            ? null
            : { repositoryId: reg.recovery_repository_id, ref: reg.recovery_ref, installationId: reg.recovery_installation_id },
        registeredAt: reg.registered_at,
        verifiedAt: reg.verified_at,
        activatedAt: reg.activated_at,
      },
      access: access === null ? { state: 'connected', reason: null, changedAt: null } : { state: access.access_state, reason: access.reason, changedAt: access.changed_at },
      enrollment: {
        format: Number(enrollment.format),
        branch: enrollment.branch,
        acceptedHead: enrollment.accepted_head,
        enrolledAt: enrollment.enrolled_at,
        // Provenance only: a restore allocates a fresh generation and never reuses this one.
        obsoleteGeneration: enrollment.generation,
      },
      pinned: { revision: enrollment.accepted_head, recoveryNeededSequence: num(sequence?.needed) },
      publication:
        publication === null
          ? null
          : {
              targetRevision: publication.target_revision,
              publishedRevision: publication.published_revision,
              pausedReason: publication.paused_reason,
              pausedRemote: publication.paused_remote,
              pausedAt: publication.paused_at,
              lastPublishedAt: publication.last_published_at,
            },
      import:
        imported === null
          ? null
          : {
              importId: imported.import_id,
              manifestDigest: imported.manifest_digest,
              sourceHead: imported.source_head,
              bundleSha256: imported.bundle_sha256,
              phase: imported.phase,
              importedHead: imported.imported_head,
              candidateHead: imported.candidate_head,
              reason: imported.reason,
              boundAt: imported.bound_at,
              verifiedAt: imported.verified_at,
            },
      registrationEvents: all<Record<string, unknown>>('select position, at, event, detail from registration_event where graph_id = ? order by position', graphId).map((e) => ({
        position: Number(e.position),
        at: e.at,
        event: e.event,
        detail: parse(e.detail as string),
      })),
      // Terminal receipts and their deduplication tombstones: identities, digests and outcomes, never a body.
      operations: all<Record<string, unknown>>(
        `select * from operation_journal where graph_id = ? and phase in ('committed', 'rejected') order by reserved_at, operation_id`,
        graphId,
      ).map((o) => ({
        operationId: o.operation_id,
        operation: o.operation,
        actorId: o.actor_id,
        credentialId: o.credential_id,
        committingCredentialId: o.committing_credential_id,
        requestDigest: o.request_digest,
        requestGeneration: o.request_generation,
        reservedNodeId: o.reserved_node_id,
        startingRevision: o.starting_revision,
        state: o.phase,
        changed: o.changed === null ? null : Number(o.changed) === 1,
        affectedIds: parse(o.affected_ids as string),
        terminalRevision: o.terminal_revision,
        result: parse(o.result as string | null),
        errorCode: o.error_code,
        reservedAt: o.reserved_at,
        committingAt: o.committing_at,
        finishedAt: o.finished_at,
      })),
      checkpoints: all<Record<string, unknown>>(
        `select p.checkpoint_id, p.captured_sequence, p.revision, p.manifest_commit, p.finished_at from recovery_checkpoint_part p
         where p.graph_id = ? and p.phase = 'completed' order by p.checkpoint_id`,
        graphId,
      ).map((c) => ({
        checkpointId: c.checkpoint_id,
        sequence: Number(c.captured_sequence),
        revision: c.revision,
        manifestCommit: c.manifest_commit,
        completedAt: c.finished_at,
      })),
    },
    principals: all<Record<string, unknown>>('select actor_id, label, created_at from principal order by actor_id').map((p) => ({
      actorId: p.actor_id,
      label: p.label,
      createdAt: p.created_at,
    })),
    // Credential records without any hash: who held which tier when, never restorable access.
    credentials: all<Record<string, unknown>>(
      'select credential_id, actor_id, tier, issued_at, revoked_at, revoked_reason, replaces from credential order by credential_id',
    ).map((c) => ({
      credentialId: c.credential_id,
      actorId: c.actor_id,
      tier: c.tier,
      issuedAt: c.issued_at,
      revokedAt: c.revoked_at,
      revokedReason: c.revoked_reason,
      replaces: c.replaces,
    })),
    // This graph's audit, and service-wide outcomes that name no graph. Another graph's rows, and graph actions
    // recorded without a graph (a refused registration of some repository), are not this graph's to carry.
    audit: all<Record<string, unknown>>(
      `select * from audit_event where graph_id = ? or (graph_id is null and action not like 'graph.%') order by position`,
      graphId,
    ).map((a) => ({
      position: Number(a.position),
      at: a.at,
      action: a.action,
      outcome: a.outcome,
      administrator: a.administrator,
      actorId: a.actor_id,
      credentialId: a.credential_id,
      graphId: a.graph_id,
      errorCode: a.error_code,
      detail: parse(a.detail as string),
    })),
  };
}

/** The export's bytes, refused if any stored key hash appears in it (defense in depth: hashes are never exported). */
function exportBytes(db: Database, doc: Record<string, unknown>): string {
  const bytes = `${canonicalJson(doc)}\n`;
  const hashes = db.query<{ h: string }, []>('select secret_hash as h from credential where secret_hash is not null').all();
  for (const { h } of hashes) if (bytes.includes(h)) throw new PartFailure('export-secret');
  return bytes;
}

/** The final manifest of one part: every ref, object and hash a restore needs, in the order it would check them. */
export function manifestDocument(part: PartRow, exportBlob: string, exportCommit: string): Record<string, unknown> {
  const refs = checkpointRefs(part.checkpoint_id, part.graph_id);
  return {
    kind: MANIFEST_KIND,
    schema: EXPORT_SCHEMA,
    checkpointId: part.checkpoint_id,
    serviceId: part.service_id,
    graphId: part.graph_id,
    createdAt: part.created_at,
    capturedSequence: num(part.captured_sequence),
    graph: { ref: refs.graph, revision: part.revision, format: num(part.format) },
    export: { ref: refs.export, commit: exportCommit, path: 'export.json', blob: exportBlob, sha256: part.export_sha256, bytes: num(part.export_bytes) },
    manifestRef: refs.manifest,
    recoveryRef: part.recovery_ref,
    previousManifest: part.previous_manifest,
  };
}

interface Lane {
  timer: unknown;
  dueAt: number | null;
  running: Promise<PassReport> | null;
  abort: AbortController | null;
  again: boolean;
  pendingSince: number | null;
}

export class Checkpointer {
  private readonly clock: PublicationClock;
  private readonly lane: Lane = { timer: null, dueAt: null, running: null, abort: null, again: false, pendingSince: null };
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(private readonly options: CheckpointerOptions) {
    this.clock = options.clock ?? realClock;
  }

  private get metadata() {
    return this.options.managed.metadata;
  }

  get configured(): boolean {
    return this.options.config !== null;
  }

  // ── scheduling ──────────────────────────────────────────────────────

  /** After restart reconciliation: resume in-flight checkpoints and outstanding obligations from durable state. */
  start(): void {
    if (this.options.config === null) return;
    this.scheduleFromDurable('now');
    const scanMs = this.options.scanMs ?? CHECKPOINT_SCAN_MS;
    if (scanMs > 0) {
      this.scanTimer = setInterval(() => {
        if (this.lane.running === null && this.lane.dueAt === null) this.scheduleFromDurable('now');
      }, scanMs);
      this.scanTimer.unref?.();
    }
  }

  /** An included change was made durable. `commit`: coalesce up to thirty seconds. `sync`: now. */
  wake(_graphId: string, how: 'commit' | 'sync'): void {
    if (this.stopped || this.options.config === null) return;
    const now = this.clock.now();
    if (how === 'sync') {
      this.schedule(now);
      return;
    }
    this.lane.pendingSince ??= now;
    this.schedule(this.lane.pendingSince + CHECKPOINT_COALESCE_MS, true);
  }

  private schedule(at: number, keepEarlier = false): void {
    if (this.stopped) return;
    const lane = this.lane;
    if (lane.running !== null) {
      if (!keepEarlier) lane.again = true;
      return;
    }
    if (at <= this.clock.now()) {
      void this.runNow().catch(() => undefined);
      return;
    }
    if (lane.dueAt !== null && (keepEarlier ? lane.dueAt <= at : lane.dueAt === at)) return;
    if (lane.timer !== null) this.clock.clearTimer(lane.timer);
    lane.dueAt = at;
    lane.timer = this.clock.setTimer(() => {
      lane.timer = null;
      lane.dueAt = null;
      void this.runNow().catch(() => undefined);
    }, Math.max(0, at - this.clock.now()));
  }

  /** When the durable state next needs a pass: an in-flight part at its retry time, else an uncovered graph after coalescing. */
  private nextDue(mode: 'now' | 'coalesce'): number | null {
    const now = this.clock.now();
    let due: number | null = null;
    const consider = (t: number) => {
      due = due === null ? t : Math.min(due, t);
    };
    for (const part of this.inFlightParts()) consider(part.retry_at === null ? now : Math.max(now, Date.parse(part.retry_at)));
    const candidates = this.candidates(Number.POSITIVE_INFINITY);
    if (candidates.length > 0) {
      const base = mode === 'now' ? now : (this.lane.pendingSince ??= now) + CHECKPOINT_COALESCE_MS;
      for (const c of candidates) consider(Math.max(base, c.retry_at === null ? 0 : Date.parse(c.retry_at)));
    }
    return due;
  }

  private scheduleFromDurable(mode: 'now' | 'coalesce'): void {
    let due: number | null;
    try {
      due = this.nextDue(mode);
    } catch {
      return; // metadata unavailable: the next scan looks again
    }
    if (due !== null) this.schedule(due, true);
  }

  /** Run one pass now (or join the one running). */
  runNow(): Promise<PassReport> {
    const lane = this.lane;
    if (lane.running !== null) return lane.running;
    if (lane.timer !== null) {
      this.clock.clearTimer(lane.timer);
      lane.timer = null;
      lane.dueAt = null;
    }
    lane.pendingSince = null;
    lane.again = false;
    const abort = new AbortController();
    lane.abort = abort;
    const deadline = realClock.setTimer(() => abort.abort('deadline'), this.options.deadlineMs ?? CHECKPOINT_DEADLINE_MS);
    const run = this.pass(abort.signal).finally(() => {
      realClock.clearTimer(deadline);
      lane.abort = null;
      lane.running = null;
      if (this.stopped) return;
      if (lane.again) this.schedule(this.clock.now());
      else this.scheduleFromDurable('coalesce');
    });
    lane.running = run;
    return run;
  }

  /** Resolves once no pass is running. */
  async settled(): Promise<void> {
    while (this.lane.running !== null) await this.lane.running.catch(() => undefined);
  }

  /** Stop scheduling; cancel a running pass's remote children. Its parts stay in flight for the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.scanTimer !== null) clearInterval(this.scanTimer);
    if (this.lane.timer !== null) this.clock.clearTimer(this.lane.timer);
    this.lane.timer = null;
    this.lane.dueAt = null;
    this.lane.abort?.abort('stopping');
    await this.lane.running?.catch(() => undefined);
  }

  // ── durable reads ───────────────────────────────────────────────────

  /** Graphs a new capture may select now (`before` bounds their retry time). */
  private candidates(before: number): CandidateRow[] {
    return this.metadata.read((db) =>
      db
        .query<CandidateRow, []>(
          `select r.graph_id, s.needed, s.covered, c.retry_at, c.failures
           from graph_registration r
           join graph_enrollment e on e.graph_id = r.graph_id
           join recovery_sequence s on s.scope = 'graph:' || r.graph_id
           left join graph_checkpoint c on c.graph_id = r.graph_id
           where r.recovery_repository_id is not null and r.lifecycle = 'active' and s.needed > s.covered
             and c.inflight_checkpoint_id is null
           order by r.graph_id`,
        )
        .all()
        .filter((c) => c.retry_at === null || Date.parse(c.retry_at) <= before),
    );
  }

  private inFlightParts(graphId?: string): PartRow[] {
    return this.metadata.read((db) =>
      db
        .query<PartRow, string[]>(
          `select p.*, k.created_at, k.service_id, r.recovery_installation_id as installation_id, c.failures, c.retry_at
           from graph_checkpoint c
           join recovery_checkpoint_part p on p.checkpoint_id = c.inflight_checkpoint_id and p.graph_id = c.graph_id
           join recovery_checkpoint k on k.checkpoint_id = p.checkpoint_id
           left join graph_registration r on r.graph_id = c.graph_id
           where p.phase = 'captured'${graphId === undefined ? '' : ' and c.graph_id = ?'}
           order by c.graph_id`,
        )
        .all(...(graphId === undefined ? [] : [graphId])),
    );
  }

  // ── one pass ────────────────────────────────────────────────────────

  private async pass(signal: AbortSignal): Promise<PassReport> {
    const report: PassReport = { captured: null, completed: [], failed: [], abandoned: [] };
    try {
      if (this.options.config === null) return report;
      const candidates = this.candidates(this.clock.now()).map((c) => c.graph_id);
      if (candidates.length > 0) {
        try {
          report.captured = await this.capture(candidates, report);
        } catch {
          // Nothing was recorded: the obligations stand and the next pass captures again.
          for (const graphId of candidates) report.failed.push({ graphId, reason: 'capture-failed' });
        }
      }
      if (report.captured !== null) await this.options.hooks?.afterCapture?.(report.captured, this.partsOf(report.captured));
      const now = this.clock.now();
      const due = this.inFlightParts().filter((p) => p.retry_at === null || Date.parse(p.retry_at) <= now);
      const verified: Verified[] = [];
      for (const part of due) {
        if (signal.aborted) throw new PassCancelled(signal.reason as 'deadline' | 'stopping');
        try {
          verified.push(await this.upload(part, signal));
        } catch (err) {
          if (err instanceof PassCancelled) throw err;
          const failure = err instanceof PartFailure ? err : new PartFailure(safeReason(err));
          if (failure.abandon) {
            this.abandon(part, failure.reason);
            report.abandoned.push({ graphId: part.graph_id, reason: failure.reason });
          } else {
            this.fail(part.graph_id, failure.reason, part.failures);
            report.failed.push({ graphId: part.graph_id, reason: failure.reason });
          }
        }
      }
      if (verified.length > 0) {
        for (const v of verified) {
          try {
            await this.options.hooks?.before?.('complete', v.part.graph_id, v.part.checkpoint_id);
          } catch {
            this.fail(v.part.graph_id, 'complete-failed', v.part.failures);
            report.failed.push({ graphId: v.part.graph_id, reason: 'complete-failed' });
            return report;
          }
        }
        if (this.complete(verified)) report.completed.push(...verified.map((v) => v.part.graph_id));
        else for (const v of verified) report.failed.push({ graphId: v.part.graph_id, reason: 'complete-failed' });
      }
      return report;
    } catch (err) {
      if (err instanceof PassCancelled) {
        // Nothing recorded for a stop; a deadline is an ordinary failure on the backoff for every part still in flight.
        if (err.reason === 'deadline') for (const p of this.inFlightParts()) this.fail(p.graph_id, 'deadline', p.failures);
        return { ...report, cancelled: true };
      }
      throw err;
    }
  }

  private partsOf(checkpointId: string): string[] {
    return this.metadata.read((db) =>
      db.query<{ graph_id: string }, [string]>('select graph_id from recovery_checkpoint_part where checkpoint_id = ? order by graph_id').all(checkpointId).map((r) => r.graph_id),
    );
  }

  /**
   * The barrier: hold the selected graphs' lanes, then capture in one
   * protected transaction, then release. Answers the checkpoint ID, or null
   * when no graph was eligible after all.
   */
  private async capture(candidates: string[], report: PassReport): Promise<string | null> {
    const holds = await this.options.lanes.hold(candidates, this.options.barrierWaitMs ?? BARRIER_WAIT_MS);
    try {
      if (holds.held.length === 0) return null;
      await this.options.hooks?.inBarrier?.(holds.held);
      const checkpointId = newUlid();
      const createdAt = iso(this.clock.now());
      const serviceId = this.options.managed.serviceId;
      const roots = new Map<string, string>();
      const skipped: Array<{ graphId: string; reason: string }> = [];
      for (const graphId of holds.held) {
        const closed = this.options.lanes.writeAdmission(graphId);
        if (closed !== null) {
          skipped.push({ graphId, reason: 'recovery-required' });
          continue;
        }
        try {
          roots.set(graphId, dirname(this.options.managed.graph(graphId).repository));
        } catch {
          skipped.push({ graphId, reason: 'graph-unavailable' });
        }
      }
      const captured: string[] = [];
      this.metadata.transact((db) => {
        for (const graphId of roots.keys()) {
          const row = db
            .query<{ needed: number | bigint; covered: number | bigint; lifecycle: string; recovery_repository_id: string | null; recovery_ref: string | null; inflight: string | null; accepted_head: string; generation: string; format: number | bigint }, [string]>(
              `select s.needed, s.covered, r.lifecycle, r.recovery_repository_id, r.recovery_ref, c.inflight_checkpoint_id as inflight,
                      e.accepted_head, e.generation, e.format
               from graph_registration r join graph_enrollment e on e.graph_id = r.graph_id
               join recovery_sequence s on s.scope = 'graph:' || r.graph_id
               left join graph_checkpoint c on c.graph_id = r.graph_id where r.graph_id = ?`,
            )
            .get(graphId);
          if (row === null || row.lifecycle !== 'active' || row.recovery_repository_id === null || row.inflight !== null || num(row.needed) <= num(row.covered)) continue;
          // Operation uncertainty is resolved before a graph enters a checkpoint: a committing or unknown operation keeps it out.
          const unresolved = db
            .query<{ n: number | bigint }, [string]>("select count(*) as n from operation_journal where graph_id = ? and phase in ('committing', 'unknown')")
            .get(graphId);
          if (num(unresolved?.n) > 0) {
            skipped.push({ graphId, reason: 'unresolved-operations' });
            continue;
          }
          const previous = db
            .query<{ m: string | null }, [string]>('select last_manifest_commit as m from graph_checkpoint where graph_id = ?')
            .get(graphId);
          let bytes: string;
          try {
            bytes = exportBytes(db, buildExport(db, { checkpointId, createdAt, serviceId, graphId }));
          } catch (err) {
            skipped.push({ graphId, reason: err instanceof PartFailure ? err.reason : 'export-failed' });
            continue;
          }
          writeOnce(checkpointFile(roots.get(graphId)!, checkpointId, 'export'), bytes);
          if (captured.length === 0) {
            db.query('insert into recovery_checkpoint (checkpoint_id, service_id, export_schema, created_at) values (?, ?, ?, ?)').run(checkpointId, serviceId, EXPORT_SCHEMA, createdAt);
          }
          db.query(
            `insert into recovery_checkpoint_part (checkpoint_id, graph_id, captured_sequence, revision, provenance_generation, format,
               recovery_repository_id, recovery_ref, previous_manifest, export_sha256, export_bytes, phase)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'captured')`,
          ).run(
            checkpointId,
            graphId,
            num(row.needed),
            row.accepted_head,
            row.generation,
            num(row.format),
            row.recovery_repository_id,
            row.recovery_ref!,
            previous?.m ?? null,
            sha256(bytes),
            Buffer.byteLength(bytes),
          );
          db.query(
            `insert into graph_checkpoint (graph_id, inflight_checkpoint_id, inflight_sequence, inflight_revision) values (?, ?, ?, ?)
             on conflict (graph_id) do update set inflight_checkpoint_id = excluded.inflight_checkpoint_id,
               inflight_sequence = excluded.inflight_sequence, inflight_revision = excluded.inflight_revision,
               failures = 0, retry_at = null, failure_reason = null`,
          ).run(graphId, checkpointId, num(row.needed), row.accepted_head);
          captured.push(graphId);
        }
      });
      for (const s of skipped) {
        this.fail(s.graphId, s.reason, null);
        report.failed.push(s);
      }
      for (const graphId of captured) this.note({ graphId, checkpointId, outcome: 'captured' });
      return captured.length > 0 ? checkpointId : null;
    } finally {
      holds.release();
    }
  }

  /** `work`, unless the pass is cancelled first. */
  private async within<T>(signal: AbortSignal, work: Promise<T> | T): Promise<T> {
    const cancelled = () => new PassCancelled(signal.reason as 'deadline' | 'stopping');
    if (signal.aborted) throw cancelled();
    let onAbort: (() => void) | null = null;
    try {
      const value = await Promise.race([
        Promise.resolve(work),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(cancelled());
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (signal.aborted) throw cancelled();
      return value;
    } finally {
      if (onAbort !== null) signal.removeEventListener('abort', onAbort);
    }
  }

  /** Upload and verify one pinned part. Throws `PartFailure`. */
  private async upload(part: PartRow, signal: AbortSignal): Promise<Verified> {
    const config = this.options.config!;
    const hooks = this.options.hooks;
    const at = (step: CheckpointStep) => this.within(signal, hooks?.before?.(step, part.graph_id, part.checkpoint_id));
    let graph: ReturnType<ManagedStateService['graph']>;
    try {
      graph = this.options.managed.graph(part.graph_id);
    } catch {
      throw new PartFailure('graph-unavailable');
    }
    const root = dirname(graph.repository);
    const git = async (request: CheckpointRequest, what: string): Promise<string> => {
      const result = await this.within(signal, graph.checkpoint(request, { signal }));
      if (result.code !== 0) throw new PartFailure(request.kind === 'push' || request.kind === 'inspect' ? transportReason(result.stderr) : `${what}-failed`);
      return result.stdout;
    };

    // The pinned export must be exactly the captured one; otherwise this ID can never complete.
    const exportPath = checkpointFile(root, part.checkpoint_id, 'export');
    let exportText: string;
    try {
      exportText = readFileSync(exportPath, 'utf8');
    } catch {
      throw new PartFailure('export-lost', true);
    }
    if (sha256(exportText) !== part.export_sha256) throw new PartFailure('export-lost', true);

    if (part.installation_id === null) throw new PartFailure('unregistered');
    const access = await this.within(signal, config.credentials.access(part.recovery_repository_id, part.installation_id));
    if (access.kind === 'degraded') throw new PartFailure(`provider-${access.reason}`);
    if (access.kind === 'not-granted') throw new PartFailure('recovery-access-not-granted');
    // Private now, by the provider's current answer — not only at registration. A recovery repository made public (or
    // transferred somewhere public) receives nothing: the obligation stays, blocked, with a durable reason.
    if (access.private !== true) throw new PartFailure(RECOVERY_NOT_PRIVATE);
    const target: CheckpointTarget = {
      transport: config.transport,
      repository: config.transport.scheme === 'file' ? `${part.recovery_repository_id}.git` : `${access.owner}/${access.name}`,
    };
    const credential = access.credential;

    // Local pins: created once, never moved. A pin that names something else means this ID cannot complete.
    await at('pin');
    const local = new Map(
      (await git({ kind: 'local-refs', checkpointId: part.checkpoint_id }, 'local-refs'))
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => l.split(' ') as [string, string]),
    );
    const pin = async (name: 'graph' | 'export' | 'manifest', revision: string) => {
      const existing = local.get(`refs/ork-recovery/checkpoints/${part.checkpoint_id}/${name}`);
      if (existing === revision) return;
      if (existing !== undefined) throw new PartFailure('pin-mismatch', true);
      await git({ kind: 'pin', checkpointId: part.checkpoint_id, name, revision }, 'pin');
    };
    if (!(await this.within(signal, graph.seam.gitOk(graph.repository, 'cat-file', '-e', `${part.revision}^{commit}`)))) {
      throw new PartFailure('revision-missing', true);
    }
    await pin('graph', part.revision);
    const exportBlob = (await git({ kind: 'store-file', file: exportPath }, 'store-export')).trim();
    const date = part.created_at;
    // A commit's private index is this worker's scratch file: removed here, whatever the commit's outcome.
    const commit = async (request: Extract<CheckpointRequest, { kind: 'commit' }>, what: string): Promise<string> => {
      try {
        return (await git(request, what)).trim();
      } finally {
        try {
          unlinkSync(join(root, 'checkpoints', `${part.checkpoint_id}.index`));
        } catch (err) {
          // Absent is fine (a failed first step wrote none); anything else is left for the next commit's reset.
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.note({ graphId: part.graph_id, checkpointId: part.checkpoint_id, outcome: 'skipped', reason: 'index-cleanup' });
        }
      }
    };
    const exportCommit = await commit(
      { kind: 'commit', checkpointId: part.checkpoint_id, entries: [{ name: 'export.json', blob: exportBlob }], message: `Ork recovery export ${part.checkpoint_id}\n`, date },
      'export-commit',
    );
    if (!FULL_ID.test(exportBlob) || !FULL_ID.test(exportCommit)) throw new PartFailure('export-commit-failed');
    await pin('export', exportCommit);
    const manifestText = `${canonicalJson(manifestDocument(part, exportBlob, exportCommit))}\n`;
    const manifestPath = checkpointFile(root, part.checkpoint_id, 'manifest');
    writeOnce(manifestPath, manifestText);
    const manifestBlob = (await git({ kind: 'store-file', file: manifestPath }, 'store-manifest')).trim();
    const manifestCommit = await commit(
      {
        kind: 'commit',
        checkpointId: part.checkpoint_id,
        entries: [
          { name: 'export.json', blob: exportBlob },
          { name: 'manifest.json', blob: manifestBlob },
        ],
        ...(part.previous_manifest === null ? {} : { parent: part.previous_manifest }),
        message: `Ork recovery checkpoint ${part.checkpoint_id}\n\nOrk-Graph: ${part.graph_id}\nOrk-Revision: ${part.revision}\nOrk-Sequence: ${num(part.captured_sequence)}\n`,
        date,
      },
      'manifest-commit',
    );
    if (!FULL_ID.test(manifestCommit)) throw new PartFailure('manifest-commit-failed');
    await pin('manifest', manifestCommit);

    const refs = checkpointRefs(part.checkpoint_id, part.graph_id);
    const inspect = async (names: string[]): Promise<Map<string, string>> => {
      const out = await git({ kind: 'inspect', target, refs: names, credential }, 'inspect');
      const found = new Map<string, string>();
      for (const line of out.split('\n')) {
        const tab = line.indexOf('\t');
        if (tab < 0) continue;
        const ref = line.slice(tab + 1);
        if (!names.includes(ref)) continue;
        if (found.has(ref)) throw new PartFailure('remote-malformed');
        found.set(ref, line.slice(0, tab));
      }
      return found;
    };
    // Every update is leased by core: an immutable ref must still be absent, the branch still what was observed.
    const push = async (updates: Array<{ revision: string; ref: string; expect: string | null }>) => {
      await this.within(signal, hooks?.beforePush?.(part.graph_id, updates.map((u) => u.ref)));
      const result = await this.within(signal, graph.checkpoint({ kind: 'push', target, updates, credential }, { signal }));
      if (result.code === 0) return;
      // A rejected update: something else is there, or moved since inspection. Never forced; the obligation stays pending.
      if (/^!\t/m.test(result.stdout)) throw new PartFailure('remote-rejected');
      throw new PartFailure(transportReason(result.stderr));
    };

    // The immutable graph and export refs: created once, never moved.
    const before = await inspect([refs.graph, refs.export, refs.manifest, part.recovery_ref]);
    for (const [ref, want] of [
      [refs.graph, part.revision],
      [refs.export, exportCommit],
      [refs.manifest, manifestCommit],
    ] as const) {
      const there = before.get(ref);
      if (there !== undefined && there !== want) throw new PartFailure('remote-checkpoint-conflict');
    }
    await at('artifacts');
    if (before.get(refs.graph) !== part.revision || before.get(refs.export) !== exportCommit) {
      await push([
        ...(before.get(refs.graph) === part.revision ? [] : [{ revision: part.revision, ref: refs.graph, expect: null }]),
        ...(before.get(refs.export) === exportCommit ? [] : [{ revision: exportCommit, ref: refs.export, expect: null }]),
      ]);
    }
    await at('verify-artifacts');
    const artifacts = await inspect([refs.graph, refs.export]);
    if (artifacts.get(refs.graph) !== part.revision || artifacts.get(refs.export) !== exportCommit) throw new PartFailure('upload-unverified');

    // The final manifest, only after its artifacts are verified there: its immutable ref and the recovery branch,
    // which may only move forward from this graph's previous manifest.
    const branch = before.get(part.recovery_ref);
    if (branch !== undefined && branch !== manifestCommit && branch !== part.previous_manifest) throw new PartFailure('recovery-ref-divergent');
    await at('manifest');
    if (before.get(refs.manifest) !== manifestCommit || branch !== manifestCommit) {
      await push([
        ...(before.get(refs.manifest) === manifestCommit ? [] : [{ revision: manifestCommit, ref: refs.manifest, expect: null }]),
        ...(branch === manifestCommit ? [] : [{ revision: manifestCommit, ref: part.recovery_ref, expect: branch ?? null }]),
      ]);
    }
    await at('verify-manifest');
    const final = await inspect([refs.graph, refs.export, refs.manifest, part.recovery_ref]);
    if (
      final.get(refs.graph) !== part.revision ||
      final.get(refs.export) !== exportCommit ||
      final.get(refs.manifest) !== manifestCommit ||
      final.get(part.recovery_ref) !== manifestCommit
    ) {
      throw new PartFailure('upload-unverified');
    }
    return { part, exportCommit, manifestCommit };
  }

  // ── durable outcomes ────────────────────────────────────────────────

  /**
   * The recoverable-checkpoint pointer and each graph's covered sequence,
   * last, in one transaction after remote verification. Covered moves to the
   * captured sequence only — later changes stay pending.
   */
  private complete(verified: Verified[]): boolean {
    const at = iso(this.clock.now());
    const ids = [...new Set(verified.map((v) => v.part.checkpoint_id))];
    try {
      this.metadata.transact((db) => {
        for (const { part, exportCommit, manifestCommit } of verified) {
          const done = db
            .query(
              `update recovery_checkpoint_part set phase = 'completed', export_commit = ?, manifest_commit = ?, finished_at = ?
               where checkpoint_id = ? and graph_id = ? and phase = 'captured'`,
            )
            .run(exportCommit, manifestCommit, at, part.checkpoint_id, part.graph_id).changes;
          if (done !== 1) throw new Error('the checkpoint part moved');
          const moved = db
            .query(
              `update graph_checkpoint set inflight_checkpoint_id = null, inflight_sequence = null, inflight_revision = null,
                 failures = 0, retry_at = null, failure_reason = null, last_attempt_at = ?, last_checkpoint_id = ?, last_sequence = ?,
                 last_revision = ?, last_manifest_commit = ?, last_completed_at = ?
               where graph_id = ? and inflight_checkpoint_id = ?`,
            )
            .run(at, part.checkpoint_id, num(part.captured_sequence), part.revision, manifestCommit, at, part.graph_id, part.checkpoint_id).changes;
          if (moved !== 1) throw new Error('the graph checkpoint moved');
          db.query('update recovery_sequence set covered = max(covered, ?) where scope = ? and needed >= ?').run(
            num(part.captured_sequence),
            `graph:${part.graph_id}`,
            num(part.captured_sequence),
          );
        }
        for (const id of ids) {
          db.query(
            `update recovery_checkpoint set completed_at = ? where checkpoint_id = ? and completed_at is null
               and not exists (select 1 from recovery_checkpoint_part where checkpoint_id = ? and phase = 'captured')`,
          ).run(at, id, id);
        }
        this.options.hooks?.completing?.(ids);
      });
    } catch {
      // Nothing completed: every part stays in flight, its remote artifacts verified again by the next pass.
      for (const v of verified) this.fail(v.part.graph_id, 'complete-failed', v.part.failures);
      return false;
    }
    for (const v of verified) this.note({ graphId: v.part.graph_id, checkpointId: v.part.checkpoint_id, outcome: 'completed' });
    return true;
  }

  /** Bookkeeping only: failures, retry time and reason. Advances no sequence. */
  private fail(graphId: string, reason: string, failuresBefore: number | bigint | null): void {
    const now = this.clock.now();
    try {
      this.metadata.transact((db) => {
        const current = num(
          db.query<{ f: number | bigint }, [string]>('select failures as f from graph_checkpoint where graph_id = ?').get(graphId)?.f ?? failuresBefore,
        );
        const failures = current + 1;
        db.query(
          `insert into graph_checkpoint (graph_id, failures, retry_at, failure_reason, last_attempt_at) values (?, ?, ?, ?, ?)
           on conflict (graph_id) do update set failures = excluded.failures, retry_at = excluded.retry_at,
             failure_reason = excluded.failure_reason, last_attempt_at = excluded.last_attempt_at`,
        ).run(graphId, failures, iso(now + retryDelay(failures)), reason, iso(now));
      });
    } catch {
      // Bookkeeping that could not be made durable changes nothing: the obligation stands.
    }
    this.note({ graphId, outcome: 'failed', reason });
  }

  /** A part that can never complete under its ID (its pinned export or local pin is not what was captured): settled, and a new pass captures afresh. */
  private abandon(part: PartRow, reason: string): void {
    const at = iso(this.clock.now());
    try {
      this.metadata.transact((db) => {
        db.query(
          `update graph_checkpoint set inflight_checkpoint_id = null, inflight_sequence = null, inflight_revision = null,
             failure_reason = ?, last_attempt_at = ? where graph_id = ? and inflight_checkpoint_id = ?`,
        ).run(reason, at, part.graph_id, part.checkpoint_id);
        db.query(`update recovery_checkpoint_part set phase = 'abandoned', reason = ?, finished_at = ? where checkpoint_id = ? and graph_id = ? and phase = 'captured'`).run(
          reason,
          at,
          part.checkpoint_id,
          part.graph_id,
        );
      });
    } catch {
      // Still in flight; the next pass tries again.
    }
    this.note({ graphId: part.graph_id, checkpointId: part.checkpoint_id, outcome: 'abandoned', reason });
  }

  private note(record: CheckpointLogRecord): void {
    try {
      this.options.log?.(record);
    } catch {
      // Diagnostics never change an outcome.
    }
  }

  // ── status ──────────────────────────────────────────────────────────

  /** Safe recovery status for a currently authorized reader of the graph. */
  status(graphId: string): RecoveryStatus {
    const row = this.metadata.read((db) =>
      db
        .query<Record<string, unknown>, [string]>(
          `select e.graph_id, r.lifecycle, r.recovery_repository_id, r.recovery_ref, s.needed, s.covered, c.*
           from graph_enrollment e
           left join graph_registration r on r.graph_id = e.graph_id
           left join recovery_sequence s on s.scope = 'graph:' || e.graph_id
           left join graph_checkpoint c on c.graph_id = e.graph_id
           where e.graph_id = ?`,
        )
        .get(graphId),
    );
    if (row === null) throw new OrkError(`no graph ${graphId}`, 'ORK_GRAPH_NOT_FOUND');
    const needed = num(row.needed as number | null);
    const covered = num(row.covered as number | null);
    const failures = num(row.failures as number | null);
    const status: RecoveryStatus = {
      state: 'idle',
      target: row.recovery_repository_id == null ? null : { repositoryId: row.recovery_repository_id as string, ref: row.recovery_ref as string },
      recoveryNeededSequence: needed,
      recoveryCoveredSequence: covered,
      upToDate: covered >= needed && row.last_checkpoint_id != null,
      failures,
      ...(row.last_attempt_at == null ? {} : { lastAttemptAt: row.last_attempt_at as string }),
      ...(row.inflight_checkpoint_id == null
        ? {}
        : { inFlight: { checkpointId: row.inflight_checkpoint_id as string, sequence: num(row.inflight_sequence as number), revision: row.inflight_revision as string } }),
      ...(row.last_checkpoint_id == null
        ? {}
        : {
            lastRecoverable: {
              checkpointId: row.last_checkpoint_id as string,
              sequence: num(row.last_sequence as number),
              revision: row.last_revision as string,
              manifestCommit: row.last_manifest_commit as string,
              at: row.last_completed_at as string,
            },
          }),
    };
    const reason = row.failure_reason == null ? {} : { reason: row.failure_reason as string };
    const retry = row.retry_at == null ? {} : { retryAt: row.retry_at as string };
    if (status.target === null) return { ...status, state: 'not-configured', upToDate: false };
    if (row.lifecycle !== 'active') return { ...status, state: 'blocked', reason: 'not-active' };
    if (this.options.config === null) return { ...status, state: 'blocked', reason: 'no-transport' };
    // Not private: nothing is uploaded until the provider again answers private; the obligation is kept.
    if (row.failure_reason === RECOVERY_NOT_PRIVATE) return { ...status, state: 'blocked', reason: RECOVERY_NOT_PRIVATE, ...retry };
    if (status.inFlight !== undefined) return { ...status, state: failures > 0 ? 'retrying' : 'in-flight', ...reason, ...retry };
    if (covered >= needed) return { ...status, state: status.lastRecoverable === undefined ? 'idle' : 'covered' };
    if (failures > 0) return { ...status, state: 'retrying', ...reason, ...retry };
    return { ...status, state: 'pending' };
  }
}

/** Classify a failed remote child without echoing its output. */
function transportReason(stderr: string): string {
  if (/authentication|could not read Username|401|403|denied|permission/i.test(stderr)) return 'remote-auth';
  if (/not found|does not appear to be a git repository|repository .* not found|no such/i.test(stderr)) return 'remote-missing';
  return 'transport';
}

/** A thrown error as a safe reason code: never its message. */
function safeReason(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  if (code === 'ORK_ADMISSION_CLOSED' || code === 'ORK_RUNNER_UNAVAILABLE' || code === 'ORK_GIT_CONFIG') return 'graph-unavailable';
  if (code === 'ORK_GIT_REFUSED') return 'checkpoint-refused';
  return 'internal-error';
}
