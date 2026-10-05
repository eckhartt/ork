import type { Database } from 'bun:sqlite';
import type { ManagedStateService } from '@ork/core/managed-state';
import { OrkError } from '@ork/core/types';
import { recordAudit, type AdministratorIdentity } from './credentials.js';
import type { DegradedReason } from './github.js';
import { advanceGraphRecoveryNeeded } from './registry.js';

/**
 * The Publisher — automatic graph publication and `sync` catch-up from
 * durable target obligations (specification `01M44SZ5ZZ` §11; rulings
 * `01M439ZKWB`, `01M42P6CQ4`).
 *
 * **The durable target is the source of truth.** Every accepted edit's
 * finalization transaction (and every `sync`, and every marker-recovered
 * commit) sets its graph's `graph_publication.target_revision`; this worker
 * compares it with `published_revision` and works until they match. Wakes
 * after transactions are only an optimization: `start()` scans every target
 * after restart reconciliation, so a lost notification, a lost timer or a
 * crash at any point leaves nothing undone — the next scan finds it.
 *
 * **Cadence.** One lane per graph, one attempt at a time. A new accepted edit
 * is coalesced for at most five seconds (`COALESCE_MS`) before its push; a
 * failed attempt retries with exponential backoff from five seconds to five
 * minutes (`retryDelay`), its next time durable; `sync` wakes the lane at
 * once, whatever the backoff. A divergence pause waits for an administrator.
 *
 * **One attempt**, for the target pinned at its start:
 *
 * 1. The registration must configure a publication ref, be active and be
 *    connected; the service must configure a transport. Otherwise the graph
 *    is blocked or not configured, with its obligation retained.
 * 2. Fresh App evidence and a short-lived connector credential for the
 *    stable repository (`PublicationCredentialSource`). Indeterminate
 *    evidence degrades publication only; a negative answer is handed to the
 *    registry's authoritative access check (`confirmAccess`), which alone can
 *    suspend — this worker never suspends, and never touches write admission.
 * 3. Inspect the configured remote ref through the graph's supervised
 *    publication capability (`ls-remote`). Absent, or a commit this graph's
 *    history has that is an ancestor of the pinned target: push. Equal:
 *    already published. A remote commit this graph does not have, one that
 *    is not an ancestor, or any other surprise: **pause** with the remote
 *    head recorded. Nothing is fetched, pulled, rebased, merged or adopted.
 * 4. Push exactly `target:ref` with a plain refspec — Git refuses anything
 *    but a fast-forward. A rejected push is a race: inspect again (a bounded
 *    number of times) and decide again; never force.
 * 5. Inspect again. Only when the remote ref is verified to be the pinned
 *    target does `published_revision` become that target — never the newer
 *    accepted head an edit made meanwhile, which stays pending. An attempt
 *    that did not verify is never recorded as published.
 *
 * **Bounded.** A whole attempt — evidence, inspections, push and
 * verification — has one deadline (`ATTEMPT_DEADLINE_MS` by default). At the
 * deadline its connector request is abandoned and its Git child is stopped
 * under the still-supervising runner, and the attempt is a durable
 * `deadline` failure on the ordinary backoff: a remote that trickles bytes
 * forever cannot hold a lane, or the service's stop, indefinitely. `stop()`
 * cancels a running attempt the same way and records nothing: the target
 * still differs from the published revision, so the next start resumes it.
 *
 * Worker bookkeeping (failures, retry time, pause, timestamps) advances no
 * recovery-needed sequence; an administrator's resume is audited and does.
 */

/** New graph pushes coalesce for at most this long while work is unblocked. */
export const COALESCE_MS = 5_000;
export const RETRY_MIN_MS = 5_000;
export const RETRY_MAX_MS = 300_000;
/** Inspections after a rejected push before the attempt counts as failed. */
const RACE_ROUNDS = 3;
/** One attempt, end to end, unless configured otherwise. */
export const ATTEMPT_DEADLINE_MS = 120_000;

/** Why a running attempt was cut short. */
type CancelReason = 'deadline' | 'stopping';

class AttemptCancelled extends Error {
  constructor(readonly reason: CancelReason) {
    super(reason);
  }
}

/** The backoff before retry number `failures` (1-based): 5 s, 10 s, 20 s, … capped at 5 min. */
export function retryDelay(failures: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.max(0, Math.min(failures - 1, 16)));
}

