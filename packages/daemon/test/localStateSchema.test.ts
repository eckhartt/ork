import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LADDER, LEDGER_TABLE, LEDGER_LOCK_TABLE } from '../src/state/ladder.js';
import { openLocalState } from '../src/state/open.js';
import { SCHEMA, SCHEMA_TABLES } from '../src/state/schema.js';

/**
 * The bridge between the schema descriptor and the ladder.
 *
 * "Kysely does not check migration DDL against that interface, so the
 * interface is derived from a runtime schema descriptor (one source, typed so
 * the interface and the descriptor cannot drift), and a test compares the
 * tables and columns the ladder produces, through introspection, with that
 * descriptor" (specification `01M21RJYQP`, decision 6).
 *
 * This is that test. It introspects a database the ladder actually built —
 * never a schema written out by hand — and holds it against `SCHEMA`. The
 * derived interface needs no test of its own: a query naming a column the
 * descriptor does not declare does not compile, and the queries at the bottom
 * of this file are compiled by `tsc -b` before vitest ever runs them.
 */

let box: string;

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  pk: number;
}

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-ls-schema-'));
}, 30_000);

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

async function built() {
  const { mkdir } = await import('node:fs/promises');
  const home = join(box, 'home');
  await mkdir(home, { recursive: true });
  return openLocalState({ home });
}

