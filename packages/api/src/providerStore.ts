import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { createAdapterFactory } from 'better-auth/adapters';
import { canonicalJson } from '@ork/core/remote';
import type { ProtectedDatabase } from '@ork/core/managed-state';
import { OrkError } from '@ork/core/types';

/**
 * The pinned OAuth provider's storage (better-auth's adapter contract) over
 * the protected OAuth database (specification `01M44SZ5ZZ` §3, §9).
 *
 * Every provider row is one canonical JSON document in `provider_record`,
 * keyed by model and ID. Every write the provider makes — a create, update,
 * delete, the single-use consumption of an authorization code, the
 * compare-and-set that rotates a refresh token — is exactly one protected
 * transaction of the OAuth database: its witness is written before SQLite
 * commits, and a witness or database failure closes OAuth admission. Every
 * read is a protected read. So the provider's state is the OAuth state, under
 * its incarnation, sequence and witness, and nothing of it lives anywhere
 * else.
 *
 * Values are stored as primitives: the adapter factory turns dates into
 * ISO-8601 strings, booleans into 0/1 and arrays/JSON into JSON text, and
 * back. Where clauses are evaluated over those primitives, with the
 * semantics of better-auth's reference memory adapter.
 *
 * **Bearer values are never stored.** The provider already stores codes and
 * opaque tokens only through its `storeTokens` hash; this adapter in addition
 * replaces a session row's `token` with its SHA-256 before it is written (the
 * Ork connector never serves provider session cookies, so the value is never
 * looked up).
 *
 * **Nothing that changes nothing writes.** Every mutating operation first
 * looks for its rows with a protected read; only when something matches does
 * it open a protected transaction (and match again inside it). A presented
 * code, refresh token or ID that does not exist — any number of them —
 * costs reads only: no witness write, no fsync, no sequence advance.
 *
 * **Ork rows join provider writes atomically.** `onCreate` runs inside the
 * very protected transaction that creates a provider row, so Ork's own
 * records (a client's actor, the grant behind a consent) commit with it or
 * not at all.
 */

export type ProviderRow = Record<string, unknown>;

export interface ProviderStoreHooks {
  /** Inside the protected transaction creating `row` of `model`; may write Ork rows on `db`. Throwing refuses the create. */
  onCreate?: (db: Database, model: string, row: ProviderRow) => void;
}

interface Clause {
  field: string;
  value: unknown;
  operator?: string;
  connector?: 'AND' | 'OR';
  mode?: 'sensitive' | 'insensitive';
}

const sha256hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

