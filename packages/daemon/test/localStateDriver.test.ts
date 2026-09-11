import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { BunSqliteDriver } from '../src/state/driver.js';
import { openLocalState } from '../src/state/open.js';
import type { LocalStateSchema } from '../src/state/schema.js';

/**
 * The driver's fairness rule, in process and deterministically.
 *
 * Testing gate 7 asks for exactly this and says why it cannot be measured any
 * other way: "queue 200 local-state writes, each a 4 KB view snapshot, make an
 * unrelated dispatch callback pending before the first connection release, and
 * require that it runs before the second following transaction begins; repeat
 * with standalone queries in place of transactions, and with 2000 writes.
 * Prove an uncontended write takes no yield."
 *
 * The unrelated callback is a zero-delay timer registered before any release
 * has happened. It is unrelated in the sense that matters: it is on the
 * dispatch path the daemon's HTTP listener uses, and nothing in the burst
 * awaits it. Without the contended-handoff yield a burst of local-state writes
 * is one unbroken chain of microtasks and that callback waits for all of it.
 *
 * Every home here is an isolated temp directory. Nothing touches `~/.ork`.
 */

let box: string;
let n = 0;

/** A fresh home with a freshly initialized local state, and its driver. */
async function freshState(): Promise<{
  db: Kysely<LocalStateSchema>;
  driver: BunSqliteDriver;
  close: () => Promise<void>;
}> {
  const home = join(box, `home-${(n += 1)}`);
  const { db, driver, handle } = await openLocalState({ home: await ensure(home) });
  return {
    db,
    driver,
    close: async () => {
      await db.destroy();
      handle.close();
    },
  };
}

async function ensure(home: string): Promise<string> {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(home, { recursive: true });
  return home;
}

/** A registration row whose display name is a 4 KB snapshot-sized payload. */
function row(i: number): LocalStateSchema['registrations'] {
  return {
    id: `reg-${i}`,
    common_dir: `/tmp/repo-${i}/.git`,
    fingerprint_device: '16777232',
    fingerprint_inode: String(1000 + i),
    fingerprint_birth: '2026-09-09T00:00:00.000000000Z',
    last_checkout: `/tmp/repo-${i}`,
    display_name: 'x'.repeat(4096),
    last_opened_at: new Date(1_700_000_000_000 + i).toISOString(),
    availability: 'available',
    import_phase: null,
  };
}

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-ls-driver-'));
}, 30_000);

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe('the local-state driver hands the connection over fairly', () => {
  it.each([200, 2000])(
    'runs a callback pending at the first release before the second following transaction (%i writes)',
    async (count) => {
      const { db, driver, close } = await freshState();
      try {
        let entered = 0;
        let calledAt = -1;

        // The transaction body runs once the connection has been acquired, so
        // this counts handoffs rather than promises created.
        const writes = Array.from({ length: count }, (_, i) =>
          db.transaction().execute(async (tx) => {
            entered += 1;
            await tx.insertInto('registrations').values(row(i)).execute();
          }),
        );
        // Pending before the first release: every acquire above is still
        // waiting on a microtask, so no connection has been let go yet.
        setTimeout(() => {
          calledAt = entered;
        }, 0);

        await Promise.all(writes);

        expect(calledAt, 'the pending callback never ran').toBeGreaterThanOrEqual(0);
        expect(
          calledAt,
          `the callback ran only after ${calledAt} transactions had the connection`,
        ).toBeLessThanOrEqual(2);
        // And the mechanism really was the contended handoff, not luck.
        expect(driver.yields).toBeGreaterThanOrEqual(count - 1);
        const stored = await db
          .selectFrom('registrations')
          .select(({ fn }) => fn.countAll<number>().as('rows'))
          .executeTakeFirstOrThrow();
        expect(stored.rows).toBe(count);
      } finally {
        await close();
      }
    },
    180_000,
  );

  it.each([200, 2000])(
    'does the same for standalone queries in place of transactions (%i writes)',
    async (count) => {
      const { db, driver, close } = await freshState();
      try {
        let done = 0;
        let calledAt = -1;
        const writes = Array.from({ length: count }, (_, i) =>
          db
            .insertInto('registrations')
            .values(row(i))
            .execute()
            .then(() => {
              done += 1;
            }),
        );
        setTimeout(() => {
          calledAt = done;
        }, 0);

        await Promise.all(writes);

        expect(calledAt, 'the pending callback never ran').toBeGreaterThanOrEqual(0);
        expect(calledAt).toBeLessThanOrEqual(2);
        expect(driver.yields).toBeGreaterThanOrEqual(count - 1);
      } finally {
        await close();
      }
    },
    180_000,
  );

  it('takes no yield at all for an uncontended write', async () => {
    const { db, driver, close } = await freshState();
    try {
      // A single caller awaiting its operations one after another is never
      // contended, and the specification says so by name: it "gets no bound,
      // by design". Ten sequential writes, and the connection is never handed
      // over with anybody queued behind it.
      for (let i = 0; i < 10; i += 1) {
        await db.insertInto('registrations').values(row(i)).execute();
      }
      expect(driver.yields).toBe(0);

      for (let i = 10; i < 20; i += 1) {
        await db.transaction().execute(async (tx) => {
          await tx.insertInto('registrations').values(row(i)).execute();
        });
      }
      expect(driver.yields).toBe(0);
    } finally {
      await close();
    }
  }, 30_000);

  it('orders the writes of concurrent asynchronous callers', async () => {
    const { db, close } = await freshState();
    try {
      // Issued in order by callers that never await each other. The mutex is
      // the only thing that makes them land in order, which is the guarantee
      // the single-writer rule used to give (ruling `01M21P31YA`).
      const issued = Array.from({ length: 120 }, (_, i) => i);
      await Promise.all(
        issued.map((i) =>
          db
            .insertInto('registrations')
            .values({ ...row(i), display_name: `n-${i}` })
            .execute(),
        ),
      );
      const stored = await db
        .selectFrom('registrations')
        .select(['id', 'display_name'])
        .orderBy('rowid' as never)
        .execute();
      expect(stored.map((r) => r.display_name)).toEqual(issued.map((i) => `n-${i}`));
    } finally {
      await close();
    }
  }, 60_000);

  it('refuses to stream', async () => {
    const { db, driver, close } = await freshState();
    try {
      expect(driver).toBeInstanceOf(BunSqliteDriver);
      await expect(async () => {
        for await (const _ of db.selectFrom('registrations').selectAll().stream()) {
          /* unreachable */
        }
      }).rejects.toThrow(/does not support streaming/);
    } finally {
      await close();
    }
  }, 30_000);
});
