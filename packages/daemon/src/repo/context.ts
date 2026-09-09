import chokidar, { type FSWatcher } from 'chokidar';
import { join } from 'node:path';
import {
  DirectClient,
  ORK_REPO_UNAVAILABLE,
  OrkError,
  OrkStore,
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
 * - **Fingerprint validation before every operation.** "Every acquisition and
 *   queued operation validates the fingerprint ... under repository ownership
 *   before touching the store." A directory that has been replaced or removed
 *   under a running daemon marks the registration unavailable, invalidates its
 *   handles and refuses — it never quietly redirects to whatever is at the
 *   path now.
 *
 * Pins, lanes and eviction are `01M21W83YT`; subscriptions and the graph event
 * sequence are `01M21W837V`. What is here is the store, the queue the store
 * already owns, the cache the watcher invalidates, and the lock.
 */
export class RepositoryContext {
  private watcher: FSWatcher | null = null;
  /** Null once the context is closed or its registration went unavailable. */
  private dirFd: number | null;
  private invalidated = false;

  private constructor(
    readonly registration: RepoRegistration,
    readonly incarnation: RepoIncarnation,
    readonly store: OrkStore,
    readonly client: DirectClient,
    readonly lock: RepoLock,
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
    init?: boolean;
    onUnavailable: (context: RepositoryContext, reason: string) => void;
  }): Promise<RepositoryContext> {
    // The descriptor on the validated directory, opened before the store so
    // that everything the store then does happens under it.
    const dirFd = openDirectory(input.registration.commonDir);
    let store: OrkStore;
    try {
      store = input.init
        ? await OrkStore.init(input.checkout)
        : await OrkStore.open(input.checkout);
    } catch (err) {
      closeDirectory(dirFd);
      throw err;
    }
    const context = new RepositoryContext(
      input.registration,
      input.incarnation,
      store,
      new DirectClient(store),
      input.lock,
      dirFd,
      input.onUnavailable,
    );
    context.watch();
    return context;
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
      void this.store.invalidate();
    };
    this.watcher.on('add', onChange);
    this.watcher.on('change', onChange);
    this.watcher.on('unlink', onChange);
  }

  /**
   * Close the context: stop watching, finish the queue, release the lock.
   *
   * The lock goes last and only after the store is idle. "Eviction releases
   * repository ownership only after watcher teardown and completion of every
   * supervised child; it leaves the stable lock file in place" — the file
   * stays, the descriptor goes.
   */
  async close(): Promise<void> {
    this.invalidated = true;
    await this.watcher?.close().catch(() => {});
    this.watcher = null;
    await this.store.idle().catch(() => {});
    if (this.dirFd !== null) {
      closeDirectory(this.dirFd);
      this.dirFd = null;
    }
    this.lock.release();
  }
}