type ManagedGraph = ReturnType<ManagedStateService['graph']>;
type PublicationRequest = Parameters<ManagedGraph['publication']>[0];
type PublicationCredential = NonNullable<PublicationRequest['credential']>;
/** The administrator-configured transport: `https` to one host, or `file` fixture remotes under one root. */
export type PublicationTransport = PublicationRequest['target']['transport'];

/** What the connector answers before an attempt: the stable repository's current name and a short-lived credential, or why not. */
export type PublicationAccess =
  | {
      kind: 'granted';
      owner: string;
      name: string;
      credential: PublicationCredential;
      /** The provider's current visibility of the repository; checkpoints upload only to one positively private. */
      private?: boolean;
    }
  | { kind: 'not-granted'; reason: string }
  | { kind: 'degraded'; reason: DegradedReason };

/** The private connector credentials publication uses. Never a data key, never caller-supplied. */
export interface PublicationCredentialSource {
  access(repositoryId: string, installationId: string): Promise<PublicationAccess>;
}

/** Timers over an injectable clock: tests drive time; production uses real timers. */
export interface PublicationClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export const realClock: PublicationClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Test control at an attempt's boundaries. Production passes none. */
export interface PublicationHooks {
  /** After inspection decided a push is safe, before it runs. */
  beforePush?: (graphId: string, target: string) => void | Promise<void>;
  /** After the push answered, before the remote is verified. */
  afterPush?: (graphId: string, target: string, code: number | null) => void | Promise<void>;
  /** After verification, before the published revision is recorded. */
  beforeRecord?: (graphId: string, target: string) => void | Promise<void>;
}

export interface PublicationConfig {
  transport: PublicationTransport;
  credentials: PublicationCredentialSource;
}

export interface PublisherOptions {
  managed: ManagedStateService;
  /** Absent: no graph publishes; obligations are retained and status says why. */
  config: PublicationConfig | null;
  /** The registry's authoritative access check for one graph (it alone may suspend). */
  confirmAccess?: (graphId: string) => Promise<unknown>;
  clock?: PublicationClock;
  hooks?: PublicationHooks;
  /** Diagnostics: one record per attempt outcome. Never a credential, URL or raw Git output. */
  log?: (record: PublicationLogRecord) => void;
  /**
   * The whole-attempt deadline in real time, default `ATTEMPT_DEADLINE_MS`.
   * Not on `clock`: it bounds how long a real child and connector call may
   * run, whatever the scheduling clock says.
   */
  attemptDeadlineMs?: number;
}

export type PauseReason = 'remote-ahead' | 'remote-divergent' | 'remote-unexpected';

/** How one attempt ended. */
export type AttemptOutcome =
  | { kind: 'idle' }
  | { kind: 'published'; revision: string; pushed: boolean }
  | { kind: 'paused'; reason: PauseReason; remote: string }
  | { kind: 'failed'; reason: string; retryAt: string }
  | { kind: 'blocked'; reason: string; retryAt?: string }
  /** Stopped by `stop()`: nothing recorded; the durable target resumes at the next start. */
  | { kind: 'cancelled'; reason: 'stopping' };

export interface PublicationLogRecord {
  graphId: string;
  outcome: AttemptOutcome['kind'];
  reason?: string;
  target?: string;
}

export type PublicationState = 'not-configured' | 'idle' | 'published' | 'pending' | 'retrying' | 'blocked' | 'paused';

/**
 * Publication status, separately from the accepted revision. `upToDate` is
 * true only when the verified published revision is the accepted one: a
 * pending, failed or paused attempt is never reported as published.
 */
export interface PublicationStatus {
  state: PublicationState;
  ref: string | null;
  acceptedRevision: string | null;
  targetRevision: string | null;
  publishedRevision: string | null;
  upToDate: boolean;
  failures: number;
  reason?: string;
  retryAt?: string;
  pausedRemote?: string;
  lastAttemptAt?: string;
  lastPublishedAt?: string;
}

interface Row {
  graph_id: string;
  target_revision: string | null;
  published_revision: string | null;
  failures: number | bigint | null;
  retry_at: string | null;
  failure_reason: string | null;
  paused_reason: PauseReason | null;
  paused_remote: string | null;
  last_attempt_at: string | null;
  last_published_at: string | null;
  accepted_head: string | null;
  publication_ref: string | null;
  repository_id: string | null;
  installation_id: string | null;
  lifecycle: string | null;
  access_state: string | null;
}

