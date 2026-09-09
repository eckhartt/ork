import type { Database, SQLQueryBindings } from 'bun:sqlite';
import {
  CompiledQuery,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from 'kysely';
import type {
  DatabaseConnection,
  DatabaseIntrospector,
  Dialect,
  DialectAdapter,
  Driver,
  Kysely,
  QueryCompiler,
  QueryResult,
} from 'kysely';

/**
 * Kysely over one `bun:sqlite` handle, owned by this package.
 *
 * The ruling (`01M21P31YA`, "Kysely sits between the daemon and its SQL")
 * fixes the shape, and it is copied rather than depended on: the published
 * `kysely-bun-sqlite` has had no release since May 2025 and carries no mutex,
 * and Kysely's own `SqliteDialect` expects a better-sqlite3 statement with a
 * `reader` flag that `bun:sqlite` statements do not have. This is the atc
 * driver's shape plus the three things the specification requires of ours:
 * the contended-handoff yield, transactional DDL, and a queue depth the drain
 * can wait on.
 *
 * SQLite has one connection, so `acquireConnection` hands it out to one caller
 * at a time through a promise-chain mutex: that ordering is what replaces the
 * single-writer rule once every store method is `async` (specification
 * `01M21RJYQP`, decision 6).
 */
export class BunSqliteDriver implements Driver {
  private readonly connection: DatabaseConnection;

  private turn: Promise<void> = Promise.resolve();

  private releaseTurn: () => void = () => {};

  /**
   * Local-state callers queued behind the one holding the connection.
   *
   * This is what makes the handoff yield *conditional*: an uncontended write —
   * a single caller awaiting its operations one after another — sees zero here
   * and pays nothing, which the specification requires by name. It is also
   * what a drain waits on, since a queued write is a commit this service still
   * owes.
   */
  private waiting = 0;

  /** Handoffs that took the timer-phase yield. Read by the fairness tests. */
  yields = 0;

  constructor(private readonly sqlite: Database) {
    this.connection = buildConnection(sqlite);
  }

  /** Callers queued behind the connection, the holder excluded. */
  get queued(): number {
    return this.waiting;
  }

  init(): Promise<void> {
    return Promise.resolve();
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    const previous = this.turn;
    let release: (() => void) | undefined;

    this.turn = new Promise((resolve) => {
      release = resolve;
    });

    this.waiting += 1;
    try {
      await previous;
    } finally {
      this.waiting -= 1;
    }

    if (release !== undefined) {
      this.releaseTurn = release;
    }

    return this.connection;
  }

  async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('begin'));
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('commit'));
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('rollback'));
  }

  /**
   * Hand the connection on — after a bounded scheduling opportunity when, and
   * only when, somebody is waiting for it.
   *
   * A burst of local-state writes is otherwise a chain of microtasks: every
   * `await` inside it resolves in the same turn, so the dispatch loop never
   * runs and a health or stop request queued behind the burst waits for all of
   * it. One zero-delay timer at a contended handoff gives the loop a turn —
   * and it must be a *timer*, not the immediate queue, which on this runtime
   * lets many turns through before coming back (specification `01M21RJYQP`,
   * decision 6; ruling `01M21P31YA`).
   *
   * The promise is a scheduling opportunity, not callback draining: a callback
   * already pending at this release runs before the second following
   * local-state operation begins. An uncontended release takes no timer at
   * all, which is why the cost is paid only where there is contention to pay
   * it for.
   */
  async releaseConnection(): Promise<void> {
    if (this.waiting > 0) {
      this.yields += 1;
      await yieldToTimerPhase();
    }
    this.releaseTurn();
  }

  // Waits out whatever turn is already queued before returning, so a caller
  // that closes the underlying connection right after destroy() never does so
  // out from under a write still in flight.
  async destroy(): Promise<void> {
    await this.acquireConnection();
    await this.releaseConnection();
  }

  /** The handle itself, for the pragmas and the raw introspection reads. */
  get handle(): Database {
    return this.sqlite;
  }
}

/**
 * One turn of the event loop's timer phase.
 *
 * `setTimeout(…, 0)` rather than `setImmediate`: the check phase runs many
 * turns before it comes back on this runtime, so an immediate is not the
 * bounded opportunity the specification asks for. Exported because whole-home
 * work takes the same yield at every batch boundary.
 */
export function yieldToTimerPhase(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * SQLite's adapter with transactional DDL declared.
 *
 * Kysely's own `SqliteAdapter` says `false`, which makes its migrator run each
 * step outside a transaction. SQLite has had transactional DDL since forever,
 * and the specification requires each ladder step to be applied "inside its
 * own transaction with transactional DDL on and no surrounding whole-ladder
 * transaction" — a step that fails half way must leave nothing behind.
 */
export class OrkSqliteAdapter extends SqliteAdapter {
  override get supportsTransactionalDdl(): boolean {
    return true;
  }

  /**
   * Not a claim that `bun:sqlite` opens several connections — there is one
   * handle and there will only ever be one. It is what stops Kysely putting
   * its own `ConnectionMutex` in front of ours.
   *
   * `RuntimeDriver` installs that mutex whenever an adapter says `false`, and
   * it serializes `acquireConnection` *before* our driver is called. The queue
   * would then form somewhere this driver cannot see it: every release would
   * look uncontended, the handoff yield would never be taken, and a burst of
   * local-state writes would starve dispatch exactly as it does without one.
   * The mutex the ruling specifies is ours, in `acquireConnection`, and it
   * gives the same ordering — so this says "do not add a second one".
   */
  override get supportsMultipleConnections(): boolean {
    return true;
  }
}

/** The dialect the daemon's one local-state `Kysely` instance is built on. */
export class BunSqliteDialect implements Dialect {
  constructor(private readonly driver: BunSqliteDriver) {}

  createDriver(): Driver {
    return this.driver;
  }

  createQueryCompiler(): QueryCompiler {
    return new SqliteQueryCompiler();
  }

  createAdapter(): DialectAdapter {
    return new OrkSqliteAdapter();
  }

  createIntrospector(db: Kysely<unknown>): DatabaseIntrospector {
    return new SqliteIntrospector(db);
  }
}

function buildConnection(sqlite: Database): DatabaseConnection {
  return {
    executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      const stmt = sqlite.query<R, SQLQueryBindings[]>(compiledQuery.sql);

      const bindings = compiledQuery.parameters as SQLQueryBindings[];

      // The statement's column count decides between a row-returning read and
      // a run. `bun:sqlite` has no `reader` flag to ask, and calling `all()` on
      // a statement that returns no columns is not the same statement.
      if (stmt.columnNames.length > 0) {
        return Promise.resolve({ rows: stmt.all(...bindings) });
      }

      const result = stmt.run(...bindings);

      return Promise.resolve({
        rows: [],
        numAffectedRows: BigInt(result.changes),
        insertId: BigInt(result.lastInsertRowid),
      });
    },

    // No streaming: the specification says so, and a synchronous handle behind
    // a mutex has nothing to stream from anyway.
    streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('the ork local-state driver does not support streaming queries');
    },
  };
}
