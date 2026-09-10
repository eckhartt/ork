import type { Database } from 'bun:sqlite';
import {
  ORK_LOCAL_STATE_UNAVAILABLE,
  OrkError,
  type ApplicationState,
  type ApplicationStatePatch,
  type RepositoryView,
  type RepositoryViewPatch,
} from '@ork/core';
import type { Kysely } from 'kysely';
import type { BunSqliteDriver } from './driver.js';
import { ladderFromEnv } from './ladder.js';
import { LocalStateUnavailableError, openLocalState, type OpenOptions } from './open.js';
import { LocalStateRefusalError } from './errors.js';
import { patchApplicationState, readApplicationState } from './appState.js';
import { listLegacyRecents, readRepositoryView, writeRepositoryView } from './views.js';
import {
  journalEntry,
  journalFor,
  markJournalCheckpoint,
  recordJournalEntry,
  type JournalCheckpoint,
  type JournalEntry,
} from './journal.js';
import {
  applyTether,
  listTethers,
  removeTether,
  removeTethersFor,
  type AppliedTether,
  type ApplyTetherInput,
  type StoredTether,
  type StoredTetherWithRepo,
} from './tethers.js';
import type { LocalStateSchema } from './schema.js';

/**
 * The daemon's local state: one handle, one query builder, and the rule that
 * a failure here is a local-state failure and nothing more.
 *
 * "A local-state failure after ready does not change the service state:
 * local-state operations fail with ORK_LOCAL_STATE_UNAVAILABLE, operations on
 * already-open repository contexts continue" (specification `01M21RJYQP`,
 * decision 2). That is why every query goes through `guard`: whatever a
 * driver, a disk or a corrupted page throws, what comes out is one code a
 * caller can branch on, and the service goes on being ready.
 */
export class LocalState {
  private failure: Error | null = null;
  private closed = false;

  private constructor(
    readonly db: Kysely<LocalStateSchema>,
    private readonly driver: BunSqliteDriver,
    private readonly handle: Database,
    /** The live ledger, in execution order. */
    readonly ledger: string[],
    /** True where this start built or finished the database to get here. */
    readonly initialized: boolean,
  ) {}

  static async open(opts: OpenOptions): Promise<LocalState> {
    const opened = await openLocalState(opts);
    return new LocalState(
      opened.db,
      opened.driver,
      opened.handle,
      opened.ledger,
      opened.initialized,
    );
  }

  /**
   * The step names this build knows: what control health reports.
   *
   * Through the same seam `openLocalState` resolves its ladder with, so a
   * process running with synthetic steps reports the ladder it would actually
   * bring a home to rather than the one it was compiled with.
   */
  static get schema(): string[] {
    return [...ladderFromEnv().names];
  }

  /**
   * Local-state operations queued behind the one holding the connection.
   *
   * A queued write is a commit this service still owes, so a drain waits on
   * this alongside the graph store's own queue.
   */
  get pending(): number {
    return this.driver.queued;
  }

  /** Null until something fails; the reason afterwards. */
  get unavailable(): Error | null {
    return this.failure;
  }

  /**
   * Run one local-state operation, and answer for it.
   *
   * Short by contract: "no local-state transaction spans an external process
   * invocation, network call, credential prompt, or UI round trip". Nothing
   * here enforces that — a transaction is whatever its caller puts inside it —
   * but everything that calls this is a query over data already in memory.
   */
  async guard<T>(what: string, run: (db: Kysely<LocalStateSchema>) => Promise<T>): Promise<T> {
    if (this.closed) {
      throw new LocalStateUnavailableError(`local state is closed: ${what} cannot run`);
    }
    try {
      return await run(this.db);
    } catch (err) {
      // A refusal about the *request* is not a failure of the storage. One bad
      // patch — a dangling open-list entry, a tab snapshot in a shape this
      // build does not read — must not mark this home's local state
      // unavailable for everything after it, so these pass through with their
      // own code and leave no failure behind.
      if (err instanceof LocalStateRefusalError) throw err;
      if (err instanceof OrkError && err.code === ORK_LOCAL_STATE_UNAVAILABLE) {
        this.failure = err;
        throw err;
      }
      const failure = new LocalStateUnavailableError(
        `${what} failed against this home's local state: ${(err as Error).message}`,
      );
      this.failure = failure;
      throw failure;
    }
  }

  /**
   * Every repository registration, newest first — the recents list, which is
   * these rows ordered by last-opened time rather than a table of its own.
   *
   * The one application query this ticket ships, and it is here to be one:
   * registering repositories through the daemon is `01M21W82GR`. What it
   * proves is that the derived interface compiles queries against the schema
   * the ladder actually built.
   */
  registrations(): Promise<LocalStateSchema['registrations'][]> {
    return this.guard('reading the repository registrations', (db) =>
      db
        .selectFrom('registrations')
        .selectAll()
        .orderBy('last_opened_at', 'desc')
        .execute(),
    );
  }