const ROW = `
  select e.graph_id, p.target_revision, p.published_revision, p.failures, p.retry_at, p.failure_reason, p.paused_reason,
         p.paused_remote, p.last_attempt_at, p.last_published_at, e.accepted_head, r.publication_ref, r.repository_id,
         r.installation_id, r.lifecycle, a.access_state
  from graph_enrollment e
  left join graph_publication p on p.graph_id = e.graph_id
  left join graph_registration r on r.graph_id = e.graph_id
  left join graph_access a on a.graph_id = e.graph_id`;

const iso = (ms: number): string => new Date(ms).toISOString();

/** Why the attempt cannot run now, before any network; null when it may. */
function blockedReason(row: Row, config: PublicationConfig | null): string | null {
  if (row.repository_id === null) return 'unregistered';
  if (row.lifecycle !== 'active') return 'not-active';
  if ((row.access_state ?? 'connected') !== 'connected') return 'access-suspended';
  if (config === null) return 'no-transport';
  return null;
}

/** Classify a failed publication child without echoing its output. */
function transportReason(stderr: string): 'remote-auth' | 'remote-missing' | 'transport' {
  if (/authentication|could not read Username|401|403|denied|permission/i.test(stderr)) return 'remote-auth';
  if (/not found|does not appear to be a git repository|repository .* not found|no such/i.test(stderr)) return 'remote-missing';
  return 'transport';
}

/** A thrown error as a safe reason code: never its message, which may carry paths or Git output. */
function safeReason(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  if (code === 'ORK_ADMISSION_CLOSED' || code === 'ORK_RUNNER_UNAVAILABLE' || code === 'ORK_GIT_CONFIG') return 'graph-unavailable';
  if (code === 'ORK_GIT_REFUSED') return 'publication-refused';
  return 'internal-error';
}

interface Lane {
  timer: unknown;
  dueAt: number | null;
  running: Promise<AttemptOutcome> | null;
  /** The running attempt's cancellation: its deadline, or `stop()`. */
  abort: AbortController | null;
  again: boolean;
  /** When the oldest unpushed wake arrived: the coalescing window runs from it. */
  pendingSince: number | null;
}

export class Publisher {
  private readonly lanes = new Map<string, Lane>();
  private readonly clock: PublicationClock;
  private stopped = false;

  constructor(private readonly options: PublisherOptions) {
    this.clock = options.clock ?? realClock;
  }

  private get metadata() {
    return this.options.managed.metadata;
  }

  /** Whether a transport and connector credentials are configured at all. */
  get configured(): boolean {
    return this.options.config !== null;
  }

  private row(graphId: string): Row | null {
    return this.metadata.read((db) => db.query<Row, [string]>(`${ROW} where e.graph_id = ?`).get(graphId));
  }

  private lane(graphId: string): Lane {
    let lane = this.lanes.get(graphId);
    if (lane === undefined) {
      lane = { timer: null, dueAt: null, running: null, abort: null, again: false, pendingSince: null };
      this.lanes.set(graphId, lane);
    }
    return lane;
  }

  /**
   * After restart reconciliation: scan every durable target and resume each
   * outstanding one — at its durable retry time if it was failing, else now.
   * Paused graphs stay paused. Never relies on a pre-crash timer or wake.
   */
  start(): string[] {
    // No transport configured: nothing can publish; status says so, and nothing churns bookkeeping.
    if (this.options.config === null) return [];
    const rows = this.metadata.read((db) => db.query<Row, []>(`${ROW} order by e.graph_id`).all());
    const resumed: string[] = [];
    for (const row of rows) {
      if (row.target_revision === null || row.target_revision === row.published_revision) continue;
      if (row.paused_reason !== null || row.publication_ref === null) continue;
      const retryAt = row.retry_at === null ? null : Date.parse(row.retry_at);
      this.schedule(row.graph_id, retryAt === null ? this.clock.now() : Math.max(this.clock.now(), retryAt));
      resumed.push(row.graph_id);
    }
    return resumed;
  }

