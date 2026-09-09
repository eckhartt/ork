import { randomBytes } from 'node:crypto';
import {
  ORK_HANDLE_INVALID,
  ORK_LOCAL_STATE_UNAVAILABLE,
  ORK_REPO_UNAVAILABLE,
  ORK_SESSION_INVALID,
  SESSION_EXPIRY_MS,
  SESSION_HEARTBEAT_MS,
  OrkError,
  type GraphSnapshot,
  type RepoOpenResult,
  type RepoRegistration,
} from '@ork/core';
import type { LocalState } from '../state/localState.js';
import {
  markUnavailable,
  registerRepository,
  toRegistration,
} from '../state/registrations.js';
import { RepositoryContext } from './context.js';
import {
  EventStream,
  STREAM_SUPERSEDED,
  type StreamSink,
  type Subscription,
} from './stream.js';
import {
  displayNameFor,
  fingerprintOf,
  resolveCheckout,
} from './identity.js';
import { acquireRepoLock } from './lock.js';
import {
  supervisedRunner,
  unsupervisedRunner,
  type SupervisedRunner,
  type Supervision,
} from './runner.js';

/**
 * The registry: sessions, handles, and the repository contexts they address.
 *
 * A **session** is the credential a client carries, and it is independent of
 * HTTP connection pooling: a replaced physical connection continues the same
 * session, and the session ends when it says so, when it goes quiet for
 * `SESSION_EXPIRY_MS`, or when the daemon does. A **handle** is a capability
 * bound to one epoch, one session, one registration and one incarnation; it is
 * not a repository identity and it has no lifetime of its own — it dies with
 * its session, with its registration's availability, or with the daemon epoch,
 * and never expires on a clock of its own (specification `01M21RJYQP`,
 * decision 4).
 *
 * A session also has at most one live **event stream**: one attached
 * WebSocket generation, which its subscriptions belong to. Attaching a
 * replacement invalidates the older one before it can deliver.
 *
 * Expiry removes handles, streams and subscriptions. It cancels nothing: an
 * operation this service already accepted runs to completion and answers,
 * because the client hanging up — or going quiet — is not a decision about
 * work already admitted.
 */

/** A random, credential-grade identifier. Never logged. */
const secret = (): string => randomBytes(24).toString('hex');

interface Session {
  id: string;
  openedAt: string;
  /**
   * When this session last said anything: any authenticated request, or a
   * heartbeat. The clock is injected, so the 15s/60s cadences are testable
   * without spending them.
   */
  lastSeen: number;
  handles: Set<string>;
  /** The one live event stream generation, or null while nothing is attached. */
  stream: EventStream | null;
}

/** Why a session stopped being one, for the stream that has to be told. */
export type SessionEnd = 'closed' | 'expired';

interface Handle {
  id: string;
  session: string;
  epoch: string;
  registration: string;
  /** The context this handle addresses, or null once it was invalidated. */
  context: RepositoryContext | null;
  /**
   * Why this handle's registration stopped being available, where that is what
   * ended it. It is kept rather than forgotten so the session that holds it is
   * told the *actionable* fact — the repository is gone or was replaced, and
   * reaching what is there now takes an explicit Open — instead of the bare
   * "not a handle of yours" a forgotten one would produce.
   */
  unavailable: string | null;
}

export interface RegistryOptions {
  /**
   * The clock, injected. Controlled time is how the 15-second and 60-second
   * cadences are proven without spending them (specification `01M21RJYQP`,
   * testing gate 4), and a service that read `Date.now()` in three places
   * could not be given one.
   */
  now?: () => number;
  /** How long without a word before a session is expired. */
  expiryMs?: number;
  /** What the daemon tells clients to heartbeat at. */
  heartbeatMs?: number;
  /**
   * How this daemon supervises Git, or null where it does not.
   *
   * The elected owner of a home has a home lock and a native host of its own
   * build, and every Git child it starts goes through the host with both
   * inherited (specification `01M21RJYQP`, decision 2). The per-repository
   * daemon the chassis still spawns has neither — it holds no home lock at
   * all — and runs Git directly, which is what it has always done and what
   * retires with `01M21W8639`.
   *
   * A getter rather than a value, for the same reason the clock is injected:
   * the registry is a field initializer on the daemon, and the daemon does not
   * know its own election until its constructor body has run.
   */
  supervision?: () => Supervision | null;
}

