import chokidar, { type FSWatcher } from 'chokidar';
import { join } from 'node:path';
import {
  DirectClient,
  ORK_REPO_FAILED,
  ORK_REPO_UNAVAILABLE,
  ORK_SERVICE_MAINTENANCE,
  OrkError,
  OrkStore,
  migrateRequiredError,
  type FormatVerdict,
  type GraphSnapshot,
  type OrkInfo,
  type RepoIncarnation,
  type RepoRegistration,
  type RepoState,
} from '@ork/core';
import {
  closeDirectory,
  fingerprintOf,
  openDirectory,
  sameIncarnation,
} from './identity.js';
import type { RepoLock } from './lock.js';
import type { SupervisedRunner } from './runner.js';

/**
 * The store-answered operations a migrate-required repository still serves.
 *
 * One of them, and it is `info`: "open returns a handle usable only for info,
 * migration status, and migration start" (specification `01M21RJYQP`, decision
 * 2). The other two are daemon operations — no store answers them — so they
 * never reach a context's `run` at all, which is why this set has one member
 * and not three.
 */
export const MIGRATE_REQUIRED_OPS: ReadonlySet<string> = new Set(['info']);

/**
 * One repository, as the daemon holds it: "a repository context owns one
 * OrkStore, its write queue, graph cache, watcher, and graph event sequence"
 * (specification `01M21RJYQP`, decision 1).
 *
 * Two things beyond that inventory make it the unit of *safety* rather than
 * merely of bookkeeping:
 *
 * - **The repository lock, held on a retained descriptor for the life of the
 *   context.** It is taken before the store opens and released only when the
 *   context closes, so no second Ork home can be a writer of this graph while
 *   this one is.
 * - **The supervised runner, which is what extends that lifetime past this
 *   process.** Every Git child this context's store produces runs under the
 *   native host with the home and repository lock descriptors inherited
 *   (`runner.ts`), so a child still writing when the daemon is SIGKILLed keeps
 *   both locks held until it exits. `close()` therefore waits for every one of
 *   them before the lock is released — which is the same wait eviction owes
 *   ("eviction releases repository ownership only after watcher teardown and
 *   completion of every supervised child"), and is why eviction (`01M21W83YT`)
 *   calls this method rather than growing one of its own.
 * - **Fingerprint validation before every operation.** "Every acquisition and
 *   queued operation validates the fingerprint ... under repository ownership
 *   before touching the store." A directory that has been replaced or removed
 *   under a running daemon marks the registration unavailable, invalidates its
 *   handles and refuses — it never quietly redirects to whatever is at the
 *   path now.
 *
 * - **Its own operation lane.** Writes, mutation-time validation, watcher
 *   refreshes and subscription snapshot boundaries serialize on it, and slow
 *   Git is awaited inside it — never while holding the registry or a
 *   local-state transaction. One repository's stalled `git` therefore delays
 *   that repository and nothing else. Reads do not join the lane: they serve
 *   the last completed graph and advertise the sequence it was completed at
 *   (specification `01M21RJYQP`, decision 3).
 * - **Pins, and the eviction they hold off.** An active operation or a
 *   subscription pins the context; a handle alone does not. The count lives
 *   here because the pin has to be taken and dropped where the work is, and
 *   the *scheduling* lives in the registry, which owns the clock and the map.
 * - **A `failed` state that is not sticky.** A store reload that throws, or a
 *   mutation that leaves the graph unloadable, moves the repository to
 *   `failed`: handles stay valid, ordinary operations answer
 *   `ORK_REPO_FAILED` with the recorded reason, subscribers are told, and the
 *   next watcher event or explicit Open retries the load.
 */

/**
 * A subscriber on this repository: every change, in sequence, with the
 * snapshot it produced.
 *
 * The snapshot is shared between subscribers rather than taken per listener —
 * it is the same graph, read once inside the lane — and it is never mutated
 * on the way out.
 */
export interface RepoSubscriber {
  /** One graph change: the sequence it was given, and the graph it produced. */
  event(sequence: number, snapshot: GraphSnapshot): void;
  /**
   * This repository moved between `ready` and `failed`.
   *
   * It carries the sequence rather than advancing it, because no node changed:
   * a state change is a fact about whether the graph can be served at all, and
   * a subscriber that counted it as a graph event would see a gap the next
   * time a real one arrived.
   */
  state(state: RepoState, reason: string | null, sequence: number): void;
}

