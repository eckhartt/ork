import {
  StreamConsumer,
  parseServerFrame,
  type ServerFrame,
  type StreamGraphState,
} from '@ork/core/remote';
import type { RemoteNative } from './native.js';

/**
 * One profile's live stream, as a window holds it (`01M44WRMWZ`;
 * specification `01M44SZ5ZZ` §7).
 *
 * The connection itself lives in the chassis — a `remote-graph stream`
 * process holding the key, the single-use ticket and the WebSocket. What is
 * here is the reader's half: the shared `StreamConsumer` rules applied to
 * every frame, the subscriptions this window wants, and when to start again.
 *
 * - **One connection at a time, and nothing from an abandoned one.** Every
 *   connection is a new native stream number; lines carrying any other number
 *   are not this connection's and are dropped. A reconnect is always a new
 *   ticket, a new connection and new snapshots — v1 promises no replay.
 * - **The consumer decides what applies.** A snapshot must come first on a
 *   subscription; an event must continue the chain exactly. A gap, duplicate,
 *   reorder, revision mismatch or generation change discards the incremental
 *   state (it stays on screen, marked stale) and resubscribes for a full
 *   snapshot; an epoch change reconnects.
 * - **Lost access stops, it does not retry.** A subscription closed for a
 *   revoked key or a suspended graph is reported and left closed; a
 *   connection refused for credentials stops the ladder. Only an explicit
 *   Reconnect tries again. Neither ever starts anything local.
 */

export type StreamStatus =
  | { state: 'connecting' }
  | { state: 'live' }
  /** `retrying` false: stopped until an explicit Reconnect. */
  | { state: 'offline'; reason: string; code: string | null; retrying: boolean };

export interface ProfileStreamHooks {
  /** A complete snapshot is now the graph's state. */
  onState(graphId: string, state: StreamGraphState): void;
  /** The shown state can no longer be continued; a fresh snapshot is on its way (or the connection is down). */
  onStale(graphId: string, why: string): void;
  /** The subscription ended for access or by the service; it is not resumed automatically. */
  onClosed(graphId: string, why: string, code: string | null): void;
  onStatus(status: StreamStatus): void;
  /** Fixed reasons only: no frame, graph body, ticket or credential in diagnostics. */
  onRecovery?(reason: 'accepted-revision-mismatch' | 'snapshot-timeout'): void;
}

/** "250 ms, 1 s, 2 s, then 5 s between attempts while open" — the same ladder the daemon connection uses. */
export const STREAM_RETRY_LADDER = [250, 1000, 2000, 5000] as const;

/** A recovery which never receives its new snapshots must not wait forever. */
export const STREAM_RECOVERY_TIMEOUT_MS = 60_000;

/** A connection that ended for one of these is not retried until the reader asks. */
const HALTING: ReadonlySet<string> = new Set([
  'ORK_CREDENTIAL_UNAVAILABLE',
  'ORK_UNAUTHENTICATED',
  'ORK_SCOPE_DENIED',
  'ORK_SERVICE_MISMATCH',
  'ORK_REMOTE_NOT_CONFIGURED',
  'ORK_NO_BUN',
  'ORK_BAD_REQUEST',
]);

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Line {
  kind?: unknown;
  frame?: unknown;
  code?: unknown;
  reason?: unknown;
  error?: { code?: unknown; message?: unknown };
}

export class ProfileStream {
  private consumer = new StreamConsumer();
  /** The native stream this connection is, once opened. */
  private stream: number | null = null;
  /** Bumped per connection attempt; a continuation from an older one does nothing. */
  private attempt = 0;
  private opening = false;
  private helloSeen = false;
  private readonly wanted = new Set<string>();
  /** Graphs whose subscription the service closed (access, suspension): not resubscribed until asked. */
  private readonly closed = new Set<string>();
  private subscriptionSeq = 0;
  private failures = 0;
  private retry: unknown = null;
  private halted = false;
  private disposed = false;
  private recovering = false;
  private recoveryDeadline: unknown = null;
  /** Lines that arrived for a stream number before `openStream` answered with it. */
  private early: Array<{ stream: number; line: string }> = [];

  constructor(
    readonly profileId: string,
    private readonly native: RemoteNative,
    private readonly hooks: ProfileStreamHooks,
    private readonly timers: Timers = realTimers,
  ) {}