  /**
   * A durable obligation changed. `commit`: coalesce — the push runs at most
   * five seconds after the oldest unpushed wake, never earlier than a durable
   * retry time. `sync`: run now, whatever the backoff.
   */
  wake(graphId: string, how: 'commit' | 'sync'): void {
    if (this.stopped || this.options.config === null) return;
    const lane = this.lane(graphId);
    const now = this.clock.now();
    if (how === 'sync') {
      this.schedule(graphId, now);
      return;
    }
    lane.pendingSince ??= now;
    const row = this.row(graphId);
    const retryAt = row?.retry_at == null ? 0 : Date.parse(row.retry_at);
    this.schedule(graphId, Math.max(lane.pendingSince + COALESCE_MS, retryAt, now), true);
  }

  /** Arrange an attempt at `at` (now or past: at once). `keepEarlier`: an earlier arrangement stands, and a running attempt is not repeated at once. */
  private schedule(graphId: string, at: number, keepEarlier = false): void {
    if (this.stopped) return;
    const lane = this.lane(graphId);
    if (lane.running !== null) {
      // A sync (or other immediate request) runs again straight after; a commit keeps its coalescing window.
      if (!keepEarlier) lane.again = true;
      return;
    }
    if (at <= this.clock.now()) {
      void this.publishNow(graphId).catch(() => undefined);
      return;
    }
    if (lane.dueAt !== null && (keepEarlier ? lane.dueAt <= at : lane.dueAt === at)) return;
    if (lane.timer !== null) this.clock.clearTimer(lane.timer);
    lane.dueAt = at;
    lane.timer = this.clock.setTimer(() => {
      lane.timer = null;
      lane.dueAt = null;
      void this.publishNow(graphId).catch(() => undefined);
    }, Math.max(0, at - this.clock.now()));
  }

  /** Run one attempt in the graph's lane now (or join the one running). */
  publishNow(graphId: string): Promise<AttemptOutcome> {
    const lane = this.lane(graphId);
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
    const deadline = realClock.setTimer(() => abort.abort('deadline' satisfies CancelReason), this.options.attemptDeadlineMs ?? ATTEMPT_DEADLINE_MS);
    const run = this.attempt(graphId, abort.signal)
      .catch((err): AttemptOutcome => {
        if (err instanceof AttemptCancelled) {
          if (err.reason === 'stopping') return this.note(graphId, { kind: 'cancelled', reason: 'stopping' });
          return this.fail(graphId, 'deadline');
        }
        return this.fail(graphId, safeReason(err));
      })
      .finally(() => {
        realClock.clearTimer(deadline);
        lane.abort = null;
        lane.running = null;
        this.afterAttempt(graphId, lane);
      });
    lane.running = run;
    return run;
  }

  /** After an attempt: anything still outstanding is scheduled from durable state. */
  private afterAttempt(graphId: string, lane: Lane): void {
    if (this.stopped) return;
    let row: Row | null;
    try {
      row = this.row(graphId);
    } catch {
      return;
    }
    if (row === null || row.target_revision === null || row.target_revision === row.published_revision) return;
    if (row.paused_reason !== null || row.publication_ref === null) return;
    const now = this.clock.now();
    if (lane.again) {
      // A sync arrived while this attempt ran: it asked for now, whatever the backoff.
      this.schedule(graphId, now);
    } else if (row.retry_at !== null) {
      this.schedule(graphId, Math.max(now, Date.parse(row.retry_at)));
    } else {
      // Newer edits arrived while this attempt ran: their coalescing window.
      lane.pendingSince ??= now;
      this.schedule(graphId, Math.max(now, lane.pendingSince + COALESCE_MS));
    }
  }

  // ── one attempt ─────────────────────────────────────────────────────