/**
 * How long a burst of changes coalesces before the event goes out.
 *
 * The same 120ms the daemon's broadcast has always used: a commit is several
 * file writes and a git call, and one event per change would be several events
 * per commit.
 */
export const EVENT_DEBOUNCE_MS = 120;
export class RepositoryContext {
  private watcher: FSWatcher | null = null;
  /** Null once the context is closed or its registration went unavailable. */
  private dirFd: number | null;
  private invalidated = false;
  /**
   * This repository's graph event sequence: strictly increasing, one per
   * delivered change, and shared by every subscription on this repository.
   *
   * It starts at zero and belongs to the context, so it dies with the context
   * — there is no durable replay and nothing resumes from a number a previous
   * daemon run issued (specification `01M21RJYQP`, decision 4).
   */
  private seq = 0;
  private subscribers = new Set<RepoSubscriber>();
  /**
   * The repository lane: writes, mutation-time validation, watcher refreshes
   * and subscription snapshot boundaries serialize here, one repository at a
   * time.
   *
   * It is per context and nothing else joins it, which is the whole of
   * "independent repository lanes": a `git` that blocks for ten minutes blocks
   * this promise chain and no other, holds no entry in the registry's maps,
   * and holds no local-state connection — the driver's mutex is taken and
   * given back inside a transaction that touches memory, never across a child
   * process.
   *
   * Reads deliberately do not join it. "Read snapshots may use the last
   * completed graph while a write is running and must advertise their
   * sequence": a read runs immediately against the cached graph and answers
   * with `sequence`, so a slow write never turns every reader of that
   * repository into a queue behind it.
   */
  private lane: Promise<unknown> = Promise.resolve();
  private changeTimer: NodeJS.Timeout | null = null;
  /** `ready`, or `failed` with the reason the load gave. */
  private repoState: RepoState = 'ready';
  private failure: string | null = null;
  /**
   * How many pins are on this context right now.
   *
   * "An active operation, graph/count subscription, or verified live tether
   * pins its context. A handle alone does not." Verified tethers are
   * `01M21W8639`'s, so today it is operations and subscriptions.
   */
  private pinCount = 0;
  /** Closed — by eviction or by a drain — as opposed to invalidated. */
  private shutdown = false;

  private constructor(
    readonly registration: RepoRegistration,
    readonly incarnation: RepoIncarnation,
    readonly store: OrkStore,
    readonly client: DirectClient,
    readonly lock: RepoLock,
    /** Every Git child this context has started; `close()` waits on it. */
    readonly runner: SupervisedRunner,
    dirFd: number,
    /** Called once, when validation finds this registration is no longer there. */
    private readonly onUnavailable: (context: RepositoryContext, reason: string) => void,
    /** The pin count went from zero to one: whatever was about to evict must not. */
    private readonly onPinned: (context: RepositoryContext) => void,
    /** The pin count reached zero: the eviction clock starts. */
    private readonly onIdle: (context: RepositoryContext) => void,
  ) {
    this.dirFd = dirFd;
  }