  /** Follow a graph on this profile's connection, connecting if there is none. */
  follow(graphId: string): void {
    if (this.disposed) return;
    this.closed.delete(graphId);
    if (this.wanted.has(graphId)) return;
    this.wanted.add(graphId);
    if (this.stream !== null && this.helloSeen) this.subscribe(graphId);
    else if (this.stream === null && !this.opening && this.retry === null && !this.halted) void this.connect();
  }

  /** Stop following a graph. Its frames stop applying at once. */
  unfollow(graphId: string): void {
    this.wanted.delete(graphId);
    this.closed.delete(graphId);
    const live = this.consumer.state(graphId)?.subscriptionId;
    this.consumer.forget(graphId);
    if (live !== undefined && this.stream !== null) {
      void this.native.sendStream(this.stream, { type: 'unsubscribe', subscriptionId: live }).catch(() => {});
    }
    this.finishRecovery();
  }

  get following(): readonly string[] {
    return [...this.wanted];
  }

  /** Capture the exact applied snapshot, including its subscription, for a freshness read. */
  checkpoint(graphId: string): StreamGraphState | undefined {
    if (this.disposed || this.stream === null || !this.helloSeen || !this.wanted.has(graphId) || this.closed.has(graphId)) return;
    const state = this.consumer.state(graphId);
    return state?.stale === false ? state : undefined;
  }

  /**
   * A read found accepted history missing from this snapshot. A moved snapshot,
   * replaced subscription or abandoned connection makes the read obsolete.
   * Restart the profile once: the old transport itself may have stopped delivering.
   * Unlike explicit Reconnect, this must not resume subscriptions closed for access.
   */
  recover(graphId: string, checkpoint: StreamGraphState): void {
    if (this.checkpoint(graphId) !== checkpoint) return;
    const reason = 'the service has a different accepted graph revision; refreshing the live connection';
    this.recovering = true;
    this.noteRecovery('accepted-revision-mismatch');
    this.abandon(reason);
    this.down(null, reason);
  }

  /** Explicit Reconnect: a new connection now, resuming anything stopped. */
  reconnect(): void {
    if (this.disposed) return;
    this.halted = false;
    this.failures = 0;
    this.closed.clear();
    this.recovering = true;
    if (this.retry !== null) this.timers.clearTimeout(this.retry);
    this.retry = null;
    this.abandon();
    void this.connect();
  }

  dispose(): void {
    this.disposed = true;
    if (this.retry !== null) this.timers.clearTimeout(this.retry);
    this.retry = null;
    this.abandon();
  }

  /**
   * A line from the chassis. Answers whether it was this profile's: a line
   * for the current connection is consumed; one for another number is not.
   */
  handleLine(stream: number, line: string): boolean {
    if (this.disposed) return false;
    if (this.stream === null) {
      if (!this.opening) return false;
      // The process can speak before `openStream` has answered with its number.
      if (this.early.length < 256) this.early.push({ stream, line });
      return false;
    }
    if (stream !== this.stream) return false;
    let parsed: Line;
    try {
      parsed = JSON.parse(line) as Line;
    } catch {
      return true;
    }
    if (parsed.kind === 'frame') this.frame(parsed.frame);
    else if (parsed.kind === 'end') this.ended(parsed);
    return true;
  }

  private async connect(): Promise<void> {
    if (this.disposed || this.halted) return;
    const mine = (this.attempt += 1);
    this.opening = true;
    this.helloSeen = false;
    this.consumer = new StreamConsumer();
    this.early = [];
    this.hooks.onStatus({ state: 'connecting' });
    if (this.recovering) {
      this.recoveryDeadline = this.timers.setTimeout(() => {
        if (mine !== this.attempt || this.disposed) return;
        const reason = 'the fresh stream snapshots did not arrive; retrying the connection';
        this.noteRecovery('snapshot-timeout');
        this.abandon(reason);
        this.down(null, reason);
      }, STREAM_RECOVERY_TIMEOUT_MS);
    }
    let id: number;
    try {
      id = await this.native.openStream(this.profileId);
    } catch (err) {
      if (mine !== this.attempt || this.disposed) return;
      this.opening = false;
      const e = err as { code?: unknown; message?: unknown };
      this.down(typeof e.code === 'string' ? e.code : null, typeof e.message === 'string' ? e.message : String(err));
      return;
    }
    if (mine !== this.attempt || this.disposed) {
      // Abandoned while it opened: close it rather than leave a connection nobody reads.
      void this.native.closeStream(id).catch(() => {});
      return;
    }
    this.opening = false;
    this.stream = id;
    const early = this.early.filter((l) => l.stream === id);
    this.early = [];
    for (const l of early) this.handleLine(l.stream, l.line);
  }

