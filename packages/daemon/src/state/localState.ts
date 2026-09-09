import type { Database } from 'bun:sqlite';
import { ORK_LOCAL_STATE_UNAVAILABLE, OrkError } from '@ork/core';
import type { Kysely } from 'kysely';
import type { BunSqliteDriver } from './driver.js';
import { ladderFromEnv } from './ladder.js';
import { LocalStateUnavailableError, openLocalState, type OpenOptions } from './open.js';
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