  /**
   * Build a context on a repository whose lock is already held.
   *
   * The lock comes in rather than being taken here because acquisition is the
   * step that may legitimately refuse (`ORK_REPO_OWNED_ELSEWHERE`), and a
   * constructor that both refuses and half-builds is a constructor whose
   * failures leak descriptors. By the time this runs, ownership is settled.
   */
  static async build(input: {
    registration: RepoRegistration;
    incarnation: RepoIncarnation;
    checkout: string;
    lock: RepoLock;
    /**
     * The runner this context's Git children go through. Built by the caller
     * because it is bound to *this* repository's lock descriptor, and the
     * caller is what has both the lock and the daemon's supervision.
     */
    runner: SupervisedRunner;
    init?: boolean;
    onUnavailable: (context: RepositoryContext, reason: string) => void;
    /**
     * The pin transitions, for whoever schedules eviction. Optional so a test
     * — or a caller that never evicts — can build a context without one.
     */
    onPinned?: (context: RepositoryContext) => void;
    onIdle?: (context: RepositoryContext) => void;
  }): Promise<RepositoryContext> {
    // The descriptor on the validated directory, opened before the store so
    // that everything the store then does happens under it.
    const dirFd = openDirectory(input.registration.commonDir);
    let store: OrkStore;
    let verdict: FormatVerdict = 'current';
    try {
      // The store is built *with* the runner, so there is no window in which
      // this context has a store whose git children run unfenced — including
      // the ones `OrkStore.open` itself makes, which are the first writes a
      // fresh worktree ever sees.
      const opts = { spawnGit: input.runner.spawn };
      if (input.init) {
        // A fresh init writes this build's format, which is 3: "normal new
        // stores accept only format 3 and fresh init creates it through the
        // daemon" (specification `01M21RJYQP`, decision 9). There is nothing
        // to classify — the store was just written by this build.
        store = await OrkStore.init(input.checkout, opts);
      } else {
        // Not `OrkStore.open`: the service needs the difference between "this
        // build cannot read that" and "that has not been converted yet", and
        // the library gate collapses both into one refusal. A newer format
        // still throws from in here, which is right — there is no state for
        // it and no handle worth issuing.
        const classified = await OrkStore.openClassified(input.checkout, opts);
        store = classified.store;
        verdict = classified.verdict;
      }
    } catch (err) {
      input.runner.closeAdmission();
      await input.runner.settle();
      closeDirectory(dirFd);
      throw err;
    }
    const context = new RepositoryContext(
      input.registration,
      input.incarnation,
      store,
      new DirectClient(store),
      input.lock,
      input.runner,
      dirFd,
      input.onUnavailable,
      input.onPinned ?? (() => {}),
      input.onIdle ?? (() => {}),
    );
    if (verdict === 'migrate-required') {
      // Decision 2's table: "graph format below 3 → migrate-required: open
      // returns a handle usable only for info, migration status, and migration
      // start; ordinary operations are rejected". So the context exists, and
      // it exists refusing.
      //
      // No watcher. A watcher's whole job is to reload the graph a subscriber
      // is looking at, and nothing may look at this one; the conversion that
      // ends this state tears the context down when it publishes, and the
      // repository is classified again on the way back in.
      context.enterMigrateRequired();
      return context;
    }
    context.watch();
    return context;
  }

  /**
   * Enter `migrate-required`, which is where a below-format-3 repository
   * opens and stays until it is converted.
   *
   * Separate from `markFailed`/`markReady` because it is not a failure and it
   * is not sticky in the same way: `failed` is left by a successful reload,
   * and this is left only by a conversion, through a rebuild of the context.
   */
  /**
   * Close this one repository's admission for maintenance, and answer with the
   * restore.
   *
   * "The existing service owner runs maintenance inside itself, closes
   * admission for only the target batch, drains that batch, and acquires its
   * repository locks ... The service keeps unrelated ready repositories
   * available" (decision 9). This is the "closes admission for only the
   * target" half, and its being a method on *one context* is the "only the
   * target" half: nothing global is touched and no other repository can
   * observe it.
   *
   * The restore is for the failure path. A conversion that stops for explicit
   * recovery leaves the fence in place — the repository stays shut whatever
   * this says — but one that refuses before it has fenced anything must not
   * leave a repository closed with nothing to reopen it.
   */
  enterMaintenance(): () => void {
    const previous = this.repoState;
    const failure = this.failure;
    this.repoState = 'maintenance';
    this.failure = null;
    this.announce();
    let restored = false;
    return () => {
      if (restored || this.repoState !== 'maintenance') return;
      restored = true;
      this.repoState = previous;
      this.failure = failure;
      this.announce();
    };
  }

  /**
   * Wait for this repository to be quiet: its lane empty and its write queue
   * drained.
   *
   * The "drains that batch" half. It is a wait and not a cancellation —
   * "client disconnection never cancels accepted work", and neither does a
   * conversion: work this service already accepted finishes first.
   */
  async drain(): Promise<void> {
    await this.settle();
    while (this.pendingWrites > 0) {
      await new Promise((done) => setTimeout(done, 10));
      await this.settle();
    }
  }