  /** Leave the current connection: nothing from it applies again, every shown graph is stale. */
  private abandon(reason = 'waiting for a fresh stream snapshot'): void {
    this.clearRecoveryDeadline();
    this.attempt += 1;
    this.opening = false;
    const stream = this.stream;
    this.stream = null;
    this.helloSeen = false;
    this.consumer.abandon();
    if (!this.disposed) {
      for (const graphId of this.wanted) if (!this.closed.has(graphId)) this.hooks.onStale(graphId, reason);
    }
    if (stream !== null) void this.native.closeStream(stream).catch(() => {});
  }

  private subscribe(graphId: string): void {
    if (this.stream === null) return;
    this.subscriptionSeq += 1;
    const subscriptionId = `w${this.subscriptionSeq}`;
    this.consumer.subscribe(graphId, subscriptionId);
    void this.native.sendStream(this.stream, { type: 'subscribe', subscriptionId, graphId }).catch(() => {});
  }

  private frame(raw: unknown): void {
    let frame: ServerFrame;
    try {
      frame = parseServerFrame(raw, 'tolerant');
    } catch {
      // A frame this contract cannot read is never guessed at; the reader ignores it.
      return;
    }
    const applied = this.consumer.apply(frame);
    if (frame.type === 'hello') {
      this.helloSeen = true;
      if (!this.recovering) this.failures = 0;
      this.hooks.onStatus({ state: 'live' });
      for (const graphId of this.wanted) if (!this.closed.has(graphId)) this.subscribe(graphId);
      return;
    }
    switch (applied.kind) {
      case 'applied':
        this.finishRecovery();
        if (this.wanted.has(applied.state.graphId)) this.hooks.onState(applied.state.graphId, applied.state);
        return;
      case 'resubscribe':
        if (applied.reconnect) {
          this.abandon(applied.why);
          void this.connect();
          return;
        }
        if (!this.wanted.has(applied.graphId)) return;
        this.hooks.onStale(applied.graphId, applied.why);
        this.subscribe(applied.graphId);
        return;
      case 'closed':
        if (!this.wanted.has(applied.graphId)) return;
        this.closed.add(applied.graphId);
        this.finishRecovery();
        this.hooks.onClosed(applied.graphId, applied.why, applied.code ?? null);
        return;
      case 'refused':
        if (!this.wanted.has(applied.graphId)) return;
        this.closed.add(applied.graphId);
        this.finishRecovery();
        this.hooks.onClosed(applied.graphId, `subscription refused (${applied.code})`, applied.code);
        return;
      case 'ignored':
        return;
    }
  }

  private ended(line: Line): void {
    const code = typeof line.error?.code === 'string' ? line.error.code : null;
    const message =
      typeof line.error?.message === 'string'
        ? line.error.message
        : `the stream connection ended (${String(line.code ?? '')}${line.reason ? ` ${String(line.reason)}` : ''})`;
    this.stream = null;
    this.helloSeen = false;
    this.consumer.abandon();
    for (const graphId of this.wanted) this.hooks.onStale(graphId, message);
    this.down(code, message);
  }

  /** The connection is down: retry on the ladder, or stop where retrying cannot help. */
  private down(code: string | null, reason: string): void {
    this.clearRecoveryDeadline();
    if (this.disposed) return;
    if (code !== null && HALTING.has(code)) {
      this.halted = true;
      this.hooks.onStatus({ state: 'offline', reason, code, retrying: false });
      return;
    }
    this.hooks.onStatus({ state: 'offline', reason, code, retrying: true });
    if (this.wanted.size === 0) return;
    const delay = STREAM_RETRY_LADDER[Math.min(this.failures, STREAM_RETRY_LADDER.length - 1)]!;
    this.failures += 1;
    this.retry = this.timers.setTimeout(() => {
      this.retry = null;
      void this.connect();
    }, delay);
  }

  private clearRecoveryDeadline(): void {
    if (this.recoveryDeadline !== null) this.timers.clearTimeout(this.recoveryDeadline);
    this.recoveryDeadline = null;
  }

  private noteRecovery(reason: 'accepted-revision-mismatch' | 'snapshot-timeout'): void {
    try {
      this.hooks.onRecovery?.(reason);
    } catch {
      // Diagnostics must never prevent recovery.
    }
  }

  private finishRecovery(): void {
    if (!this.recovering || [...this.wanted].some((g) => !this.closed.has(g) && this.checkpoint(g) === undefined)) return;
    this.clearRecoveryDeadline();
    this.recovering = false;
    this.failures = 0;
  }
}