export class RepositoryRegistry {
  private readonly sessions = new Map<string, Session>();
  private readonly handles = new Map<string, Handle>();
  /** One context per repository, keyed by canonical common directory. */
  private readonly contexts = new Map<string, RepositoryContext>();
  /** Serializes `repo.open` so two callers cannot both build one context. */
  private opening: Promise<unknown> = Promise.resolve();
  /**
   * Every live event stream, newest last.
   *
   * The order is load-bearing: navigation goes to "the UI session whose event
   * stream generation attached most recently and is not expired" (decision 4),
   * and a stream invalidated by a newer generation is off this list before the
   * newer one is on it.
   */
  private readonly streams: EventStream[] = [];
  /** Daemon-wide, monotonic. A generation is never reused within an epoch. */
  private generations = 0;
  private readonly now: () => number;
  readonly expiryMs: number;
  readonly heartbeatMs: number;
  private readonly supervision: () => Supervision | null;

  /**
   * The home-lock-only runner: the Git children that happen before any
   * repository context exists — resolving which checkout a caller means — so
   * that even those hold the home lock. Built on first use, because a
   * per-repository daemon has no supervision to build it from.
   */
  private homeRunner: SupervisedRunner | null = null;

  constructor(
    private readonly epoch: string,
    private readonly localState: () => LocalState | null,
    options: RegistryOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.expiryMs = options.expiryMs ?? SESSION_EXPIRY_MS;
    this.heartbeatMs = options.heartbeatMs ?? SESSION_HEARTBEAT_MS;
    this.supervision = options.supervision ?? (() => null);
  }

  /**
   * The seam a Git call outside any repository context runs through.
   *
   * With supervision it is the home-lock runner; without it, undefined, and
   * the caller's own default (the direct seam) stands.
   */
  private homeSeam(): SupervisedRunner | null {
    const supervision = this.supervision();
    if (supervision === null) return null;
    if (this.homeRunner === null) this.homeRunner = supervisedRunner(supervision, null);
    return this.homeRunner;
  }

  // ── sessions ────────────────────────────────────────────────────────

