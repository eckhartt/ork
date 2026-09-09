import { randomBytes } from 'node:crypto';
import {
  ORK_HANDLE_INVALID,
  ORK_LOCAL_STATE_UNAVAILABLE,
  ORK_REPO_UNAVAILABLE,
  ORK_SESSION_INVALID,
  OrkError,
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
  displayNameFor,
  fingerprintOf,
  resolveCheckout,
} from './identity.js';
import { acquireRepoLock } from './lock.js';

/**
 * The registry: sessions, handles, and the repository contexts they address.
 *
 * A **session** is the credential a client carries. A **handle** is a
 * capability bound to one epoch, one session, one registration and one
 * incarnation; it is not a repository identity and it has no lifetime of its
 * own — it dies with its session, with its registration's availability, or
 * with the daemon epoch, and never expires on a clock (specification
 * `01M21RJYQP`, decision 4).
 *
 * Heartbeats, expiry and the event stream are `01M21W837V`; what is here is
 * the minimum that makes a session real: something to open, something to close
 * that invalidates immediately, and something for handles to belong to.
 */

/** A random, credential-grade identifier. Never logged. */
const secret = (): string => randomBytes(24).toString('hex');

interface Session {
  id: string;
  openedAt: string;
  handles: Set<string>;
}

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

export class RepositoryRegistry {
  private readonly sessions = new Map<string, Session>();
  private readonly handles = new Map<string, Handle>();
  /** One context per repository, keyed by canonical common directory. */
  private readonly contexts = new Map<string, RepositoryContext>();
  /** Serializes `repo.open` so two callers cannot both build one context. */
  private opening: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly epoch: string,
    private readonly localState: () => LocalState | null,
  ) {}

  // ── sessions ────────────────────────────────────────────────────────

  openSession(): Session {
    const session: Session = { id: secret(), openedAt: new Date().toISOString(), handles: new Set() };
    this.sessions.set(session.id, session);
    return session;
  }

  /**
   * The session a request names, or a refusal.
   *
   * Definitive before admission: nothing has happened, so a client can retry
   * with a fresh session rather than wondering what it left behind.
   */
  requireSession(id: string | undefined): Session {
    const session = id === undefined ? undefined : this.sessions.get(id);
    if (session === undefined) {
      throw new OrkError(
        'this request names no logical session this service issued. open one with session.open ' +
          'and name it on every request',
        ORK_SESSION_INVALID,
      );
    }
    return session;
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
    const count = session.handles.size;
    for (const handle of session.handles) this.handles.delete(handle);
    this.sessions.delete(id);
    return { closed: true, handles: count };
  }

  get openSessions(): number {
    return this.sessions.size;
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
    return handle.context;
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
    const resolved = await resolveCheckout(input.checkout);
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
    let context: RepositoryContext;
    try {
      context = await RepositoryContext.build({
        registration,
        incarnation,
        checkout: resolved.checkout,
        lock,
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

  /** Close everything: contexts, their locks, and every session. */
  async close(): Promise<void> {
    const contexts = [...this.contexts.values()];
    this.contexts.clear();
    this.handles.clear();
    this.sessions.clear();
    for (const context of contexts) await context.close().catch(() => {});
  }
}

export type { Session };
