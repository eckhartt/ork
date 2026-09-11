import { randomBytes } from 'node:crypto';
import {
  ORK_HANDLE_INVALID,
  ORK_LOCAL_STATE_UNAVAILABLE,
  ORK_REPO_UNAVAILABLE,
  ORK_SESSION_INVALID,
  REPO_EVICTION_MS,
  SESSION_EXPIRY_MS,
  SESSION_HEARTBEAT_MS,
  OrkError,
  type GraphSnapshot,
  type RepoIncarnation,
  type RepoOpenResult,
  type RepoRegistration,
  type RepoState,
} from '@ork/core';
import type { LocalState } from '../state/localState.js';
import {
  markUnavailable,
  registerRepository,
  registrationById,
  toRegistration,
} from '../state/registrations.js';
import { AVAILABLE } from '../state/schema.js';
import { RepositoryContext, type RepoSubscriber } from './context.js';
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
  sameIncarnation,
} from './identity.js';
import { acquireRepoLock } from './lock.js';
import {
  supervisedRunner,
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

/**
 * A live repository context, and the pin holding it that way.
 *
 * The release is what the caller owes back, and it must be paid in a
 * `finally`: a pin that is never released is a repository that is never
 * evicted, which is the state this ticket exists to end.
 */
export interface PinnedContext {
  context: RepositoryContext;
  registration: string;
  handle: string;
  release: () => void;
}

interface Handle {
  id: string;
  session: string;
  epoch: string;
  registration: string;
  /**
   * Everything reacquisition needs, carried on the handle itself.
   *
   * An evicted context is gone from the registry but its handles are not: "it
   * keeps registration, local-state rows and handles' registration binding".
   * The next operation through one of these rebuilds the context, and it must
   * do so without a local-state read — local state may itself be unavailable,
   * and a handle that could only be used while SQLite was healthy would be a
   * handle whose lifetime was not the one decision 4 gives it.
   */
  commonDir: string;
  incarnation: RepoIncarnation;
  checkout: string;
  row: RepoRegistration;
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
   * How to supervise a Git child: the native host and the home lock's slot.
   *
   * A getter rather than a value, for the same reason the clock is injected:
   * the registry is built inside the daemon's constructor, and the daemon does
   * not know its own election until that body has run.
   */
  supervision: () => Supervision;
  /**
   * How long after its last pin a context is evicted. The specification's 30
   * seconds in production; a suite proving the race shortens it or, better,
   * passes `schedule` and fires the timer by hand.
   */
  evictionMs?: number;
  /**
   * How a delay is scheduled, and cancelled — the eviction clock, injected.
   *
   * "Exercise pin/eviction races using controlled time, not wall-clock sleeps"
   * (testing gate 2). A test passes a scheduler it fires itself, so the
   * instant a pin and an eviction contend is a thing it chooses rather than a
   * thing it races.
   */
  schedule?: (run: () => void, ms: number) => () => void;
  /**
   * The repository-local maintenance fence, consulted before every
   * acquisition: a reason to refuse, or null.
   *
   * "Reacquisition obtains ownership again and checks the incarnation and
   * maintenance fence before rebuilding a context." The fence itself — a
   * durable record an import writes and removes — is `01M21W88E2`'s; this is
   * the hook it fills in, and it answers with the code as well as the message
   * so that this ticket does not name a refusal the ticket that owns it has
   * not chosen yet.
   */
  fence?: (commonDir: string) => { code: string; message: string; owned?: boolean } | null;
}

export class RepositoryRegistry {
  private readonly sessions = new Map<string, Session>();
  private readonly handles = new Map<string, Handle>();
  /** One context per repository, keyed by canonical common directory. */
  private readonly contexts = new Map<string, RepositoryContext>();
  /**
   * The acquisition lane of each repository, keyed by common directory.
   *
   * Per repository and not global, which is the point: two callers opening
   * *one* repository must reach one context and one lock, and a caller opening
   * a *different* one must not wait behind the `git` the first is running.
   * Acquisition takes a lock and opens a store, and both of those are Git —
   * the exact work decision 3 says must be awaited "without holding the global
   * registry".
   */
  private readonly acquiring = new Map<string, Promise<unknown>>();
  /**
   * Evictions still tearing down, keyed by common directory.
   *
   * A reacquisition of a repository whose eviction has not finished releasing
   * the lock must wait for it rather than race it: two `flock`s in one process
   * are two open file descriptions and the second is refused, so not waiting
   * would report this home's own eviction as another home's ownership.
   */
  private readonly evicting = new Map<string, Promise<void>>();
  /** Cancels the pending eviction of a repository, where one is scheduled. */
  private readonly evictions = new Map<string, () => void>();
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
  private readonly supervision: () => Supervision;
  private readonly evictionMs: number;
  private readonly schedule: (run: () => void, ms: number) => () => void;
  private readonly fence: (
    commonDir: string,
  ) => { code: string; message: string; owned?: boolean } | null;

  /**
   * The home-lock-only runner: the Git children that happen before any
   * repository context exists — resolving which checkout a caller means — so
   * that even those hold the home lock. Built on first use, because the
   * daemon cannot resolve its own host until it is elected.
   */
  private homeRunner: SupervisedRunner | null = null;

  constructor(
    private readonly epoch: string,
    private readonly localState: () => LocalState | null,
    options: RegistryOptions,
  ) {
    this.now = options.now ?? (() => Date.now());
    this.expiryMs = options.expiryMs ?? SESSION_EXPIRY_MS;
    this.heartbeatMs = options.heartbeatMs ?? SESSION_HEARTBEAT_MS;
    this.supervision = options.supervision;
    this.evictionMs = options.evictionMs ?? REPO_EVICTION_MS;
    this.schedule =
      options.schedule ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
    this.fence = options.fence ?? (() => null);
  }

  /**
   * The seam a Git call outside any repository context runs through: the
   * home-lock runner, so that even the two `rev-parse`s that decide which
   * checkout a caller means hold the home lock.
   */
  private homeSeam(): SupervisedRunner {
    if (this.homeRunner === null) this.homeRunner = supervisedRunner(this.supervision(), null);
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
    let record: PinnedContext;
    try {
      // A subscription pins its context, and the pin is taken here — before
      // the snapshot — so that the repository cannot be evicted between
      // acquiring it and delivering the first frame. It is released by the
      // subscription's own `release`, which the stream calls on unsubscribe,
      // on invalidation and when the socket drops.
      record = await this.acquireHandle(session, handleId);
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
      release: () => {
        record.context.unsubscribe(subscriber);
        // The pin goes with the subscription, always: a stream that dropped
        // without unsubscribing would otherwise pin its repository open for
        // the life of the service.
        record.release();
      },
    };
    const subscriber: RepoSubscriber = {
      event: (sequence: number, snapshot: GraphSnapshot): void => {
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
      },
      // The state change is delivered on the same subscription and carries the
      // sequence rather than advancing it: nothing about the graph changed,
      // only whether it can be served.
      state: (state: RepoState, reason: string | null, sequence: number): void => {
        stream.send({
          type: 'repo.state',
          session: stream.session,
          generation: stream.generation,
          handle: record.handle,
          subscription: id,
          registration: record.registration,
          state,
          reason,
          sequence,
        });
      },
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
      // The pin too: `stream.unsubscribe` only releases a subscription the
      // stream actually holds, and a snapshot that threw never got that far.
      record.release();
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

  /** Is this repository open in memory right now? For tests and diagnostics. */
  contextFor(commonDir: string): RepositoryContext | null {
    return this.contexts.get(commonDir) ?? null;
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
  ): { context: RepositoryContext; registration: string; handle: string; checkout: string } {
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
    //
    // An *evicted* context is neither of those and is not checked here: the
    // handle is still good, the registration is still there, and the caller
    // that needs a live context asks `acquireHandle` for one, which rebuilds
    // it. Only invalidation invalidates handles.
    if (handle.unavailable !== null || handle.context === null || handle.context.unavailable) {
      throw new OrkError(
        `the repository this handle addresses is no longer available: ${
          handle.unavailable ?? 'its registration was invalidated'
        }. its handles are invalid and nothing transfers — open the repository again to register ` +
          'the directory that is there now, which is a new registration with its own state',
        ORK_REPO_UNAVAILABLE,
      );
    }
    return {
      context: handle.context,
      registration: handle.registration,
      handle: handle.id,
      // The checkout the handle was taken out against. A navigation carries it
      // so a window with this repository closed can open it — `repo.open`
      // takes a path, and a registration ID names none (`01M21W893A`).
      checkout: handle.checkout,
    };
  }

  /**
   * The same check, and a **pin** on a live context: what every accepted
   * operation runs through.
   *
   * Three things happen here in one place because they are one rule. The
   * handle is checked. The context is made live — rebuilt, if it was evicted,
   * which reacquires the lock and re-validates the incarnation and the
   * maintenance fence. And a pin is taken, so that from this moment until the
   * caller releases it, nothing evicts the repository underneath the operation
   * ("eviction never races an accepted operation").
   *
   * The pin on a context that is already live is taken **synchronously**,
   * before this function's first `await`, which is what makes "a new pin
   * cancels eviction atomically" true rather than probable.
   */
  async acquireHandle(session: Session, id: string | undefined): Promise<PinnedContext> {
    const handle = this.handleFor(session, id);
    const live = handle.context;
    if (live !== null && !live.dead) {
      return { context: live, registration: handle.registration, handle: handle.id, release: live.pin() };
    }
    const context = await this.reacquire(handle);
    return {
      context,
      registration: handle.registration,
      handle: handle.id,
      release: context.pin(),
    };
  }

  /** The handle row behind `requireHandleRecord`, with the same refusals. */
  private handleFor(session: Session, id: string | undefined): Handle {
    this.requireHandleRecord(session, id);
    return this.handles.get(id as string)!;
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
   * Steps 4 and 5 are serialized **per repository** and not globally. Two
   * sessions opening one repository at the same moment must reach one context
   * and one lock; a session opening a *different* one must not queue behind
   * the `git` this one is running, which is the same rule as the lane and for
   * the same reason.
   *
   * Step 1 runs outside that serialization, because the repository a caller
   * means is not known until `git` has answered: two callers naming one
   * checkout each pay a `rev-parse` and then meet at the lane.
   */
  async open(
    session: Session,
    input: { checkout: string; init?: boolean; maintenance?: boolean },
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
        ORK_REPO_UNAVAILABLE,
      );
    }
    return this.onAcquisitionLane(resolved.commonDir, () =>
      this.openOne(
        session,
        resolved,
        incarnation,
        input.init === true,
        input.maintenance === true,
      ),
    );
  }

  /**
   * Run one acquisition of one repository, after every other acquisition of
   * *that* repository and independently of every other repository's.
   */
  private onAcquisitionLane<T>(commonDir: string, run: () => Promise<T>): Promise<T> {
    const previous = this.acquiring.get(commonDir) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.acquiring.set(commonDir, settled);
    void settled.then(() => {
      // Only the last acquisition clears the lane, so a repository nobody is
      // opening leaves no entry behind and one being opened keeps its order.
      if (this.acquiring.get(commonDir) === settled) this.acquiring.delete(commonDir);
    });
    return next;
  }

  private async openOne(
    session: Session,
    resolved: { commonDir: string; repoRoot: string; checkout: string },
    incarnation: RepoIncarnation,
    init: boolean,
    maintenance: boolean,
  ): Promise<RepoOpenResult> {
    const existing = this.contexts.get(resolved.commonDir);
    if (existing !== undefined && !existing.dead) {
      // One repository, one context: a second checkout of it — a linked
      // worktree, a symlink alias, the same path again — joins the context
      // that is already open rather than building a second store on one graph.
      // The fingerprint is revalidated first, as every acquisition must be.
      existing.validate();
      // The Open is pinned for as long as it runs, like any other accepted
      // operation, so the repository cannot be evicted between the
      // revalidation and the handle being issued.
      const pin = existing.pin();
      try {
        // And the format gate: the stamp can be raised under a live context by
        // a pull or another machine's migration, and a command that ran after
        // that must be refused rather than answered from a graph this build
        // does not claim to understand.
        // `revalidateVerdict`, not `revalidateFormat`: the service needs the
        // difference between "this build cannot read that" and "that has not
        // been converted yet". A newer format still throws from in here — it
        // has no state and no handle worth issuing — and a below-floor one
        // comes back as a verdict, so a migrate-required repository opened a
        // second time is answered rather than refused.
        const verdict = await existing.store.revalidateVerdict();
        // And the state moves with it. A live `ready` context on a branch that
        // is no longer format 3 has to stop answering ordinary operations
        // here, not at whichever read next happens to notice.
        existing.reclassify(verdict);
        // An explicit Open re-reads the graph, the recency map and the
        // repository configuration. Git stays authoritative for all three
        // (`01M21RJYQP`, Solution), and the watcher — the ordinary path for an
        // external edit — is a debounced observer, so a command that runs right
        // after a `git` the daemon did not make would otherwise be answered from
        // a cache older than the checkout it is standing in. An acquisition is
        // the client saying it is starting fresh with this repository; the
        // repository state table already has acquisitions retrying the load.
        //
        // It answers rather than throws. A graph that will not load leaves the
        // repository `failed`, and `failed` still hands back a handle: handles
        // stay valid there, and a client with no handle could not ask for the
        // retry that clears it.
        // ...but a reload runs on the repository's operation lane, and that
        // lane may be occupied by a Git child that is going to take minutes:
        // a credential prompt, a slow push. Every command opens the repository
        // before it does anything else, so forcing the reload here would put
        // every read in this repository behind that write — and decision 3
        // says the opposite, that a read may answer from the last completed
        // graph while a write is running as long as it says which graph it
        // read. So the refresh happens when the lane is idle, which is the
        // case it exists for, and is skipped while a write is in flight, whose
        // own completion publishes a newer graph anyway. A `failed` repository
        // reloads either way: the state table has an acquisition retrying the
        // load, and a client with no fresh graph has nothing to work from.
        //
        // A repository that has nothing to reload is skipped: migrate-required
        // has no graph this build will read, and maintenance is a conversion
        // in flight.
        if (
          verdict === 'current' &&
          existing.state !== 'maintenance' &&
          (existing.pendingWrites === 0 || existing.state === 'failed')
        ) {
          await existing.reload();
        }
        const registration = await this.record(resolved, incarnation);
        return await this.issue(session, existing, registration, resolved.checkout, incarnation);
      } finally {
        pin();
      }
    }

    const registration = await this.record(resolved, incarnation);
    const context = await this.build(
      registration,
      incarnation,
      resolved.checkout,
      init,
      maintenance,
    );
    const pin = context.pin();
    try {
      return await this.issue(session, context, registration, resolved.checkout, incarnation);
    } finally {
      pin();
    }
  }

  /**
   * Take ownership of a repository and build its context.
   *
   * The steps an acquisition owes, in order and all of them: the maintenance
   * fence, the incarnation, the lock, the runner bound to that lock, the
   * store. It is what an Open of an unopened repository runs and what a
   * reacquisition after eviction runs — one path, so that a repository coming
   * back after eviction is checked exactly as hard as one opened for the first
   * time ("reacquisition obtains ownership again and checks the incarnation
   * and maintenance fence before rebuilding a context").
   */
  private async build(
    registration: RepoRegistration,
    incarnation: RepoIncarnation,
    checkout: string,
    init = false,
    /**
     * Open this repository *for maintenance*: past its own home's fence.
     *
     * "Expose migration status, resume, and recovery inspection without normal
     * graph admission" (decision 9). A fenced repository must be reachable by
     * the home that fenced it, or a conversion interrupted between its phases
     * could never be finished — the resume would be refused by the fence it is
     * there to remove. It is not a way past *another* home's fence, and the
     * context it produces refuses every ordinary operation regardless of
     * format.
     */
    maintenance = false,
  ): Promise<RepositoryContext> {
    const commonDir = registration.commonDir;
    // An eviction of this repository that has not finished releasing the lock
    // is this home's own writer, not another home's: wait for it. Two `flock`s
    // in one process are two open file descriptions and the second is refused,
    // so racing it would report our own teardown as ORK_REPO_OWNED_ELSEWHERE.
    const teardown = this.evicting.get(commonDir);
    if (teardown !== undefined) await teardown;
    const lock = acquireRepoLock(commonDir);
    // The fence, read **under the lock**: "all new homes must check it under
    // the repository lock before ordinary open, regardless of graph format"
    // (specification `01M21RJYQP`, decision 9). Under the lock and not before
    // it, because the writer that creates a fence holds this lock, and a check
    // that ran outside it could read the directory in the instant between the
    // conversion taking ownership and writing its fence.
    //
    // The lock is given back on the refusal: a fenced repository this home is
    // not converting is one this home owns nothing of.
    const fenced = this.fence(commonDir);
    if (fenced !== null && !(maintenance && fenced.owned === true)) {
      lock.release();
      throw new OrkError(fenced.message, fenced.code);
    }
    // The runner is built here, between the lock and the store, because it is
    // the lock's descriptor it hands down: every git child of this context
    // inherits *this* open file description, which is what keeps the
    // repository locked past the death of this process.
    const runner = supervisedRunner(this.supervision(), lock.fd);
    let context: RepositoryContext;
    try {
      context = await RepositoryContext.build({
        registration,
        incarnation,
        checkout,
        lock,
        runner,
        ...(init ? { init: true } : {}),
        onUnavailable: (dead, reason) => void this.invalidate(dead, reason),
        onPinned: (pinned) => this.cancelEviction(pinned.commonDir),
        onIdle: (idle) => this.scheduleEviction(idle),
      });
    } catch (err) {
      // Failed or uncertain acquisition never admits the context, and never
      // keeps the lock either.
      lock.release();
      throw err;
    }
    if (fenced !== null) {
      // Reached only through a maintenance open, and the state is what keeps
      // that door narrow: the repository is admitted to its own home's
      // migration operations and to nothing else, whatever its graph format
      // says.
      context.enterMaintenance();
    }
    this.contexts.set(commonDir, context);
    // Nothing pins a freshly built context until its caller does, so the
    // eviction clock starts here. A caller that pins it in the same turn — and
    // every one of them does — cancels this before it can fire.
    this.scheduleEviction(context);
    return context;
  }

  /**
   * Rebuild the context an evicted handle addresses, and repoint every handle
   * that was on it.
   *
   * The incarnation is re-checked against the one the handle was bound to, not
   * merely against local state: a repository that was replaced while its
   * context was evicted must invalidate the registration, exactly as it would
   * have under a live context, rather than being reopened as if nothing had
   * happened.
   */
  private reacquire(handle: Handle): Promise<RepositoryContext> {
    return this.onAcquisitionLane(handle.commonDir, async () => {
      const live = this.contexts.get(handle.commonDir);
      if (live !== undefined && !live.dead) {
        this.repoint(handle.commonDir, live);
        return live;
      }
      const now = fingerprintOf(handle.commonDir);
      if (now === null || !sameIncarnation(now, handle.incarnation)) {
        const reason =
          now === null
            ? 'the repository directory is gone'
            : 'a different directory is at that path now';
        await this.invalidateRegistration(handle.commonDir, handle.row.id, reason, null);
        throw new OrkError(
          `the repository registered at ${handle.commonDir} is unavailable: ${reason}. its ` +
            'handles are invalid and nothing transfers — open the repository again to register ' +
            'the directory that is there now, which is a new registration with its own state',
          ORK_REPO_UNAVAILABLE,
        );
      }
      const context = await this.build(handle.row, handle.incarnation, handle.checkout);
      this.repoint(handle.commonDir, context);
      return context;
    });
  }

  /** Point every live handle on this repository at the context that is now its. */
  private repoint(commonDir: string, context: RepositoryContext): void {
    for (const handle of this.handles.values()) {
      if (handle.commonDir !== commonDir || handle.unavailable !== null) continue;
      handle.context = context;
    }
  }

  /**
   * Pin a repository by **registration**, building its context if it is not
   * live, and answer with the release — or null where it cannot be made live.
   *
   * The one pin that belongs to nobody's session and nobody's handle. "An
   * active operation, graph/count subscription, **or verified live tether**
   * pins its context" (specification `01M21RJYQP`, decision 3), and a tether
   * is machine-local state that outlives every session on it: the CLI that
   * tethered exited its process seconds later, and the pin is what makes "an
   * ATC reconnect can load tethered repositories" mean anything — a settled
   * snapshot verifying a tether can bring up a repository nothing has opened
   * this daemon run.
   *
   * A registration whose directory is gone, was replaced, or is owned by
   * another home answers **null** rather than throwing. That is the identity
   * failure decision 8 turns into "unusable for follow": the caller keeps the
   * binding and stops presenting it as followable, and nothing here deletes a
   * row or invalidates a handle on the strength of a tether.
   *
   * Every check an ordinary acquisition owes is owed here too, and it is the
   * same `build`: the maintenance fence, the incarnation, the lock, the runner
   * and the store. A tether is not a way to open a repository less carefully.
   */
  async pinRegistration(registration: string): Promise<(() => void) | null> {
    const state = this.localState();
    if (state === null) return null;
    const row = await state
      .guard('reading a registration for a tether', (db) => registrationById(db, registration))
      .catch(() => null);
    if (row === null || row.availability !== AVAILABLE) return null;
    const record = toRegistration(row);
    // Synchronously, before any await: a live context is pinned the same way
    // an operation pins one, so a pin racing an eviction wins the same way.
    const live = this.contexts.get(record.commonDir);
    if (live !== undefined && !live.dead) return live.pin();
    try {
      return await this.onAcquisitionLane(record.commonDir, async () => {
        const already = this.contexts.get(record.commonDir);
        if (already !== undefined && !already.dead) return already.pin();
        const now = fingerprintOf(record.commonDir);
        if (now === null || !sameIncarnation(now, record.incarnation)) return null;
        const context = await this.build(record, record.incarnation, record.checkout);
        this.repoint(record.commonDir, context);
        return context.pin();
      });
    } catch {
      // Owned elsewhere, fenced, a store that will not load: a tether does not
      // get to report any of those, and it must not turn one into a refusal
      // some other caller sees. Unusable, and it will be tried again on the
      // next settled snapshot.
      return null;
    }
  }

  // ── pins and eviction ───────────────────────────────────────────────

  /**
   * The last pin on a repository ended: start its eviction clock.
   *
   * Thirty seconds, from the *last* pin rather than from the first, so a burst
   * of CLI commands against one repository keeps one warm store and a
   * repository nobody is using stops holding a lock another home may want.
   */
  private scheduleEviction(context: RepositoryContext): void {
    if (this.contexts.get(context.commonDir) !== context) return;
    if (context.pins > 0) return;
    this.cancelEviction(context.commonDir);
    this.evictions.set(
      context.commonDir,
      this.schedule(() => this.evict(context), this.evictionMs),
    );
  }

  private cancelEviction(commonDir: string): void {
    const cancel = this.evictions.get(commonDir);
    if (cancel === undefined) return;
    this.evictions.delete(commonDir);
    cancel();
  }

  /**
   * Evict a context: the store, its cache and its watcher go; everything that
   * says which repository this is stays.
   *
   * The decision is one synchronous turn — the pin count, the map entry, the
   * removal and the start of the teardown — which is what "a new pin cancels
   * eviction atomically" and "eviction never races an accepted operation"
   * require. A pin taken before this ran is visible in `pins` and stands the
   * eviction down; a pin taken after it finds the context gone from the map
   * and reacquires, waiting on the teardown recorded in `evicting`.
   *
   * `context.close()` is what releases ownership, and it does so only after
   * the watcher is torn down and every supervised Git child has settled — the
   * wait `01M21W84HX` put on the context for exactly this caller. The lock
   * file itself is never unlinked.
   */
  private evict(context: RepositoryContext): void {
    this.evictions.delete(context.commonDir);
    if (context.pins > 0) return;
    if (this.contexts.get(context.commonDir) !== context) return;
    this.contexts.delete(context.commonDir);
    const teardown = context.close().catch(() => {});
    this.evicting.set(context.commonDir, teardown);
    void teardown.then(() => {
      if (this.evicting.get(context.commonDir) === teardown) {
        this.evicting.delete(context.commonDir);
      }
    });
  }

  /** Wait for an eviction of this repository to finish releasing its lock. */
  async evicted(commonDir: string): Promise<void> {
    await this.evicting.get(commonDir);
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
    checkout: string,
    incarnation: RepoIncarnation,
  ): Promise<RepoOpenResult> {
    const handle: Handle = {
      id: secret(),
      session: session.id,
      epoch: this.epoch,
      registration: registration.id,
      commonDir: registration.commonDir,
      incarnation,
      checkout,
      row: registration,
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
      info: context.info,
      availability: registration.availability,
      state: context.state,
      reason: context.failureReason,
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
    await this.invalidateRegistration(
      context.commonDir,
      context.registration.id,
      reason,
      context,
    );
  }

  /**
   * The same, addressed by repository rather than by context — because a
   * repository whose context was evicted can still be found replaced, and
   * there is no context to have discovered it.
   */
  private async invalidateRegistration(
    commonDir: string,
    registration: string,
    reason: string,
    context: RepositoryContext | null,
  ): Promise<void> {
    const live = context ?? this.contexts.get(commonDir) ?? null;
    if (live !== null && this.contexts.get(commonDir) === live) {
      this.contexts.delete(commonDir);
    }
    this.cancelEviction(commonDir);
    for (const handle of this.handles.values()) {
      if (handle.commonDir !== commonDir) continue;
      handle.context = null;
      // Kept, not dropped: the session that holds it is owed the reason, and
      // it goes away with the session like any other handle.
      handle.unavailable = reason;
    }
    // Subscriptions on that repository are told, and dropped: a subscriber
    // that heard nothing would sit waiting for events from a registration
    // whose handles are already invalid.
    for (const stream of [...this.streams]) {
      if (!stream.live) continue;
      for (const subscription of [...stream.subscriptions]) {
        if (subscription.context.commonDir !== commonDir) continue;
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
        .guard('marking a registration unavailable', (db) => markUnavailable(db, registration))
        .catch(() => {
          /* local state may itself be the failure; the in-memory invalidation still stands */
        });
    }
    if (live !== null) await live.close().catch(() => {});
  }


  /**
   * The live context of one **repository**, by its common directory, or null.
   *
   * A look, like `contextOf` above: nothing built, nothing locked, nothing
   * pinned. The repository-scoped maintenance uses it to find the context it
   * has already been handed a pin on.
   */
  contextAt(commonDir: string): RepositoryContext | null {
    const context = this.contexts.get(commonDir);
    return context === undefined || context.dead ? null : context;
  }

  /**
   * Take a context out of service and close it, whatever is pinning it.
   *
   * The one caller is a finished conversion (`01M21W89QQ`). Eviction refuses
   * while a pin is held, and rightly — a pin means an operation is running —
   * but the operation running here is the conversion itself, and what it has
   * just changed is the *format of the data underneath its own store*. That
   * store is now stale by construction: it was opened as format 2 and the
   * branch is format 3.
   *
   * So the context is retired rather than reloaded. Handles survive, as they
   * do across an ordinary eviction, and the next operation through one of them
   * reacquires the repository — fence, incarnation, lock, classification, the
   * whole of `build` — and finds a format-3 store this time.
   */
  async retire(context: RepositoryContext): Promise<void> {
    const commonDir = context.commonDir;
    if (this.contexts.get(commonDir) === context) this.contexts.delete(commonDir);
    this.cancelEviction(commonDir);
    // Handles are left pointing at the context that is about to be dead, which
    // is exactly what an ordinary eviction leaves behind: `acquireHandle` sees
    // a dead context and reacquires. Nulling them would look like invalidation
    // to `requireHandleRecord`, and invalidation is a different fact with a
    // different remedy — a registration that is gone, not a store that was put
    // down on purpose.
    const teardown = context.close().catch(() => {});
    this.evicting.set(commonDir, teardown);
    void teardown.then(() => {
      if (this.evicting.get(commonDir) === teardown) this.evicting.delete(commonDir);
    });
    await teardown;
  }

  /** Every open context — what a drain sums its pending commits across. */
  get contextsOpen(): RepositoryContext[] {
    return [...this.contexts.values()];
  }

  /**
   * The live context of one **registration**, or null.
   *
   * A *look*, never an acquisition: nothing is built, nothing is locked and
   * nothing is pinned. It is for the callers that would like to name a node
   * the way a human reads it and can do without — a tether refusal's message,
   * and no more than that.
   */
  contextOf(registration: string): RepositoryContext | null {
    for (const context of this.contexts.values()) {
      if (context.registration.id === registration && !context.dead) return context;
    }
    return null;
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
    for (const commonDir of [...this.evictions.keys()]) this.cancelEviction(commonDir);
    // An eviction already tearing down owns its own context; wait for it here
    // so the drain does not finish while a lock is still being released.
    const teardowns = [...this.evicting.values()];
    const contexts = [...this.contexts.values()];
    this.contexts.clear();
    this.handles.clear();
    for (const stream of [...this.streams]) stream.dropped();
    this.streams.length = 0;
    this.sessions.clear();
    for (const context of contexts) await context.close().catch(() => {});
    for (const teardown of teardowns) await teardown.catch(() => {});
    if (this.homeRunner !== null) {
      this.homeRunner.closeAdmission();
      await this.homeRunner.settle();
    }
  }
}

export type { Session };