  /**
   * Put this context in the state its branch's current stamp calls for.
   *
   * Every explicit Open re-reads the stamp, because "the stamp can be raised
   * under a live context by a pull or another machine's migration" — and the
   * cutover adds the case that makes this load-bearing rather than tidy: a
   * live context that was `ready` on a branch somebody has since rolled back,
   * or converted outside this service, must not go on answering ordinary
   * operations from a store this build no longer claims to understand.
   *
   * `maintenance` is left alone: a conversion running inside this service owns
   * the state while it runs, and an Open arriving mid-conversion must not lift
   * the admission it closed.
   */
  reclassify(verdict: FormatVerdict): void {
    if (this.repoState === 'maintenance') return;
    if (verdict === 'migrate-required') {
      if (this.repoState !== 'migrate-required') this.enterMigrateRequired();
      return;
    }
    // Leaving `migrate-required` is this method's own transition and not
    // `markReady`'s, because the two answer different questions. A stamp that
    // is current again is what lifts this state; a graph that loaded is not,
    // and `markReady` guards against exactly that below.
    if (this.repoState === 'migrate-required') {
      this.repoState = 'ready';
      this.failure = null;
      this.announce();
    }
  }

  private enterMigrateRequired(): void {
    this.repoState = 'migrate-required';
    this.failure = null;
    this.announce();
  }

  /**
   * What this repository is, synchronously: the four facts `hello` and every
   * subscription snapshot carry. They are fields of the store, read under the
   * lane like everything else, so a snapshot frame can be composed inside the
   * boundary that captured it rather than awaiting a second answer outside it.
   */
  get info(): OrkInfo {
    return {
      repoRoot: this.store.repoRoot,
      dataDir: this.store.dataDir,
      branch: this.store.branch,
      config: this.store.config,
    };
  }

  /** Where this repository's event sequence has reached. */
  get sequence(): number {
    return this.seq;
  }

  /** How many subscriptions are being delivered to right now. */
  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** How many pins are holding this context open. */
  get pins(): number {
    return this.pinCount;
  }

