import chokidar, { type FSWatcher } from 'chokidar';
import { join } from 'node:path';
import {
  DirectClient,
  ORK_REPO_UNAVAILABLE,
  OrkError,
  OrkStore,
  type GraphSnapshot,
  type OrkInfo,
  type RepoIncarnation,
  type RepoRegistration,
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
 * Pins and eviction are `01M21W83YT`. What is here is the store, the queue the
 * store already owns, the cache the watcher invalidates, the lock, and the
 * graph event sequence its subscribers are delivered in order of.
 */

/**
 * A subscriber on this repository: every change, in sequence, with the
 * snapshot it produced.
 *
 * The snapshot is shared between subscribers rather than taken per listener —
 * it is the same graph, read once inside the lane — and it is never mutated
 * on the way out.
 */
export type RepoSubscriber = (sequence: number, snapshot: GraphSnapshot) => void;

/**
 * How long a burst of changes coalesces before the event goes out.
 *
 * The same 120ms the per-repository daemon's broadcast has always used: a
 * commit is several file writes and a git call, and one event per change
 * would be several events per commit.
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
   * The repository lane, as far as this ticket needs one: the boundary that
   * subscription snapshots and event emissions serialize on, so a subscribe
   * racing a commit sees either the changed snapshot or the event after it and
   * never neither. Independent lanes for *every* operation are `01M21W83YT`'s.
   */
  private lane: Promise<unknown> = Promise.resolve();
  private changeTimer: NodeJS.Timeout | null = null;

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
  }): Promise<RepositoryContext> {
    // The descriptor on the validated directory, opened before the store so
    // that everything the store then does happens under it.
    const dirFd = openDirectory(input.registration.commonDir);
    let store: OrkStore;
    try {
      // The store is built *with* the runner, so there is no window in which
      // this context has a store whose git children run unfenced — including
      // the ones `OrkStore.open` itself makes, which are the first writes a
      // fresh worktree ever sees.
      const opts = { spawnGit: input.runner.spawn };
      store = input.init
        ? await OrkStore.init(input.checkout, opts)
        : await OrkStore.open(input.checkout, opts);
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
    );
    context.watch();
    return context;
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
    if (this.invalidated) return;
    await this.store.invalidate().catch(() => {});
    if (this.subscribers.size === 0) return;
    this.seq += 1;
    const sequence = this.seq;
    const snapshot = await this.client.snapshot();
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber(sequence, snapshot);
      } catch {
        /* one subscriber's socket dying is not the others' problem */
      }
    }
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

  /** Has this context been invalidated (unavailable, or closed)? */
  get dead(): boolean {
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
  async run<T>(what: () => Promise<T>): Promise<T> {
    this.validate();
    return what();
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
   * It does not broadcast. Repository-qualified subscriptions and the graph
   * event sequence are `01M21W837V`; until they land, a handle-addressed
   * context has no subscribers to tell, and pushing its snapshot onto every
   * socket the daemon has would be sending one repository's graph to clients
   * of another.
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
    this.invalidated = true;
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