  // ── the arrangement (`01M21W86W9`) ────────────────────────────────────

  /**
   * What this machine has open, what is selected, and the shared preferences.
   *
   * A fresh home reads the specification's defaults without writing a row: the
   * singleton appears on the first patch, so a window that only ever reads
   * leaves the database exactly as it found it.
   */
  applicationState(): Promise<ApplicationState> {
    return this.guard('reading the application state', (db) => readApplicationState(db));
  }

  /** Apply a patch to the application state, atomically. */
  patchApplicationState(patch: ApplicationStatePatch): Promise<ApplicationState> {
    return this.guard('patching the application state', (db) => patchApplicationState(db, patch));
  }

  /** One registration's tabs and graph presentation. */
  repositoryView(registration: string): Promise<RepositoryView> {
    return this.guard('reading a repository view', (db) => readRepositoryView(db, registration));
  }

  /** Write a patch onto one registration's view. */
  writeRepositoryView(registration: string, patch: RepositoryViewPatch): Promise<RepositoryView> {
    return this.guard('writing a repository view', (db) =>
      writeRepositoryView(db, registration, patch),
    );
  }

  // ── tethers (`01M21W88E2`) ────────────────────────────────────────────

  /**
   * Every tether this home holds, with the repository each is qualified by.
   *
   * Rows only: whether the session behind one is alive is a question for the
   * atc listener and never a column, so what comes back here is always
   * unverified until something settled says otherwise.
   */
  tethers(): Promise<StoredTetherWithRepo[]> {
    return this.guard('reading the tethers', (db) => listTethers(db));
  }

  /** Bind an agent session to a repository's node, under both first-wins rules. */
  applyTether(input: ApplyTetherInput): Promise<AppliedTether> {
    return this.guard('applying a tether', (db) => applyTether(db, input));
  }

  /** Clear one repository's node tether, whoever holds it. */
  removeTether(registration: string, node: string): Promise<StoredTether[]> {
    return this.guard('removing a tether', (db) => removeTether(db, registration, node));
  }

  /** Drop the tethers of the named agent sessions, in one transaction. */
  removeTethersFor(agentSessionIDs: readonly string[]): Promise<number> {
    return this.guard('reconciling the tethers', (db) => removeTethersFor(db, agentSessionIDs));
  }

  // ── the migration journal (`01M21W89QQ`) ──────────────────────────────

  /**
   * Publish one repository's conversion: its result head and its recovery set,
   * in the same transaction as everything else the publication commits.
   *
   * Writing it is *not* what admits the repository. "A completed SQLite
   * transaction alone does not clear a fence" — the fence is a file, removing
   * it is its own durable step, and this row is the record rather than the
   * permission.
   */
  recordMigration(entry: JournalEntry): Promise<void> {
    return this.guard('recording a migration journal entry', (db) => recordJournalEntry(db, entry));
  }

  /** Move a journal row's checkpoint on, once the step it names is durable. */
  markMigrationCheckpoint(
    migration: string,
    registration: string,
    checkpoint: JournalCheckpoint,
    error: string | null = null,
  ): Promise<void> {
    return this.guard('marking a migration checkpoint', (db) =>
      markJournalCheckpoint(db, migration, registration, checkpoint, error),
    );
  }

  /** Every conversion this home has recorded for one repository, newest first. */
  migrationsFor(registration: string): Promise<JournalEntry[]> {
    return this.guard('reading the migration journal', (db) => journalFor(db, registration));
  }

  /** One journal row, by migration and repository. */
  migrationEntry(migration: string, registration: string): Promise<JournalEntry | null> {
    return this.guard('reading a migration journal entry', (db) =>
      journalEntry(db, migration, registration),
    );
  }

  /** Every unresolved legacy recent, in the order the legacy list recorded them. */
  legacyRecents(): Promise<LocalStateSchema['legacy_recents'][]> {
    return this.guard('reading the legacy recents', (db) => listLegacyRecents(db));
  }

  /**
   * Finish what is queued, then let the handle go.
   *
   * The driver's `destroy` waits out the turn already in flight, so a stop
   * never closes the database out from under a commit it promised to complete.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.db.destroy();
    } finally {
      this.handle.close();
    }
  }
}

export {
  LocalStateHeldError,
  LocalStateUnavailableError,
  SchemaUnsupportedError,
} from './open.js';
export type { LocalStateHold, OpenOptions } from './open.js';
export {
  LocalStateRefusalError,
  StateReferenceError,
  StateRequestError,
  ViewShapeError,
} from './errors.js';
export { TetherHeldError, TetheredError } from './tethers.js';
export type { AppliedTether, StoredTether, StoredTetherWithRepo } from './tethers.js';
export type { JournalCheckpoint, JournalEntry } from './journal.js';