  /**
   * Pin this context, and answer with the release.
   *
   * Synchronous, deliberately and load-bearing: "a new pin cancels eviction
   * atomically; eviction never races an accepted operation". Both the pin and
   * the eviction decision happen in one synchronous turn of the loop, so there
   * is no instant at which a pin is half-taken — either it was taken before
   * the eviction ran, and the eviction sees it and stands down, or it was
   * taken after, and the caller finds the context already gone from the
   * registry and reacquires.
   *
   * The release is idempotent: a `finally` that runs twice must not free a pin
   * somebody else took.
   */
  pin(): () => void {
    this.pinCount += 1;
    if (this.pinCount === 1) this.onPinned(this);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pinCount -= 1;
      if (this.pinCount === 0) this.onIdle(this);
    };
  }

  /** `ready`, or `failed` — decision 2's two states for a live context. */
  get state(): RepoState {
    return this.repoState;
  }

  /** Why it is failed, as the load reported it, or null while it is ready. */
  get failureReason(): string | null {
    return this.failure;
  }

  /** Run one thing on the repository lane, after everything already queued. */
  private onLane<T>(run: () => Promise<T>): Promise<T> {
    const next = this.lane.then(run, run);
    this.lane = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Register a subscription and capture its snapshot in one lane boundary.
   *
   * `emit` runs inside the boundary, with the snapshot and the sequence it was
   * taken at, and it is what puts the first frame on the wire: sending from
   * inside the lane is what makes "followed by events there" true of the
   * *transport* and not only of the bookkeeping. An event that is scheduled
   * while this is running is queued behind it and therefore delivered after
   * the snapshot frame, with a strictly greater sequence.
   */
  async subscribe(
    subscriber: RepoSubscriber,
    emit: (snapshot: GraphSnapshot, sequence: number) => void,
  ): Promise<void> {
    await this.onLane(async () => {
      this.validate();
      // No op name: a subscription *is* an ordinary operation, and a
      // migrate-required repository has no graph to snapshot.
      this.requireServable();
      const snapshot = await this.client.snapshot();
      this.subscribers.add(subscriber);
      emit(snapshot, this.seq);
    });
  }

  /** Stop delivering to a subscriber. Idempotent, and never fails. */
  unsubscribe(subscriber: RepoSubscriber): void {
    this.subscribers.delete(subscriber);
  }

  /**
   * Something changed this repository's graph: a mutation this daemon made, or
   * a `git` it did not.
   *
   * Coalesced, and always taken on the lane — the cache is dropped, the
   * sequence advances once, and one snapshot is read for every subscriber. A
   * repository nobody is subscribed to still drops its cache, because the next
   * reader must not be answered from a graph older than the checkout.
   */
  markChanged(): void {
    if (this.changeTimer !== null) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      void this.onLane(() => this.emitChange());
    }, EVENT_DEBOUNCE_MS);
    this.changeTimer.unref?.();
  }

  /**
   * One change, delivered: drop the cache, advance the sequence once, read one
   * snapshot, hand it to every subscriber. Only ever called on the lane.
   */
  private async emitChange(): Promise<void> {
    if (this.invalidated || this.shutdown) return;
    // The watcher event is also the retry: a repository that went `failed`
    // because its graph would not load comes back the moment a change makes it
    // load again, and one whose graph has just been broken goes `failed` here
    // rather than at the next reader (specification `01M21RJYQP`, decision 2's
    // repository-state table).
    if (!(await this.reloadGraph())) return;
    if (this.subscribers.size === 0) return;
    this.seq += 1;
    const sequence = this.seq;
    const snapshot = await this.client.snapshot();
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber.event(sequence, snapshot);
      } catch {
        /* one subscriber's socket dying is not the others' problem */
      }
    }
  }

  /**
   * Drop the cache and read the graph again. Answers whether it loaded.
   *
   * This is the one place a repository enters and leaves `failed`, so that
   * both directions have exactly one definition: the load threw, or it did
   * not. Only ever called on the lane.
   */
  private async reloadGraph(): Promise<boolean> {
    try {
      await this.store.invalidate();
      await this.store.load(true);
    } catch (err) {
      this.markFailed((err as Error).message);
      return false;
    }
    this.markReady();
    return true;
  }

  /**
   * Reload from outside the lane — what an explicit Open runs.
   *
   * "The next acquisition, watcher event, or explicit Open retries the load."
   * It answers rather than throws, because an Open of a repository whose graph
   * will not load must still hand back a handle: handles stay valid in
   * `failed`, and a client with no handle could not ask for the retry.
   */
  async reload(): Promise<boolean> {
    return this.onLane(() => this.reloadGraph());
  }

  /** Enter `failed`, once, and tell every subscriber. */
  private markFailed(reason: string): void {
    if (this.repoState === 'failed' && this.failure === reason) return;
    this.repoState = 'failed';
    this.failure = reason;
    this.announce();
  }

  /**
   * Leave `failed` — `failed` is not sticky across a successful reload.
   *
   * And **only** `failed`. A reload says the graph parsed; it says nothing
   * about the format stamp and nothing about admission. A format-2 branch
   * loads perfectly well and is still one this build declines to serve, and a
   * repository whose admission a conversion closed is still closed — so a
   * watcher event arriving after a commit must not be the thing that hands
   * either of them back to ordinary work.
   *
   * This was a real race and not a hypothetical one: the taxonomy conversion's
   * own commit fires the watcher, and the debounced reload landed *after* the
   * Open that had just classified the branch as `migrate-required`, leaving a
   * format-2 repository answering `ls`. It reproduced about one run in six.
   */
  private markReady(): void {
    if (this.repoState === 'migrate-required' || this.repoState === 'maintenance') return;
    if (this.repoState === 'ready') return;
    this.repoState = 'ready';
    this.failure = null;
    this.announce();
  }

  private announce(): void {
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber.state(this.repoState, this.failure, this.seq);
      } catch {
        /* as with events: one dead socket is not the others' problem */
      }
    }
  }

  /**
   * Refuse an ordinary operation this repository is in no state to answer.
   *
   * Two refusals, and the op name is what separates them from the three
   * operations that are *not* ordinary. A migrate-required repository answers
   * `info` — a client has to be able to ask what it is holding — and answers
   * the migration operations, which do not come through here at all because no
   * store answers them.
   */
  private requireServable(op?: string): void {
    if (this.repoState === 'maintenance') {
      throw new OrkError(
        `this repository is being converted by this ork service right now and admits no ordinary ` +
          'work until that finishes. every other repository this service holds is unaffected; ' +
          'this one answers again when the conversion publishes and its fence comes off',
        ORK_SERVICE_MAINTENANCE,
      );
    }
    if (this.repoState === 'migrate-required') {
      if (op !== undefined && MIGRATE_REQUIRED_OPS.has(op)) return;
      throw migrateRequiredError(this.store.stamp, this.commonDir);
    }
    if (this.repoState !== 'failed') return;
    throw new OrkError(
      `the graph at ${this.commonDir} could not be loaded: ${this.failure ?? 'unknown reason'}. ` +
        'the registration and its handles are still valid and nothing has to be reopened — fix ' +
        'the repository and the next change, or an explicit repo.open, retries the load',
      ORK_REPO_FAILED,
    );
  }

  /**
   * Deliver whatever is pending now, and wait for the lane to be quiet.
   *
   * The declared seam for the debounce: a test that has just committed asks
   * for the event rather than sleeping past 120ms and hoping.
   */
  async settle(): Promise<void> {
    if (this.changeTimer !== null) {
      clearTimeout(this.changeTimer);
      this.changeTimer = null;
      void this.onLane(() => this.emitChange());
    }
    await this.onLane(async () => undefined);
  }

  /** The repository this context is: its canonical common directory. */
  get commonDir(): string {
    return this.registration.commonDir;
  }

  /** Unusable: invalidated, evicted, or closed by a drain. */
  get dead(): boolean {
    return this.invalidated || this.shutdown;
  }

  /**
   * Closed — evicted, or taken down by a drain — as opposed to invalidated.
   *
   * The two are not the same fact and must not answer the same way. An
   * *invalidated* registration is gone: its handles are invalid and reaching
   * what is at that path now takes an explicit Open. An *evicted* context is
   * merely not in memory: the registration, its rows, the lock file and every
   * handle's binding to it survive, and the next operation through one of
   * those handles reacquires the repository and rebuilds the context.
   */
  get closed(): boolean {
    return this.shutdown;
  }

  /** Invalidated: the directory it was registered at is gone or replaced. */
  get unavailable(): boolean {
    return this.invalidated;
  }

  /** Commits this context still owes — what a drain waits on, per repository. */
  get pendingWrites(): number {
    return this.store.pendingWrites;
  }

  /** Supervised Git children of this repository that have not exited yet. */
  get liveGitChildren(): number {
    return this.runner.live;
  }

  /**
   * Validate the incarnation, then run.
   *
   * Every acquisition and every queued operation comes through here, which is
   * what makes the rule "before touching the store" literal rather than
   * aspirational. The check is a `stat` of the common directory compared with
   * the fingerprint the registration was made at: a missing directory and a
   * different one are the same outcome with the same code, because from the
   * daemon's side they are the same fact — the repository that was registered
   * is not there.
   */
  async run<T>(what: () => Promise<T>, write = false, op?: string): Promise<T> {
    this.validate();
    this.requireServable(op);
    // A read is answered from the last completed graph, immediately, and its
    // caller is told the sequence that graph was completed at. It does not
    // join the lane: a repository in the middle of a ten-minute sync still
    // answers `ork ls` (specification `01M21RJYQP`, decision 3).
    if (!write) return what();
    return this.onLane(async () => {
      // Mutation-time validation, on the lane and immediately before the
      // write: the fingerprint checked at admission may be minutes old if this
      // write queued behind a slow one.
      this.validate();
      this.requireServable(op);
      try {
        return await what();
      } catch (err) {
        // "A Git operation that leaves the graph unloadable" moves the
        // repository to `failed`. We cannot tell one of those from an ordinary
        // refusal by its message, so we ask the graph instead: read it again,
        // and let the answer decide the state. The caller still receives the
        // error it actually provoked — the state change is a separate fact,
        // and the subscribers were told it.
        await this.reloadGraph();
        throw err;
      }
    });
  }

  /**
   * The fingerprint check on its own. Throws `ORK_REPO_UNAVAILABLE`, and on
   * the way out marks the registration unavailable and invalidates its
   * handles — once, however many operations discover it at the same moment.
   */
  validate(): void {
    if (this.invalidated) {
      throw new OrkError(this.unavailableMessage('this registration is no longer available'), ORK_REPO_UNAVAILABLE);
    }
    const now = fingerprintOf(this.commonDir);
    if (now === null) {
      this.fail('the repository directory is gone');
      return;
    }
    if (!sameIncarnation(now, this.incarnation)) {
      this.fail('a different directory is at that path now');
      return;
    }
  }

  private fail(reason: string): never {
    this.invalidated = true;
    this.onUnavailable(this, reason);
    throw new OrkError(this.unavailableMessage(reason), ORK_REPO_UNAVAILABLE);
  }

  private unavailableMessage(reason: string): string {
    return (
      `the repository registered at ${this.commonDir} is unavailable: ${reason}. its handles are ` +
      'invalid and nothing transfers — open the repository again to register the directory that ' +
      'is there now, which is a new registration with its own state'
    );
  }

  /**
   * The watcher: it invalidates the store's cached graph when something
   * changes the data worktree under us.
   *
   * It is also the retry: the reload it schedules is what moves a repository
   * out of `failed` when whatever broke the graph is fixed, and into `failed`
   * when a `git` this daemon did not make breaks it.
   */
  private watch(): void {
    const gitLink = join(this.store.dataDir, '.git');
    this.watcher = chokidar.watch(this.store.dataDir, {
      ignored: (path: string) => path === gitLink || path.startsWith(gitLink + '/'),
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 30 },
    });
    const onChange = () => {
      // Watcher events trigger the same validation (decision 3). A repository
      // whose directory went away while we were watching it is discovered
      // here rather than at the next request.
      const now = fingerprintOf(this.commonDir);
      if (now === null || !sameIncarnation(now, this.incarnation)) {
        if (!this.invalidated) {
          this.invalidated = true;
          this.onUnavailable(this, 'the watcher saw the repository directory change identity');
        }
        return;
      }
      // A change the daemon did not make is still a change its subscribers
      // are owed, in the same sequence as the ones it did make.
      this.markChanged();
    };
    this.watcher.on('add', onChange);
    this.watcher.on('change', onChange);
    this.watcher.on('unlink', onChange);
  }

  /**
   * Close the context: stop watching, finish the queue, wait for every
   * supervised Git child, then release the lock.
   *
   * The order is the specification's, and the third step is this ticket's:
   * "Eviction releases repository ownership only after watcher teardown and
   * completion of every supervised child; it leaves the stable lock file in
   * place." The file stays; the descriptor goes — and it goes *last*, because
   * releasing it while a `git commit` this context started is still writing
   * would admit a second writer to a repository that has one.
   *
   * There is no deadline in the wait, deliberately. A Git child that is taking
   * a long time is a Git child that is doing work, and the answer to a slow
   * writer is to wait for it: "an unresolved surviving writer means
   * unavailable or starting, never a timeout-based takeover". Meanwhile the
   * lock stays held by the child's own inherited descriptor whatever happens
   * to this process, so even a kill here cannot turn the wait into a takeover.
   *
   * Eviction (`01M21W83YT`) calls exactly this, which is why the wait lives
   * here rather than in the caller.
   */
  async close(): Promise<void> {
    // `shutdown`, not `invalidated`: an evicted context must not make its
    // registration look gone. Set synchronously, in the same turn the caller
    // decided to evict, so nothing can pin a context that is closing.
    this.shutdown = true;
    if (this.changeTimer !== null) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    this.subscribers.clear();
    await this.watcher?.close().catch(() => {});
    this.watcher = null;
    // No further git children. The ones already started are not disturbed.
    this.runner.closeAdmission();
    await this.store.idle().catch(() => {});
    // Everything the store's queue owed has been awaited; this waits for any
    // child started outside it, and for the ones the queue's last operation is
    // still inside.
    await this.runner.settle();
    if (this.dirFd !== null) {
      closeDirectory(this.dirFd);
      this.dirFd = null;
    }
    this.lock.release();
  }
}
