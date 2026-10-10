import type { Receipt, StreamGraphState } from '@ork/core/remote';
import type { ClientOp, GraphSnapshot, OrkConfig, OrkInfo } from '@ork/core/types';
import { RemoteGraphError, type RemoteGraphBridge, type RemoteGraphRef } from './bridge.js';
import type { RemoteNative } from './native.js';
import { remoteKey } from './keys.js';
import { remoteCall, remoteInfo, type WriteEvent } from './ops.js';

export { isRemoteKey, refOfKey, remoteKey } from './keys.js';
import { ProfileStream, type StreamStatus, type Timers } from './stream.js';

/**
 * The window's migrated graphs, held outside React (`01M44WRMWZ`).
 *
 * Each open graph is addressed by service ID and graph ID — never a path, a
 * title or a node ID — and reached through an explicit profile. Its picture
 * comes only from the profile's stream: a snapshot the consumer applied, at
 * the generation and revision it names. Configuration does not ride the
 * stream, so every newly applied revision is followed by an `info` read that
 * is accepted only if it describes exactly that revision of that graph; an
 * answer for an older revision, a closed or reopened entry, or another graph
 * is dropped.
 *
 * What the reader is shown about each graph is one of:
 *
 * - `loading` — opened, no snapshot yet;
 * - `live` — the stream's current snapshot;
 * - `stale` — the last snapshot, still on screen, while the chain is broken or
 *   the connection is down (a stale cache, never presented as current);
 * - `closed` — the service ended the subscription (revoked key, suspended or
 *   unavailable graph) or refused it. Not resumed until the reader asks.
 *
 * Writes go through `ops.ts` with a fresh operation ID each; the plane keeps
 * every write's state — pending, committed, rejected or unknown — so an
 * uncertain one stays visible under its ID until its receipt settles it.
 */

export type Availability = 'loading' | 'live' | 'stale' | 'closed';

export interface RemoteGraphEntry {
  /** The window's key for this graph: `remote:<serviceId>/<graphId>`. */
  key: string;
  ref: RemoteGraphRef;
  checkout: string | null;
  name: string;
  /** Bumped when the entry is opened again after a close: replies to an older incarnation are dropped. */
  incarnation: number;
  snapshot: GraphSnapshot | null;
  info: OrkInfo | null;
  generation: string | null;
  revision: string | null;
  availability: Availability;
  /** Why it is stale or closed, in the service's or connection's words. */
  reason: string | null;
  code: string | null;
}

export interface TrackedOperation {
  operationId: string;
  operation: string;
  key: string;
  state: 'pending' | 'committed' | 'rejected' | 'unknown';
  message: string | null;
  code: string | null;
  receipt: Receipt | null;
  at: number;
}

/**
 * What the service last said about publishing this graph: three separate
 * facts, never one. `source` says how it was learned — the read-only
 * `publicationStatus` read (owner ruling D3), which changes nothing, or the
 * answer to an explicit `sync` catch-up request.
 */
export interface PublicationFacts {
  key: string;
  at: number;
  source: 'status' | 'sync';
  acceptedRevision: string | null;
  publication: Record<string, unknown>;
  recovery: Record<string, unknown>;
  /** The request itself failed: there are no facts to show. */
  error: string | null;
  /** A later status read failed; the facts above are the last ones the service gave. */
  refreshError: string | null;
}

/** The service-shaped event the activity feed and other listeners refresh on. */
export interface RemoteGraphEvent {
  type: 'repo.event';
  registration: string;
  remote: true;
}

export interface RemotePlaneOptions {
  timers?: Timers;
  newOperationId?: () => string;
  now?: () => number;
  onRecovery?: (profileId: string, reason: 'accepted-revision-mismatch' | 'snapshot-timeout') => void;
}

const TRACK_LIMIT = 64;

/** How often a live graph's publication status is read again: GitHub sync moves without a graph commit. */
export const PUBLICATION_POLL_MS = 30_000;