describe('the ladder builds exactly the schema the descriptor declares', () => {
  it('introspects to the descriptor, table for table and column for column', async () => {
    const { db, handle } = await built();
    try {
      const tables = handle
        .query<{ name: string }, []>(
          "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
        )
        .all()
        .map((r) => r.name);

      // The migrator's own two tables are the ledger, not application tables.
      expect(tables.filter((t) => !t.startsWith('ork_schema_')).sort()).toEqual(
        [...SCHEMA_TABLES].sort(),
      );
      expect(tables).toContain(LEDGER_TABLE);
      expect(tables).toContain(LEDGER_LOCK_TABLE);

      for (const [table, spec] of Object.entries(SCHEMA)) {
        const columns = handle
          .query<ColumnInfo, []>(`pragma table_info("${table}")`)
          .all();
        expect(
          columns.map((c) => c.name).sort(),
          `${table}'s columns`,
        ).toEqual(Object.keys(spec.columns).sort());

        for (const [name, column] of Object.entries(spec.columns)) {
          const found = columns.find((c) => c.name === name);
          expect(found, `${table}.${name} is missing`).toBeDefined();
          expect(found!.type.toLowerCase(), `${table}.${name}'s type`).toBe(column.type);
          expect(Boolean(found!.notnull), `${table}.${name} nullability`).toBe(
            column.nullable !== true,
          );
          expect(found!.pk > 0, `${table}.${name} primary key`).toBe(column.primaryKey === true);
        }

        const indexes = handle
          .query<{ name: string; unique: number; partial: number }, []>(
            `pragma index_list("${table}")`,
          )
          .all()
          // SQLite's own autoindexes are the primary key's, not the ladder's.
          .filter((i) => !i.name.startsWith('sqlite_'));
        expect(
          indexes.map((i) => i.name).sort(),
          `${table}'s indexes`,
        ).toEqual(Object.keys(spec.indexes).sort());

        for (const [name, index] of Object.entries(spec.indexes)) {
          const found = indexes.find((i) => i.name === name)!;
          expect(Boolean(found.unique), `${name} uniqueness`).toBe(index.unique);
          expect(Boolean(found.partial), `${name} partiality`).toBe(index.partial);
          const columns = handle
            .query<{ name: string | null }, []>(`pragma index_info("${name}")`)
            .all()
            .map((c) => c.name);
          expect(columns, `${name}'s columns`).toEqual([...index.columns]);
        }

        // The references the descriptor claims, and only those. `pragma
        // foreign_keys` is on, so a reference declared here and not built by
        // the ladder would be a constraint nothing enforces — and one built
        // and not declared would be a rule the descriptor does not know it has.
        const references = handle
          .query<{ table: string; from: string; to: string }, []>(
            `pragma foreign_key_list("${table}")`,
          )
          .all();
        const declared = spec.foreignKeys ?? {};
        expect(
          references.map((r) => r.from).sort(),
          `${table}'s foreign keys`,
        ).toEqual(Object.keys(declared).sort());
        for (const [column, key] of Object.entries(declared)) {
          const found = references.find((r) => r.from === column)!;
          expect(found.table, `${table}.${column} references`).toBe(key.table);
          expect(found.to, `${table}.${column} references`).toBe(key.column);
        }
      }
    } finally {
      await db.destroy();
      handle.close();
    }
  }, 30_000);

  it('records exactly this build\'s ladder in the ledger, in order', async () => {
    const { db, handle, ledger } = await built();
    try {
      expect(ledger).toEqual([...LADDER]);
      const rows = handle
        .query<{ name: string }, []>(`select name from ${LEDGER_TABLE} order by timestamp`)
        .all()
        .map((r) => r.name);
      expect(rows).toEqual([...LADDER]);
      // Zero-padded and numerically prefixed, so string order is ladder order.
      for (const step of LADDER) expect(step).toMatch(/^\d{4}_[a-z0-9_]+$/);
      expect([...LADDER].sort()).toEqual([...LADDER]);
    } finally {
      await db.destroy();
      handle.close();
    }
  }, 30_000);

  it('compiles application queries against the derived interface', async () => {
    const { db, handle } = await built();
    try {
      await db
        .insertInto('registrations')
        .values({
          id: 'reg-1',
          common_dir: '/tmp/one/.git',
          fingerprint_device: '16777232',
          fingerprint_inode: '4242',
          fingerprint_birth: '2026-09-09T00:00:00.000000000Z',
          last_checkout: '/tmp/one',
          display_name: 'one',
          last_opened_at: '2026-09-09T01:00:00.000Z',
          availability: 'available',
          import_phase: null,
        })
        .execute();

      const rows = await db
        .selectFrom('registrations')
        .select(['id', 'common_dir', 'import_phase'])
        .where('availability', '=', 'available')
        .orderBy('last_opened_at', 'desc')
        .execute();
      expect(rows).toEqual([
        { id: 'reg-1', common_dir: '/tmp/one/.git', import_phase: null },
      ]);

      // The live uniqueness rule the descriptor declares as a partial index:
      // the same directory and incarnation twice, while both are available.
      await expect(
        db
          .insertInto('registrations')
          .values({
            id: 'reg-2',
            common_dir: '/tmp/one/.git',
            fingerprint_device: '16777232',
            fingerprint_inode: '4242',
            fingerprint_birth: '2026-09-09T00:00:00.000000000Z',
            last_checkout: '/tmp/one',
            display_name: 'one again',
            last_opened_at: '2026-09-09T02:00:00.000Z',
            availability: 'available',
            import_phase: null,
          })
          .execute(),
      ).rejects.toThrow(/UNIQUE|constraint/i);

      // And history stays distinct: the same pair, unavailable, is allowed.
      await db
        .insertInto('registrations')
        .values({
          id: 'reg-3',
          common_dir: '/tmp/one/.git',
          fingerprint_device: '16777232',
          fingerprint_inode: '4242',
          fingerprint_birth: '2026-09-09T00:00:00.000000000Z',
          last_checkout: '/tmp/one',
          display_name: 'one, replaced',
          last_opened_at: '2026-09-09T03:00:00.000Z',
          availability: 'unavailable',
          import_phase: null,
        })
        .execute();
      const all = await db.selectFrom('registrations').select('id').execute();
      expect(all.map((r) => r.id).sort()).toEqual(['reg-1', 'reg-3']);

      // The arrangement's own tables, compiled against the same derived
      // interface — and the reference that keeps a view from outliving the
      // repository it describes.
      await db
        .insertInto('repository_views')
        .values({
          registration_id: 'reg-1',
          tab_snapshot: null,
          tab_snapshot_quarantine: null,
          presentation: null,
          updated_at: '2026-09-09T04:00:00.000Z',
        })
        .execute();
      await expect(
        db
          .insertInto('repository_views')
          .values({
            registration_id: 'no-such-registration',
            tab_snapshot: null,
            tab_snapshot_quarantine: null,
            presentation: null,
            updated_at: '2026-09-09T04:00:00.000Z',
          })
          .execute(),
      ).rejects.toThrow(/FOREIGN KEY/i);

      await db
        .insertInto('application_state')
        .values({
          id: 'singleton',
          open_entries: '[]',
          selected_kind: null,
          selected_id: null,
          preferences: '{}',
          global_seed_completed: 0,
          updated_at: '2026-09-09T04:00:00.000Z',
        })
        .execute();
      await db
        .insertInto('legacy_recents')
        .values({
          id: 'legacy-1',
          checkout_path: '/somewhere/old',
          display_name: 'old',
          recorded_order: 0,
          recorded_at: '2026-09-09T04:00:00.000Z',
          quarantined_view: null,
        })
        .execute();
      const recents = await db.selectFrom('legacy_recents').select('id').execute();
      expect(recents.map((r) => r.id)).toEqual(['legacy-1']);
    } finally {
      await db.destroy();
      handle.close();
    }
  }, 30_000);
});