  /** `work`, unless the attempt is cancelled first; then `AttemptCancelled`. Checked again after it settles. */
  private async within<T>(signal: AbortSignal, work: Promise<T> | T): Promise<T> {
    const cancelled = (): AttemptCancelled => new AttemptCancelled(signal.reason as CancelReason);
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

  private async attempt(graphId: string, signal: AbortSignal): Promise<AttemptOutcome> {
    const row = this.row(graphId);
    if (row === null || row.target_revision === null || row.target_revision === row.published_revision) return { kind: 'idle' };
    if (row.publication_ref === null) return { kind: 'idle' };
    if (row.paused_reason !== null) return { kind: 'paused', reason: row.paused_reason, remote: row.paused_remote ?? '' };
    const target = row.target_revision;
    const blocked = blockedReason(row, this.options.config);
    if (blocked !== null) return this.block(graphId, blocked, row);
    const config = this.options.config!;

    const access = await this.within(signal, config.credentials.access(row.repository_id!, row.installation_id!));
    if (access.kind === 'degraded') return this.fail(graphId, `provider-${access.reason}`, row);
    if (access.kind === 'not-granted') return this.lostAccess(graphId, row);

    let graph: ManagedGraph;
    try {
      graph = this.options.managed.graph(graphId);
    } catch {
      return this.block(graphId, 'graph-unavailable', row);
    }
    // The pinned target must be this graph's own accepted history.
    if (row.accepted_head === null || !(await this.within(signal, this.isAncestor(graph, target, row.accepted_head)))) {
      return this.block(graphId, 'unverified-history', row);
    }
    const remoteTarget = {
      transport: config.transport,
      repository: config.transport.scheme === 'file' ? `${row.repository_id}.git` : `${access.owner}/${access.name}`,
      ref: row.publication_ref,
    };
    const credential = access.credential;

    let pushed = false;
    for (let round = 0; round < RACE_ROUNDS; round += 1) {
      const inspected = await this.within(signal, this.inspect(graph, remoteTarget, credential, signal));
      if (inspected.kind === 'failed') {
        if (inspected.reason === 'remote-auth') return this.lostAccess(graphId, row, 'remote-auth');
        return this.fail(graphId, inspected.reason, row);
      }
      const remote = inspected.kind === 'head' ? inspected.revision : null;
      if (remote === target) {
        await this.within(signal, this.options.hooks?.beforeRecord?.(graphId, target));
        return this.recordPublished(graphId, row, target, pushed);
      }
      if (remote !== null) {
        const decision = await this.within(signal, this.relate(graph, remote, target, row.accepted_head));
        if (decision === 'published') {
          // Our own later accepted commit is already there: the pinned target is contained in it.
          await this.within(signal, this.options.hooks?.beforeRecord?.(graphId, target));
          return this.recordPublished(graphId, row, target, pushed);
        }
        if (decision !== 'fast-forward') return this.pause(graphId, decision, remote, row);
      }
      await this.within(signal, this.options.hooks?.beforePush?.(graphId, target));
      const result = await this.within(signal, graph.publication({ kind: 'push', target: remoteTarget, revision: target, credential }, { signal }));
      await this.within(signal, this.options.hooks?.afterPush?.(graphId, target, result.code));
      if (result.code === 0) {
        pushed = true;
        continue; // verify by inspecting again
      }
      if (!/^!\t/m.test(result.stdout)) {
        const reason = transportReason(result.stderr);
        if (reason === 'remote-auth') return this.lostAccess(graphId, row, 'remote-auth');
        return this.fail(graphId, reason, row);
      }
      // Rejected: the remote moved between inspection and push. A failed publication; inspect again, never force.
    }
    return this.fail(graphId, 'push-race', row);
  }

  private async inspect(
    graph: ManagedGraph,
    target: PublicationRequest['target'],
    credential: PublicationCredential,
    signal: AbortSignal,
  ): Promise<{ kind: 'absent' } | { kind: 'head'; revision: string } | { kind: 'failed'; reason: string }> {
    const result = await graph.publication({ kind: 'inspect', target, credential }, { signal });
    if (result.code !== 0) return { kind: 'failed', reason: transportReason(result.stderr) };
    const lines = result.stdout.split('\n').filter((l) => l.length > 0);
    const exact = lines.filter((l) => l.endsWith(`\t${target.ref}`));
    if (exact.length === 0) return { kind: 'absent' };
    const revision = exact[0]!.slice(0, exact[0]!.indexOf('\t'));
    if (exact.length !== 1 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) return { kind: 'failed', reason: 'remote-malformed' };
    return { kind: 'head', revision };
  }

  /** `a` is `b` or an ancestor of it, both present here. */
  private async isAncestor(graph: ManagedGraph, a: string, b: string): Promise<boolean> {
    if (a === b) return graph.seam.gitOk(graph.repository, 'cat-file', '-e', `${a}^{commit}`);
    if (!(await graph.seam.gitOk(graph.repository, 'cat-file', '-e', `${a}^{commit}`))) return false;
    if (!(await graph.seam.gitOk(graph.repository, 'cat-file', '-e', `${b}^{commit}`))) return false;
    try {
      return (await graph.seam.git(graph.repository, 'rev-list', '-n1', `${b}..${a}`)) === '';
    } catch {
      return false;
    }
  }

  /** How a remote head other than the target relates to it, from this graph's own history only. */
  private async relate(graph: ManagedGraph, remote: string, target: string, accepted: string): Promise<'fast-forward' | 'published' | PauseReason> {
    if (!(await graph.seam.gitOk(graph.repository, 'cat-file', '-e', `${remote}^{commit}`))) {
      // History this server does not have: someone else wrote it. Never fetched, never adopted.
      return 'remote-unexpected';
    }
    if (await this.isAncestor(graph, remote, target)) return 'fast-forward';
    if ((await this.isAncestor(graph, target, remote)) && (await this.isAncestor(graph, remote, accepted))) return 'published';
    if (await this.isAncestor(graph, target, remote)) return 'remote-ahead';
    return 'remote-divergent';
  }

  // ── durable outcomes ────────────────────────────────────────────────

  private transact(fn: (db: Database) => void): boolean {
    try {
      this.metadata.transact(fn);
      return true;
    } catch {
      // Bookkeeping that could not be made durable changes nothing: the target
      // still differs from the published revision, so the next scan resumes it.
      return false;
    }
  }

  private recordPublished(graphId: string, row: Row, target: string, pushed: boolean): AttemptOutcome {
    const at = iso(this.clock.now());
    const recorded = this.transact((db) => {
      const changed = db
        .query(
          `update graph_publication set published_revision = ?, failures = 0, retry_at = null, failure_reason = null,
             last_attempt_at = ?, last_published_at = ?
           where graph_id = ? and published_revision is ? and paused_reason is null`,
        )
        .run(target, at, at, graphId, row.published_revision).changes;
      if (changed !== 1) throw new Error('the publication row moved');
    });
    if (!recorded) return this.note(graphId, { kind: 'failed', reason: 'record-failed', retryAt: at }, target);
    return this.note(graphId, { kind: 'published', revision: target, pushed }, target);
  }

  private fail(graphId: string, reason: string, row?: Row | null): AttemptOutcome {
    const now = this.clock.now();
    const failures = Number(row?.failures ?? this.row(graphId)?.failures ?? 0) + 1;
    const retryAt = iso(now + retryDelay(failures));
    this.transact((db) =>
      db
        .query('update graph_publication set failures = ?, retry_at = ?, failure_reason = ?, last_attempt_at = ? where graph_id = ?')
        .run(failures, retryAt, reason, iso(now), graphId),
    );
    return this.note(graphId, { kind: 'failed', reason, retryAt }, row?.target_revision ?? undefined);
  }

  /** Blocked: obligations kept; looked at again on the backoff schedule (a cheap local check until unblocked). */
  private block(graphId: string, reason: string, row: Row): AttemptOutcome {
    const failed = this.fail(graphId, reason, row);
    return { kind: 'blocked', reason, ...(failed.kind === 'failed' ? { retryAt: failed.retryAt } : {}) };
  }

  /** A negative or authentication answer: only the registry's authoritative check may suspend. */
  private async lostAccess(graphId: string, row: Row, why = 'access-not-granted'): Promise<AttemptOutcome> {
    try {
      await this.options.confirmAccess?.(graphId);
    } catch {
      // The check itself failed: indeterminate.
    }
    const after = this.row(graphId);
    if ((after?.access_state ?? 'connected') !== 'connected') return this.block(graphId, 'access-suspended', after ?? row);
    return this.fail(graphId, why, row);
  }

  private pause(graphId: string, reason: PauseReason, remote: string, row: Row): AttemptOutcome {
    const at = iso(this.clock.now());
    this.transact((db) =>
      db
        .query(
          `update graph_publication set paused_reason = ?, paused_remote = ?, paused_at = ?, failures = 0, retry_at = null,
             failure_reason = null, last_attempt_at = ? where graph_id = ?`,
        )
        .run(reason, remote, at, at, graphId),
    );
    return this.note(graphId, { kind: 'paused', reason, remote }, row.target_revision ?? undefined);
  }

  private note(graphId: string, outcome: AttemptOutcome, target?: string): AttemptOutcome {
    try {
      this.options.log?.({
        graphId,
        outcome: outcome.kind,
        ...('reason' in outcome ? { reason: outcome.reason } : {}),
        ...(target === undefined ? {} : { target }),
      });
    } catch {
      // Diagnostics never change an outcome.
    }
    return outcome;
  }

  // ── status and administration ──────────────────────────────────────

  /** Safe publication status for a currently authorized reader of the graph. */
  status(graphId: string): PublicationStatus {
    const row = this.row(graphId);
    if (row === null) throw new OrkError(`no graph ${graphId}`, 'ORK_GRAPH_NOT_FOUND');
    const failures = Number(row.failures ?? 0);
    const base: PublicationStatus = {
      state: 'idle',
      ref: row.publication_ref,
      acceptedRevision: row.accepted_head,
      targetRevision: row.target_revision,
      publishedRevision: row.published_revision,
      upToDate: row.published_revision !== null && row.published_revision === row.accepted_head,
      failures,
      ...(row.last_attempt_at === null ? {} : { lastAttemptAt: row.last_attempt_at }),
      ...(row.last_published_at === null ? {} : { lastPublishedAt: row.last_published_at }),
    };
    if (row.publication_ref === null) return { ...base, state: 'not-configured' };
    if (row.paused_reason !== null) return { ...base, state: 'paused', reason: row.paused_reason, pausedRemote: row.paused_remote ?? undefined };
    const blocked = blockedReason(row, this.options.config);
    const outstanding = row.target_revision !== null && row.target_revision !== row.published_revision;
    if (blocked !== null) return { ...base, state: 'blocked', reason: blocked };
    if (!outstanding) return { ...base, state: row.published_revision === null ? 'idle' : 'published' };
    if (failures > 0) {
      return { ...base, state: 'retrying', ...(row.failure_reason === null ? {} : { reason: row.failure_reason }), ...(row.retry_at === null ? {} : { retryAt: row.retry_at }) };
    }
    return { ...base, state: 'pending' };
  }

  /**
   * An administrator resumes a paused graph after reconciling it by hand.
   * Audited; the next attempt inspects afresh and pauses again if the remote
   * still is not a fast-forward of the target.
   */
  resume(admin: AdministratorIdentity, graphId: string): PublicationStatus {
    const row = this.row(graphId);
    if (row === null) throw new OrkError(`no graph ${graphId}`, 'ORK_GRAPH_NOT_FOUND');
    if (row.paused_reason === null) throw new OrkError(`graph ${graphId}'s publication is not paused`, 'ORK_OBJECT_CONFLICT');
    this.metadata.transact((db) => {
      db.query(
        'update graph_publication set paused_reason = null, paused_remote = null, paused_at = null where graph_id = ? and paused_reason is not null',
      ).run(graphId);
      recordAudit(db, {
        action: 'graph.publication.resume',
        outcome: 'succeeded',
        administrator: admin.label,
        graphId,
        detail: { pausedReason: row.paused_reason, pausedRemote: row.paused_remote },
      });
      advanceGraphRecoveryNeeded(db, graphId);
    });
    this.wake(graphId, 'sync');
    return this.status(graphId);
  }

  /** Resolves once no attempt is running (for diagnostics and deterministic tests). */
  async settled(): Promise<void> {
    for (;;) {
      const running = [...this.lanes.values()].map((l) => l.running).filter((r): r is Promise<AttemptOutcome> => r !== null);
      if (running.length === 0) return;
      await Promise.all(running.map((r) => r.catch(() => undefined)));
    }
  }

  /**
   * Stop scheduling and cancel a running attempt: its connector request is
   * abandoned and its Git child stopped under the runner, which still reaps
   * it. Resolves once every attempt has ended; their children are drained
   * with the graph when the service closes it.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    const running: Promise<unknown>[] = [];
    for (const lane of this.lanes.values()) {
      if (lane.timer !== null) this.clock.clearTimer(lane.timer);
      lane.timer = null;
      lane.dueAt = null;
      lane.abort?.abort('stopping' satisfies CancelReason);
      if (lane.running !== null) running.push(lane.running.catch(() => undefined));
    }
    await Promise.all(running);
  }
}