export class RemotePlane {
  private readonly entries = new Map<string, RemoteGraphEntry>();
  private readonly streams = new Map<string, ProfileStream>();
  private readonly statuses = new Map<string, StreamStatus>();
  private readonly tracked = new Map<string, TrackedOperation>();
  private readonly publications = new Map<string, PublicationFacts>();
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: RemoteGraphEvent) => void>();
  private incarnations = 0;
  private version = 0;
  private unlisten: (() => void) | null = null;
  private poll: unknown = null;
  /**
   * Status reads per graph incarnation (`key#incarnation`): the read running,
   * and at most one fresh read queued behind it. A reopened graph never joins
   * a read its previous incarnation started.
   */
  private readonly statusReads = new Map<string, { running: Promise<void>; queued: { promise: Promise<void>; checkFreshness: boolean } | null }>();
  /**
   * Publication facts are ordered by when the window learned them: a status
   * read takes its sequence when it starts, a `sync` answer when it arrives.
   * An answer older than the facts already shown is dropped, so a status read
   * begun before a sync can never overwrite what the sync answered.
   */
  private publicationSeq = 0;
  private readonly publicationApplied = new Map<string, number>();
  /** Lines can be heard: only then may a stream be opened, or its first lines would be lost. */
  private listening = false;
  private readonly newOperationId: () => string;
  private readonly now: () => number;

  constructor(
    private readonly native: RemoteNative,
    readonly bridge: RemoteGraphBridge,
    private readonly options: RemotePlaneOptions = {},
  ) {
    this.newOperationId = options.newOperationId ?? (() => globalThis.crypto.randomUUID());
    this.now = options.now ?? Date.now;
  }

  /** Listen for stream lines. Call once, before opening anything. */
  async start(): Promise<void> {
    if (this.unlisten !== null) return;
    this.unlisten = await this.native.onStreamLine((stream, line) => {
      for (const profile of this.streams.values()) if (profile.handleLine(stream, line)) return;
    });
    this.listening = true;
    this.schedulePoll();
    // Every graph opened before this (or still open after a dispose) is followed now.
    for (const entry of this.entries.values()) this.streamFor(entry.ref.profileId).follow(entry.ref.graphId);
  }

  dispose(): void {
    for (const stream of this.streams.values()) stream.dispose();
    this.streams.clear();
    this.unlisten?.();
    this.unlisten = null;
    this.listening = false;
    if (this.poll !== null) this.timers().clearTimeout(this.poll);
    this.poll = null;
    this.statusReads.clear();
  }

  private timers(): Timers {
    return (
      this.options.timers ?? {
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      }
    );
  }

  /** Read every live graph's publication status again, on a slow cadence. */
  private schedulePoll(): void {
    if (this.poll !== null) return;
    this.poll = this.timers().setTimeout(() => {
      this.poll = null;
      if (!this.listening) return;
      for (const entry of this.entries.values()) if (entry.availability === 'live') void this.refreshPublication(entry.key, true);
      this.schedulePoll();
    }, PUBLICATION_POLL_MS);
  }

  // ── reading ─────────────────────────────────────────────────────────

  /** A change counter for `useSyncExternalStore`. */
  get revisionCounter(): number {
    return this.version;
  }

  entry(key: string): RemoteGraphEntry | undefined {
    return this.entries.get(key);
  }

  all(): RemoteGraphEntry[] {
    return [...this.entries.values()];
  }

  operations(): TrackedOperation[] {
    return [...this.tracked.values()].sort((a, b) => a.at - b.at);
  }

  publication(key: string): PublicationFacts | undefined {
    return this.publications.get(key);
  }

  /** Each profile's connection, as the banner reports it. */
  connections(): Array<{ profileId: string; status: StreamStatus }> {
    return [...this.statuses].map(([profileId, status]) => ({ profileId, status }));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onGraphEvent(listener: (event: RemoteGraphEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  // ── opening and closing ─────────────────────────────────────────────

  /**
   * Open a graph in this window and follow it on its profile's stream.
   * Opening one already open answers its key and changes nothing.
   */
  open(ref: RemoteGraphRef, checkout: string | null, name: string): string {
    const key = remoteKey(ref);
    const existing = this.entries.get(key);
    if (existing !== undefined) return key;
    this.incarnations += 1;
    this.entries.set(key, {
      key,
      ref,
      checkout,
      name,
      incarnation: this.incarnations,
      snapshot: null,
      info: null,
      generation: null,
      revision: null,
      availability: 'loading',
      reason: null,
      code: null,
    });
    if (this.listening) this.streamFor(ref.profileId).follow(ref.graphId);
    this.changed();
    return key;
  }

  /** Close a graph in this window: unfollow it; any reply still in flight for it is dropped. */
  close(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.entries.delete(key);
    const stream = this.streams.get(entry.ref.profileId);
    const stillWanted = [...this.entries.values()].some(
      (other) => other.ref.profileId === entry.ref.profileId && other.ref.graphId === entry.ref.graphId,
    );
    if (stream !== undefined && !stillWanted) stream.unfollow(entry.ref.graphId);
    this.publications.delete(key);
    this.publicationApplied.delete(key);
    this.changed();
  }

  /** Explicit Reconnect: every profile's connection again, every closed subscription resumed. */
  reconnect(): void {
    for (const stream of this.streams.values()) stream.reconnect();
  }

  private streamFor(profileId: string): ProfileStream {
    let stream = this.streams.get(profileId);
    if (stream === undefined) {
      stream = new ProfileStream(
        profileId,
        this.native,
        {
          onState: (graphId, state) => this.applied(profileId, graphId, state),
          onStale: (graphId, why) => this.mark(profileId, graphId, 'stale', why, null),
          onClosed: (graphId, why, code) => this.mark(profileId, graphId, 'closed', why, code),
          onStatus: (status) => {
            this.statuses.set(profileId, status);
            this.changed();
          },
          onRecovery: (reason) => {
            // Bounded recovery events, fixed reasons, never raw frames or errors.
            if (this.options.onRecovery) this.options.onRecovery(profileId, reason);
            else console.warn('ork remote stream recovery', { profileId, reason });
          },
        },
        this.options.timers,
      );
      this.streams.set(profileId, stream);
    }
    return stream;
  }

  private entriesOn(profileId: string, graphId: string): RemoteGraphEntry[] {
    return [...this.entries.values()].filter((e) => e.ref.profileId === profileId && e.ref.graphId === graphId);
  }

  private applied(profileId: string, graphId: string, state: StreamGraphState): void {
    for (const entry of this.entriesOn(profileId, graphId)) {
      const moved = entry.revision !== state.revision || entry.generation !== state.generation;
      entry.snapshot = state.snapshot as unknown as GraphSnapshot;
      entry.generation = state.generation;
      entry.revision = state.revision;
      entry.availability = 'live';
      entry.reason = null;
      entry.code = null;
      // Configuration is not on the stream: read it for exactly this revision.
      if (moved || entry.info === null) void this.refreshInfo(entry.key, entry.incarnation, state.generation, state.revision);
      if (moved) void this.refreshPublication(entry.key);
      for (const listener of this.eventListeners) listener({ type: 'repo.event', registration: entry.key, remote: true });
    }
    this.changed();
  }

  private mark(profileId: string, graphId: string, availability: Availability, why: string, code: string | null): void {
    for (const entry of this.entriesOn(profileId, graphId)) {
      // A closed subscription stays closed until a reconnect; a stale one only goes stale.
      if (entry.availability === 'closed' && availability === 'stale') continue;
      entry.availability = entry.snapshot === null && availability === 'stale' ? 'loading' : availability;
      entry.reason = why;
      entry.code = code;
    }
    this.changed();
  }

  /**
   * Read `info` and accept it only for the incarnation, generation and
   * revision it was asked about. A newer revision waits for its own event; an
   * older one is never shown over a newer graph.
   */
  private async refreshInfo(key: string, incarnation: number, generation: string, revision: string): Promise<void> {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    let answer;
    try {
      answer = await this.bridge.read<{ config: OrkConfig }>(entry.ref, 'info');
    } catch {
      return; // the picture keeps its last configuration; the next revision asks again
    }
    const now = this.entries.get(key);
    if (now === undefined || now.incarnation !== incarnation) return;
    if (answer.graphId !== now.ref.graphId || answer.generation !== generation || answer.revision !== revision) return;
    if (now.generation !== generation || now.revision !== revision) return;
    now.info = remoteInfo(answer.result.config, now.checkout);
    this.changed();
  }

  // ── calls ───────────────────────────────────────────────────────────

  /**
   * One `OrkClient` call against one open graph. A reply that arrives after
   * the graph was closed (or closed and opened again) is not applied: it
   * rejects with `ORK_STALE_GENERATION`, while a write's operation ID stays
   * tracked for its receipt.
   */
  async call<T>(key: string, op: ClientOp, args: unknown[] = []): Promise<T> {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      throw new RemoteGraphError(`${key} is not open in this window; nothing was sent`, 'ORK_NOT_FOUND', { outcome: 'refused' });
    }
    const { incarnation } = entry;
    const result = await remoteCall(
      {
        ref: entry.ref,
        bridge: this.bridge,
        checkout: entry.checkout,
        generation: () => this.entries.get(key)?.generation ?? null,
        snapshot: () => this.entries.get(key)?.snapshot ?? null,
        newOperationId: this.newOperationId,
        onWrite: (event) => this.track(key, event),
      },
      op,
      args,
    );
    const now = this.entries.get(key);
    if (now === undefined || now.incarnation !== incarnation) {
      throw new RemoteGraphError(
        `'${op}' was answered for a graph this window has since closed; nothing from it is applied`,
        'ORK_STALE_GENERATION',
        { outcome: 'refused' },
      );
    }
    if (op === 'sync') this.notePublication(key, result as Record<string, unknown>, null, 'sync', (this.publicationSeq += 1));
    return result as T;
  }

  /**
   * Read the graph's publication status — the read-only `publicationStatus`
   * operation: any reader may, and it records nothing, requests nothing and
   * changes nothing. Accepted only for the graph and incarnation it was
   * asked about; a service that does not offer it says so in the facts.
   */
  refreshPublication(key: string, checkFreshness = false): Promise<void> {
    const entry = this.entries.get(key);
    if (entry === undefined) return Promise.resolve();
    const slot = `${key}#${entry.incarnation}`;
    const reads = this.statusReads.get(slot);
    if (reads === undefined) {
      // Nothing running: read now.
      const running = this.readPublication(key, entry.incarnation, checkFreshness).finally(() => this.settleRead(slot, running));
      this.statusReads.set(slot, { running, queued: null });
      return running;
    }
    // One is running and may have started before whatever prompted this
    // request: queue exactly one fresh read behind it, shared by every caller
    // that asks meanwhile.
    if (reads.queued === null) {
      const next = { promise: Promise.resolve(), checkFreshness };
      next.promise = reads.running.then(() => this.readPublication(key, entry.incarnation, next.checkFreshness));
      reads.queued = next;
    }
    // A scheduled freshness check must survive coalescing with a manual read.
    reads.queued.checkFreshness ||= checkFreshness;
    return reads.queued.promise;
  }

  /** The running read finished: promote the queued one, if any, or free the slot. */
  private settleRead(slot: string, finished: Promise<void>): void {
    const reads = this.statusReads.get(slot);
    if (reads === undefined || reads.running !== finished) return;
    if (reads.queued === null) {
      this.statusReads.delete(slot);
      return;
    }
    const next = reads.queued.promise;
    reads.running = next;
    reads.queued = null;
    void next.finally(() => this.settleRead(slot, next));
  }

  private async readPublication(key: string, incarnation: number, checkFreshness: boolean): Promise<void> {
    const entry = this.entries.get(key);
    if (entry === undefined || entry.incarnation !== incarnation) return;
    const stream = this.streams.get(entry.ref.profileId);
    const checkpoint = checkFreshness ? stream?.checkpoint(entry.ref.graphId) : undefined;
    const seq = (this.publicationSeq += 1);
    try {
      const answer = await this.bridge.read<Record<string, unknown>>(entry.ref, 'publicationStatus');
      const now = this.entries.get(key);
      if (now === undefined || now.incarnation !== incarnation || answer.graphId !== now.ref.graphId) return;
      this.notePublication(key, answer.result, null, 'status', seq);
      // Only the slow poll checks freshness, bounding automatic recovery to its
      // cadence. A status read started by each incoming event would reconnect
      // repeatedly during a burst whose next event is already on its way.
      // Compare the authoritative read boundary, NEVER the published/recovery
      // heads: those legitimately lag accepted history. No content comes from
      // this reply; recovery must obtain a new authenticated stream snapshot.
      if (
        this.listening && checkpoint !== undefined &&
        typeof answer.generation === 'string' && typeof answer.revision === 'string' &&
        answer.result.acceptedRevision === answer.revision &&
        (answer.generation !== checkpoint.generation || answer.revision !== checkpoint.revision)
      ) stream?.recover(now.ref.graphId, checkpoint);
    } catch (err) {
      const now = this.entries.get(key);
      if (now === undefined || now.incarnation !== incarnation) return;
      if ((this.publicationApplied.get(key) ?? 0) > seq) return; // newer facts already arrived
      const e = err as { code?: string; message?: string };
      const message =
        e.code === 'ORK_CAPABILITY_UNSUPPORTED'
          ? 'this service does not report publication status to readers; Publish now asks for it'
          : (e.message ?? String(err));
      // A failed read never replaces facts the service gave earlier; it is shown beside them.
      const previous = this.publications.get(key);
      if (previous !== undefined && previous.error === null) {
        this.publications.set(key, { ...previous, refreshError: message });
        this.publicationApplied.set(key, seq);
        this.changed();
      } else this.notePublication(key, null, message, 'status', seq);
    }
  }

  /** Ask the service to publish now, and keep what it says about accepted, published and recoverable. */
  async requestPublication(key: string): Promise<void> {
    try {
      await this.call(key, 'sync');
    } catch (err) {
      this.notePublication(key, null, (err as Error).message, 'sync', (this.publicationSeq += 1));
    }
  }

  /** Apply facts learned at `seq`, unless newer facts are already shown. */
  private notePublication(
    key: string,
    result: Record<string, unknown> | null,
    error: string | null,
    source: PublicationFacts['source'],
    seq: number,
  ): void {
    if ((this.publicationApplied.get(key) ?? 0) > seq) return;
    this.publicationApplied.set(key, seq);
    this.publications.set(key, {
      key,
      at: this.now(),
      source,
      acceptedRevision: typeof result?.acceptedRevision === 'string' ? result.acceptedRevision : null,
      publication: (result?.publication as Record<string, unknown> | undefined) ?? { state: 'unknown' },
      recovery: (result?.recovery as Record<string, unknown> | undefined) ?? { state: 'unknown' },
      error,
      refreshError: null,
    });
    this.changed();
  }

  private track(key: string, event: WriteEvent): void {
    const at = this.now();
    if (event.kind === 'sent') {
      this.tracked.set(event.operationId, {
        operationId: event.operationId,
        operation: event.operation,
        key,
        state: 'pending',
        message: null,
        code: null,
        receipt: null,
        at,
      });
    } else if (event.kind === 'committed') {
      const t = this.tracked.get(event.operationId);
      if (t !== undefined) Object.assign(t, { state: 'committed', receipt: event.receipt, message: null, code: null });
    } else {
      const t = this.tracked.get(event.operationId);
      if (t !== undefined) {
        Object.assign(t, {
          state: event.error.outcome === 'unknown' ? 'unknown' : 'rejected',
          message: event.error.message,
          code: event.error.code,
          receipt: event.error.receipt ?? null,
        });
      }
    }
    // Keep every uncertain one; drop the oldest settled ones past the limit.
    if (this.tracked.size > TRACK_LIMIT) {
      for (const t of this.operations()) {
        if (this.tracked.size <= TRACK_LIMIT) break;
        if (t.state === 'committed' || t.state === 'rejected') this.tracked.delete(t.operationId);
      }
    }
    this.changed();
  }

  /** Ask for an uncertain write's receipt, under its original ID. Never resends it. */
  async checkOperation(operationId: string): Promise<void> {
    const t = this.tracked.get(operationId);
    if (t === undefined) return;
    const entry = this.entries.get(t.key);
    if (entry === undefined) return;
    try {
      const answer = await this.bridge.status(entry.ref, operationId);
      const receipt = answer.result.receipt;
      t.receipt = receipt;
      t.state = receipt.state === 'committed' ? 'committed' : receipt.state === 'rejected' ? 'rejected' : 'unknown';
      t.message = receipt.state === 'rejected' ? `rejected (${receipt.errorCode ?? 'no code'})` : t.state === 'unknown' ? `still ${receipt.state}` : null;
    } catch (err) {
      const e = err as RemoteGraphError;
      // No receipt is not proof nothing ran: it stays unknown, with the reason.
      t.state = 'unknown';
      t.message = e.message;
      t.code = e.code ?? null;
    }
    this.changed();
  }

  /** Forget a settled operation from the list. An uncertain one cannot be forgotten here. */
  dismissOperation(operationId: string): void {
    const t = this.tracked.get(operationId);
    if (t === undefined || t.state === 'pending' || t.state === 'unknown') return;
    this.tracked.delete(operationId);
    this.changed();
  }
}