function compare(a: unknown, b: unknown, insensitive: boolean): boolean {
  if (insensitive && typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

function evaluate(row: ProviderRow, clause: Clause): boolean {
  const { field, value, operator = 'eq', mode = 'sensitive' } = clause;
  const have = row[field];
  const insensitive = mode === 'insensitive';
  switch (operator) {
    case 'in':
      if (!Array.isArray(value)) throw new OrkError('an `in` clause needs an array', 'ORK_VALIDATION');
      return value.some((v) => compare(have, v, insensitive));
    case 'not_in':
      if (!Array.isArray(value)) throw new OrkError('a `not_in` clause needs an array', 'ORK_VALIDATION');
      return !value.some((v) => compare(have, v, insensitive));
    case 'contains':
      return typeof have === 'string' && typeof value === 'string' && (insensitive ? have.toLowerCase().includes(value.toLowerCase()) : have.includes(value));
    case 'starts_with':
      return typeof have === 'string' && typeof value === 'string' && (insensitive ? have.toLowerCase().startsWith(value.toLowerCase()) : have.startsWith(value));
    case 'ends_with':
      return typeof have === 'string' && typeof value === 'string' && (insensitive ? have.toLowerCase().endsWith(value.toLowerCase()) : have.endsWith(value));
    case 'ne':
      return !compare(have ?? null, value ?? null, insensitive);
    case 'gt':
      return value != null && have != null && (have as number) > (value as number);
    case 'gte':
      return value != null && have != null && (have as number) >= (value as number);
    case 'lt':
      return value != null && have != null && (have as number) < (value as number);
    case 'lte':
      return value != null && have != null && (have as number) <= (value as number);
    default:
      if (value === null || value === undefined) return have === null || have === undefined;
      return compare(have, value, insensitive);
  }
}

/** Where clauses left to right: AND binds the running result to the next clause, OR alternates. */
function matches(row: ProviderRow, where: readonly Clause[]): boolean {
  if (where.length === 0) return true;
  let result = evaluate(row, where[0]!);
  for (let i = 1; i < where.length; i += 1) {
    const clause = where[i]!;
    const next = evaluate(row, clause);
    result = clause.connector === 'OR' ? result || next : result && next;
  }
  return result;
}

function rowsOf(db: Database, model: string): ProviderRow[] {
  return db
    .query<{ doc: string }, [string]>('select doc from provider_record where model = ? order by id')
    .all(model)
    .map((r) => JSON.parse(r.doc) as ProviderRow);
}

/** A cheap prefilter: an `eq` on `id` or a single-valued field narrows the scan; the clauses are still evaluated. */
function candidates(db: Database, model: string, where: readonly Clause[]): ProviderRow[] {
  const plain = where.every((c) => (c.connector ?? 'AND') === 'AND');
  const byId = plain ? where.find((c) => c.field === 'id' && (c.operator ?? 'eq') === 'eq' && typeof c.value === 'string') : undefined;
  if (byId !== undefined) {
    const row = db.query<{ doc: string }, [string, string]>('select doc from provider_record where model = ? and id = ?').get(model, byId.value as string);
    return row === null ? [] : [JSON.parse(row.doc) as ProviderRow];
  }
  const indexed = plain
    ? where.find((c) => (c.operator ?? 'eq') === 'eq' && (c.mode ?? 'sensitive') === 'sensitive' && typeof c.value === 'string' && /^[A-Za-z][A-Za-z0-9]*$/.test(c.field))
    : undefined;
  if (indexed !== undefined) {
    return db
      .query<{ doc: string }, [string, string]>(`select doc from provider_record where model = ? and json_extract(doc, '$.${indexed.field}') = ? order by id`)
      .all(model, indexed.value as string)
      .map((r) => JSON.parse(r.doc) as ProviderRow);
  }
  return rowsOf(db, model);
}

const select = (db: Database, model: string, where: readonly Clause[]): ProviderRow[] =>
  candidates(db, model, where).filter((row) => matches(row, where));

function write(db: Database, model: string, row: ProviderRow): void {
  if (typeof row.id !== 'string' || row.id === '') throw new OrkError(`a ${model} row has no id`, 'ORK_VALIDATION');
  const doc = canonicalJson(Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as never);
  db.query('insert into provider_record (model, id, doc) values (?, ?, ?) on conflict (model, id) do update set doc = excluded.doc').run(model, row.id, doc);
}

const remove = (db: Database, model: string, id: string): void => {
  db.query('delete from provider_record where model = ? and id = ?').run(model, id);
};

function sortRows(rows: ProviderRow[], sortBy?: { field: string; direction: 'asc' | 'desc' }): ProviderRow[] {
  if (sortBy === undefined) return rows;
  const sign = sortBy.direction === 'asc' ? 1 : -1;
  return rows.sort((a, b) => {
    const x = a[sortBy.field];
    const y = b[sortBy.field];
    if (x == null && y == null) return 0;
    if (x == null) return -sign;
    if (y == null) return sign;
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * sign;
    return String(x).localeCompare(String(y)) * sign;
  });
}

const project = (row: ProviderRow, fields?: readonly string[]): ProviderRow =>
  fields === undefined || fields.length === 0 ? row : Object.fromEntries(Object.entries(row).filter(([k]) => fields.includes(k)));

/**
 * The adapter, for better-auth's `database` option. `database()` is read at
 * every call, so a store opened later (or closed) is seen at once: a null or
 * closed OAuth state refuses every provider operation.
 */
export function protectedProviderAdapter(database: () => ProtectedDatabase | null, hooks: ProviderStoreHooks = {}) {
  const db = (): ProtectedDatabase => {
    const found = database();
    if (found === null) throw new OrkError('the OAuth state is not initialized or not admitted', 'ORK_UNAVAILABLE');
    return found;
  };
  /** A protected read: does anything match? Mutations that would match nothing never open a transaction. */
  const exists = (model: string, where: Clause[]): boolean => db().read((sql) => select(sql, model, where).length > 0);
  const prepare = (model: string, row: ProviderRow): ProviderRow =>
    model === 'session' && typeof row.token === 'string' ? { ...row, token: sha256hex(row.token) } : row;

  return createAdapterFactory({
    config: {
      adapterId: 'ork-protected-oauth',
      adapterName: 'Ork protected OAuth state',
      usePlural: false,
      supportsJSON: false,
      supportsDates: false,
      supportsBooleans: false,
      supportsArrays: false,
      // Each operation is its own protected transaction; the provider's few
      // multi-step changes are made of individually safe steps.
      transaction: false,
    },
    adapter: () => ({
      create: async ({ model, data }: { model: string; data: ProviderRow }) => {
        const stored = prepare(model, data);
        db().transact((sql) => {
          write(sql, model, stored);
          hooks.onCreate?.(sql, model, stored);
        });
        return data as never;
      },
      findOne: async ({ model, where, select: fields }: { model: string; where: Clause[]; select?: string[] }) => {
        const [row] = db().read((sql) => select(sql, model, where));
        return (row === undefined ? null : project(row, fields)) as never;
      },
      findMany: async ({
        model,
        where,
        limit,
        offset,
        sortBy,
        select: fields,
      }: {
        model: string;
        where?: Clause[];
        limit?: number;
        offset?: number;
        sortBy?: { field: string; direction: 'asc' | 'desc' };
        select?: string[];
      }) => {
        let rows = sortRows(db().read((sql) => select(sql, model, where ?? [])), sortBy);
        if (offset !== undefined) rows = rows.slice(offset);
        if (limit !== undefined) rows = rows.slice(0, limit);
        return rows.map((r) => project(r, fields)) as never;
      },
      count: async ({ model, where }: { model: string; where?: Clause[] }) => db().read((sql) => select(sql, model, where ?? []).length),
      update: (async ({ model, where, update }: { model: string; where: Clause[]; update: ProviderRow }) => {
        if (where.length === 0 || !exists(model, where)) return null;
        return db().transact((sql) => {
          const rows = select(sql, model, where);
          for (const row of rows) write(sql, model, prepare(model, { ...row, ...update }));
          return rows[0] === undefined ? null : { ...rows[0], ...update };
        });
      }) as never,
      updateMany: async ({ model, where, update }: { model: string; where: Clause[]; update: ProviderRow }) =>
        !exists(model, where) ? 0 : db().transact((sql) => {
          const rows = select(sql, model, where);
          for (const row of rows) write(sql, model, prepare(model, { ...row, ...update }));
          return rows.length;
        }),
      delete: async ({ model, where }: { model: string; where: Clause[] }) => {
        if (where.length === 0 || !exists(model, where)) return;
        db().transact((sql) => {
          for (const row of select(sql, model, where)) remove(sql, model, row.id as string);
        });
      },
      deleteMany: async ({ model, where }: { model: string; where: Clause[] }) =>
        !exists(model, where) ? 0 : db().transact((sql) => {
          const rows = select(sql, model, where);
          for (const row of rows) remove(sql, model, row.id as string);
          return rows.length;
        }),
      // Single use: the row is read and removed in one protected transaction.
      consumeOne: async ({ model, where }: { model: string; where: Clause[] }) =>
        !exists(model, where) ? null : db().transact((sql) => {
          const [row] = select(sql, model, where);
          if (row === undefined) return null;
          remove(sql, model, row.id as string);
          return row as never;
        }),
      // Compare-and-set: the match and the change are one protected transaction.
      incrementOne: async ({ model, where, increment, set }: { model: string; where: Clause[]; increment: Record<string, number>; set?: ProviderRow }) =>
        !exists(model, where) ? null : db().transact((sql) => {
          const [row] = select(sql, model, where);
          if (row === undefined) return null;
          const next: ProviderRow = { ...row };
          for (const [field, delta] of Object.entries(increment ?? {})) next[field] = (typeof next[field] === 'number' ? (next[field] as number) : 0) + delta;
          Object.assign(next, set ?? {});
          write(sql, model, prepare(model, next));
          return next as never;
        }),
    }),
  });
}