  openSession(): Session {
    const session: Session = {
      id: secret(),
      openedAt: new Date().toISOString(),
      lastSeen: this.now(),
      handles: new Set(),
      stream: null,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  /**
   * Say this session is still there.
   *
   * Every authenticated request comes through here — the heartbeat op is for
   * the client that has nothing else to send, not a second mechanism — so a
   * session busy doing work is never expired out from under it.
   */
  private touch(session: Session): Session {
    session.lastSeen = this.now();
    return session;
  }

  /** `session.heartbeat`: touch it, and answer with the cadence to keep. */
  heartbeat(session: Session): { session: string; epoch: string; heartbeatMs: number; expiryMs: number } {
    this.touch(session);
    return {
      session: session.id,
      epoch: this.epoch,
      heartbeatMs: this.heartbeatMs,
      expiryMs: this.expiryMs,
    };
  }

  /**
   * Expire every session that has gone quiet for longer than the window.
   *
   * Called on a timer, and callable directly, which is what lets controlled
   * time prove the rule: advance the clock, sweep, and assert the handles are
   * refused — with the operation that was already accepted still completing,
   * because nothing here touches it.
   */
  sweep(): string[] {
    const cutoff = this.now() - this.expiryMs;
    const expired: string[] = [];
    for (const session of [...this.sessions.values()]) {
      if (session.lastSeen > cutoff) continue;
      expired.push(session.id);
      this.end(session, 'expired');
    }
    return expired;
  }

  /** Drop a session: its handles, its stream, its subscriptions. Never its work. */
  private end(session: Session, why: SessionEnd): number {
    const count = session.handles.size;
    for (const handle of session.handles) this.handles.delete(handle);
    session.handles.clear();
    this.sessions.delete(session.id);
    session.stream?.invalidate(
      ORK_SESSION_INVALID,
      why === 'expired'
        ? 'this logical session expired: nothing was heard from it inside the expiry window, so ' +
            'its handles and subscriptions are gone. open a new session, reacquire the ' +
            'repository and take a fresh snapshot — there is no replay'
        : 'this logical session was closed, so its handles and subscriptions are gone',
    );
    session.stream = null;
    return count;
  }

  /**
   * The session a request names, or a refusal.
   *
   * Definitive before admission: nothing has happened, so a client can retry
   * with a fresh session rather than wondering what it left behind.
   */
  requireSession(id: string | undefined): Session {
    const session = id === undefined ? undefined : this.sessions.get(id);
    // Expiry is a fact about the session, not about when the sweep last ran.
    // A session that has been quiet past the window is invalid the moment it
    // is asked about, and the sweep is housekeeping that releases what such a
    // session was holding when nobody asks at all.
    if (session !== undefined && session.lastSeen <= this.now() - this.expiryMs) {
      this.end(session, 'expired');
      throw new OrkError(
        'this logical session expired: nothing was heard from it inside the expiry window. ' +
          'nothing was admitted — open a new session, reacquire the repositories you had, and ' +
          'send it again. heartbeat every ' +
          `${Math.round(this.heartbeatMs / 1000)}s to keep one alive while you wait on a long ` +
          'operation',
        ORK_SESSION_INVALID,
      );
    }
    if (session === undefined) {
      throw new OrkError(
        'this request names no logical session this service issued, or names one that has been ' +
          'closed or expired. nothing was admitted — open a session with session.open, reacquire ' +
          'the repositories you had, and send it again',
        ORK_SESSION_INVALID,
      );
    }
    // Naming a session is saying you are still there. A long operation on one
    // connection keeps its own session alive without a heartbeat.
    return this.touch(session);
  }

  /**
   * Close a session: its handles go with it, immediately.
   *
   * "Session expiry removes handles/subscriptions but does not cancel accepted
   * operations" — so the handles are dropped here and the contexts are left
   * exactly as they are, still finishing whatever they accepted.
   */
  closeSession(id: string): { closed: boolean; handles: number } {
    const session = this.sessions.get(id);
    if (session === undefined) return { closed: false, handles: 0 };
    return { closed: true, handles: this.end(session, 'closed') };
  }

  get openSessions(): number {
    return this.sessions.size;
  }

  /** When a session was last heard from. For tests and diagnostics only. */
  lastSeen(id: string): number | null {
    return this.sessions.get(id)?.lastSeen ?? null;
  }

  // ── event streams ───────────────────────────────────────────────────

  /**
   * Attach an event stream to a session, and answer with its generation.
   *
   * A session permits one live generation: a replacement invalidates the older
   * stream *before* it is put in its place, so there is no instant at which
   * two streams of one session could both deliver.
   */
  attach(session: Session, sink: StreamSink, ui: boolean): EventStream {
    this.touch(session);
    session.stream?.invalidate(STREAM_SUPERSEDED.code, STREAM_SUPERSEDED.message);
    this.generations += 1;
    const stream = new EventStream(this.generations, session.id, ui, sink, (closed) => {
      const at = this.streams.indexOf(closed);
      if (at !== -1) this.streams.splice(at, 1);
      const owner = this.sessions.get(closed.session);
      if (owner?.stream === closed) owner.stream = null;
    });
    session.stream = stream;
    this.streams.push(stream);
    return stream;
  }

  /** Every live stream, oldest first. */
  get liveStreams(): EventStream[] {
    return this.streams.filter((stream) => stream.live);
  }

  /**
   * The UI stream that attached most recently and is still live, or null.
   *
   * Decision 4's delivery rule for navigation, and the reason the stream list
   * is kept in attach order: "a stream invalidated by a newer generation never
   * receives navigation".
   */
  get newestUiStream(): EventStream | null {
    for (let at = this.streams.length - 1; at >= 0; at -= 1) {
      const stream = this.streams[at]!;
      if (stream.live && stream.ui) return stream;
    }
    return null;
  }

  /**
   * Subscribe a stream to a repository it holds a handle for.
   *
   * Everything that can refuse does so on the stream, by name, without ending
   * it: a bad handle is one subscription's problem and not the socket's. What
   * succeeds puts the snapshot frame on the wire from inside the repository
   * lane, so every event of that subscription is ordered after it and carries
   * a strictly greater sequence.
   */
  async subscribe(stream: EventStream, id: string, handleId: string): Promise<void> {
    const session = this.sessions.get(stream.session);
    if (session === undefined) {
      stream.refuse(
        ORK_SESSION_INVALID,
        'the session this stream attached with is no longer valid, so it holds no handles. ' +
          'open a new session, reacquire the repository and subscribe again',
        id,
      );
      return;
    }
    this.touch(session);
    let record: { context: RepositoryContext; registration: string; handle: string };
    try {
      record = this.requireHandleRecord(session, handleId);
    } catch (err) {
      const error = err as Error & { code?: string };
      stream.refuse(error.code ?? ORK_HANDLE_INVALID, error.message, id);
      return;
    }
    // Re-subscribing under an id this stream already uses replaces it rather
    // than doubling it: a client that resubscribed after a gap must not be
    // delivered to twice.
    stream.unsubscribe(id);
    const subscription: Subscription = {
      id,
      handle: record.handle,
      registration: record.registration,
      context: record.context,
      sequence: 0,
      release: () => record.context.unsubscribe(subscriber),
    };
    const subscriber = (sequence: number, snapshot: GraphSnapshot): void => {
      subscription.sequence = sequence;
      stream.send({
        type: 'repo.event',
        session: stream.session,
        generation: stream.generation,
        handle: record.handle,
        subscription: id,
        registration: record.registration,
        sequence,
        snapshot,
      });
    };
    try {
      await record.context.subscribe(subscriber, (snapshot, sequence) => {
        subscription.sequence = sequence;
        stream.subscribe(subscription);
        stream.send({
          type: 'repo.snapshot',
          session: stream.session,
          generation: stream.generation,
          handle: record.handle,
          subscription: id,
          registration: record.registration,
          sequence,
          info: record.context.info,
          snapshot,
        });
      });
    } catch (err) {
      const error = err as Error & { code?: string };
      stream.unsubscribe(id);
      stream.refuse(error.code ?? ORK_REPO_UNAVAILABLE, error.message, id);
    }
  }

  /** Send one frame to every live stream — or to the UI ones only. */
  broadcastStreams(event: Parameters<EventStream['send']>[0], uiOnly = false): number {
    let delivered = 0;
    for (const stream of [...this.streams]) {
      if (!stream.live) continue;
      if (uiOnly && !stream.ui) continue;
      if (stream.send(event)) delivered += 1;
    }
    return delivered;
  }

  // ── handles ─────────────────────────────────────────────────────────

  /**
   * The context a handle addresses, or `ORK_HANDLE_INVALID`.
   *
   * One code for four different mistakes — missing, foreign, expired,
   * invalidated — because from this side they are the same fact: the caller
   * named a capability it does not have. Naming which of the four it was would
   * tell an unauthorized caller whether a handle exists.
   */
  requireHandle(session: Session, id: string | undefined): RepositoryContext {
    return this.requireHandleRecord(session, id).context;
  }

  /**
   * The same check, answering with the registration as well as the context.
   *
   * A subscription frame names the registration it is about — a node ID means
   * nothing without one, and two clones of a repository have the same node IDs
   * (specification `01M21RJYQP`, decision 3) — so the caller needs both.
   */
  requireHandleRecord(
    session: Session,
    id: string | undefined,
  ): { context: RepositoryContext; registration: string; handle: string } {
    const handle = id === undefined ? undefined : this.handles.get(id);
    // Missing, foreign or from another epoch: one code for all three, because
    // from this side they are one fact — the caller named a capability it does
    // not have — and distinguishing them would tell it whether one exists.
    if (handle === undefined || handle.session !== session.id || handle.epoch !== this.epoch) {
      throw new OrkError(
        'this request names no repository handle this session holds. handles belong to one ' +
          'session, one registration and one incarnation of it, and one run of this service: ' +
          'open the repository again with repo.open',
        ORK_HANDLE_INVALID,
      );
    }
    // A handle that *was* this session's and whose registration went away is a
    // different answer, because it has a different remedy: the identifier
    // table calls that ORK_REPO_UNAVAILABLE, and the remedy is an explicit
    // Open, which creates a new registration and transfers nothing.
    if (handle.unavailable !== null || handle.context === null || handle.context.dead) {
      throw new OrkError(
        `the repository this handle addresses is no longer available: ${
          handle.unavailable ?? 'its registration was invalidated'
        }. its handles are invalid and nothing transfers — open the repository again to register ` +
          'the directory that is there now, which is a new registration with its own state',
        ORK_REPO_UNAVAILABLE,
      );
    }
    return { context: handle.context, registration: handle.registration, handle: handle.id };
  }

  /** Every handle a request may **not** carry: global operations reject one. */
  rejectHandle(id: string | undefined): void {
    if (id === undefined) return;
    throw new OrkError(
      'this is a global operation and it does not take a repository handle. a handle is not a ' +
        'current selection — name the repository through an operation that has one, or drop it',
      ORK_HANDLE_INVALID,
    );
  }

  releaseHandle(session: Session, id: string): boolean {
    const handle = this.handles.get(id);
    if (handle === undefined || handle.session !== session.id) return false;
    this.handles.delete(id);
    session.handles.delete(id);
    return true;
  }

  // ── repositories ────────────────────────────────────────────────────

  /**
   * Open a repository for a session, and answer with a handle.
   *
   * The order is the contract (specification `01M21RJYQP`, decision 3):
   *
   * 1. Resolve the invoking checkout with Git and realpath its common
   *    directory. That is the repository, and it is what linked worktrees and
   *    symlink aliases collapse onto.
   * 2. Fingerprint the directory. A platform that cannot supply the fields
   *    refuses rather than falling back to path equality.
   * 3. Register it in local state, superseding a live registration whose
   *    incarnation no longer matches.
   * 4. Take the repository lock, nonblocking. Another home's lock is a
   *    refusal, never a wait.
   * 5. Build the context — one store, its queue, its cache, its watcher.
   * 6. Issue a handle bound to epoch, session, registration and incarnation.
   *
   * Serialized against itself, because two sessions opening one repository at
   * the same moment must reach one context and one lock, not two.
   */
  async open(session: Session, input: { checkout: string; init?: boolean }): Promise<RepoOpenResult> {
    const run = this.opening.then(
      () => this.openOne(session, input),
      () => this.openOne(session, input),
    );
    this.opening = run.catch(() => undefined);
    return run;
  }

  private async openOne(
    session: Session,
    input: { checkout: string; init?: boolean },
  ): Promise<RepoOpenResult> {
    const home = this.homeSeam();
    const resolved =
      home === null
        ? await resolveCheckout(input.checkout)
        : await resolveCheckout(input.checkout, home.seam);
    // Throws ORK_REPO_IDENTITY_UNSUPPORTED where the platform cannot answer;
    // null is a common directory Git named and the filesystem does not have,
    // which is not a thing that happens without a race, and is refused as
    // unavailable rather than registered.
    const incarnation = fingerprintOf(resolved.commonDir);
    if (incarnation === null) {
      throw new OrkError(
        `${resolved.commonDir} is not there: git named it as this checkout's common directory ` +
          'and the filesystem does not have it',
        'ORK_REPO_UNAVAILABLE',
      );
    }

    const existing = this.contexts.get(resolved.commonDir);
    if (existing !== undefined && !existing.dead) {
      // One repository, one context: a second checkout of it — a linked
      // worktree, a symlink alias, the same path again — joins the context
      // that is already open rather than building a second store on one graph.
      // The fingerprint is revalidated first, as every acquisition must be.
      existing.validate();
      // An explicit Open re-reads the graph, the recency map and the
      // repository configuration. Git stays authoritative for all three
      // (`01M21RJYQP`, Solution), and the watcher — the ordinary path for an
      // external edit — is a debounced observer, so a command that runs right
      // after a `git` the daemon did not make would otherwise be answered from
      // a cache older than the checkout it is standing in. An acquisition is
      // the client saying it is starting fresh with this repository; the
      // repository state table already has acquisitions retrying the load.
      await existing.store.invalidate();
      // And the format gate with it: the stamp can be raised under a live
      // context by a pull or another machine's migration, and a command that
      // ran after that must be refused rather than answered from a graph this
      // build does not claim to understand.
      await existing.store.revalidateFormat();
      const registration = await this.record(resolved, incarnation);
      return this.issue(session, existing, registration);
    }

    const registration = await this.record(resolved, incarnation);
    const lock = acquireRepoLock(resolved.commonDir);
    // The runner is built here, between the lock and the store, because it is
    // the lock's descriptor it hands down: every git child of this context
    // inherits *this* open file description, which is what keeps the
    // repository locked past the death of this process.
    const supervision = this.supervision();
    const runner =
      supervision === null ? unsupervisedRunner() : supervisedRunner(supervision, lock.fd);
    let context: RepositoryContext;
    try {
      context = await RepositoryContext.build({
        registration,
        incarnation,
        checkout: resolved.checkout,
        lock,
        runner,
        ...(input.init === true ? { init: true } : {}),
        onUnavailable: (dead, reason) => void this.invalidate(dead, reason),
      });
    } catch (err) {
      // Failed or uncertain acquisition never admits the context, and never
      // keeps the lock either.
      lock.release();
      throw err;
    }
    this.contexts.set(resolved.commonDir, context);
    return this.issue(session, context, registration);
  }

  /** Write the registration, through local state, and answer with its row. */
  private async record(
    resolved: { commonDir: string; repoRoot: string; checkout: string },
    incarnation: { device: string; inode: string; birth: string },
  ): Promise<RepoRegistration> {
    const state = this.localState();
    if (state === null) {
      throw new OrkError(
        'this service owns no local state, so it cannot register a repository. only the elected ' +
          "owner of an ork home holds the home lock that makes it that home's one writer",
        ORK_LOCAL_STATE_UNAVAILABLE,
      );
    }
    const result = await state.guard('registering a repository', (db) =>
      registerRepository(db, {
        commonDir: resolved.commonDir,
        incarnation,
        checkout: resolved.checkout,
        displayName: displayNameFor(resolved.repoRoot),
      }),
    );
    return toRegistration(result.row);
  }

  private async issue(
    session: Session,
    context: RepositoryContext,
    registration: RepoRegistration,
  ): Promise<RepoOpenResult> {
    const handle: Handle = {
      id: secret(),
      session: session.id,
      epoch: this.epoch,
      registration: registration.id,
      context,
      unavailable: null,
    };
    this.handles.set(handle.id, handle);
    session.handles.add(handle.id);
    return {
      handle: handle.id,
      session: session.id,
      epoch: this.epoch,
      registration,
      info: await context.client.info(),
      availability: registration.availability,
    };
  }

  /**
   * A registration whose directory is gone or replaced: mark it unavailable,
   * invalidate its handles, and drop the context.
   *
   * The context is closed rather than kept, which releases the repository lock
   * — there is nothing left to own. Persisted state stays: the registration
   * row survives as history, because tabs, drafts and tethers are attached to
   * it and deleting it would silently reassign them.
   */
  private async invalidate(context: RepositoryContext, reason: string): Promise<void> {
    if (this.contexts.get(context.commonDir) === context) {
      this.contexts.delete(context.commonDir);
    }
    for (const handle of this.handles.values()) {
      if (handle.context === context) {
        handle.context = null;
        // Kept, not dropped: the session that holds it is owed the reason, and
        // it goes away with the session like any other handle.
        handle.unavailable = reason;
      }
    }
    // Subscriptions on that repository are told, and dropped: a subscriber
    // that heard nothing would sit waiting for events from a registration
    // whose handles are already invalid.
    for (const stream of [...this.streams]) {
      if (!stream.live) continue;
      for (const subscription of [...stream.subscriptions]) {
        if (subscription.context !== context) continue;
        stream.unsubscribe(subscription.id);
        stream.refuse(
          ORK_REPO_UNAVAILABLE,
          `the repository this subscription follows is unavailable: ${reason}. nothing ` +
            'transfers — open the repository again and subscribe to the new registration',
          subscription.id,
        );
      }
    }
    const state = this.localState();
    if (state !== null) {
      await state
        .guard('marking a registration unavailable', (db) => markUnavailable(db, context.registration.id))
        .catch(() => {
          /* local state may itself be the failure; the in-memory invalidation still stands */
        });
    }
    await context.close().catch(() => {});
  }

  /** Every open context — what a drain sums its pending commits across. */
  get contextsOpen(): RepositoryContext[] {
    return [...this.contexts.values()];
  }

  /** Commits owed across every open repository. */
  get pendingWrites(): number {
    let total = 0;
    for (const context of this.contexts.values()) total += context.pendingWrites;
    return total;
  }

  /** Wait for every open repository's write queue to empty. */
  async idle(): Promise<void> {
    for (const context of this.contexts.values()) await context.store.idle().catch(() => {});
  }

  /**
   * Close everything: contexts, their supervised children, their locks, and
   * every session.
   *
   * The home-lock runner settles last and on its own, because its children
   * belong to no repository: they are the `rev-parse`s that were deciding
   * which one a caller meant.
   */
  async close(): Promise<void> {
    const contexts = [...this.contexts.values()];
    this.contexts.clear();
    this.handles.clear();
    for (const stream of [...this.streams]) stream.dropped();
    this.streams.length = 0;
    this.sessions.clear();
    for (const context of contexts) await context.close().catch(() => {});
    if (this.homeRunner !== null) {
      this.homeRunner.closeAdmission();
      await this.homeRunner.settle();
    }
  }
}

export type { Session };
