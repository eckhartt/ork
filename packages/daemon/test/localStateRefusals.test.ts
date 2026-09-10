import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LOCAL_STATE_FILE,
  ORK_LOCAL_STATE_UNAVAILABLE,
  ORK_SQLITE_SCHEMA_UNSUPPORTED,
  OrkError,
  localStatePath,
} from '@ork/core';
import { LADDER, LEDGER_TABLE } from '../src/state/ladder.js';
import { classifyLedger } from '../src/state/ledger.js';
import { openLocalState, tempName } from '../src/state/open.js';
import { writeRecord, type LocalStateRecord } from '../src/state/record.js';

/**
 * The refusal matrix: every row of decision 6's classification table that says
 * no, and the two rules that hold across all of them — the file is never
 * initialized over, and every file is preserved.
 *
 * These run in process against `openLocalState`, which is the same code the
 * elected daemon runs before admission. What a spawned daemon adds is the
 * startup-failure marker and the exit, and `localStateService.test.ts` covers
 * that; what it would not add is any more evidence about the classification
 * itself.
 *
 * Every home is an isolated temp directory. Nothing here touches `~/.ork`.
 */

let box: string;
let n = 0;

async function freshHome(name: string): Promise<string> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true });
  return home;
}

/** Every database file under a home, by content hash. */
function databases(home: string): Record<string, string> {
  const seen: Record<string, string> = {};
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.includes('sqlite3')) continue;
    seen[entry.name] = createHash('sha256').update(readFileSync(join(home, entry.name))).digest('hex');
  }
  return seen;
}

/** Build a database at `path` by hand, the way a foreign writer would. */
function craft(path: string, build: (db: Database) => void): void {
  const db = new Database(path, { create: true });
  try {
    build(db);
  } finally {
    db.close();
  }
}

/** A ledger table shaped exactly as the migrator's, with the given rows. */
function withLedger(db: Database, rows: { name: string; timestamp: string }[]): void {
  db.exec(`create table ${LEDGER_TABLE} (name varchar(255) not null primary key, timestamp varchar(255) not null)`);
  for (const row of rows) {
    db.query(`insert into ${LEDGER_TABLE} (name, timestamp) values (?, ?)`).run(row.name, row.timestamp);
  }
}

async function refusal(home: string): Promise<OrkError> {
  const before = databases(home);
  try {
    const opened = await openLocalState({ home });
    await opened.db.destroy();
    opened.handle.close();
    throw new Error('local state opened where it should have refused');
  } catch (err) {
    expect(err, `refused with ${(err as Error).message}`).toBeInstanceOf(OrkError);
    // The rule that outranks every message: nothing was initialized over, and
    // nothing was rewritten to find out.
    expect(databases(home), 'every file must be preserved, byte for byte').toEqual(before);
    return err as OrkError;
  }
}

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-ls-refuse-'));
}, 30_000);

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe('a home holding something this build does not recognize refuses', () => {
  it('refuses a file that is not a database at all, and never writes over it', async () => {
    const home = await freshHome('foreign-text');
    writeFileSync(localStatePath(home), 'this is somebody else’s file\n');
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/could not be read as a database/);
    expect(readFileSync(localStatePath(home), 'utf8')).toBe('this is somebody else’s file\n');
  });

  it('refuses a database with no ledger table', async () => {
    const home = await freshHome('no-ledger');
    craft(localStatePath(home), (db) => {
      db.exec('create table somebody_elses (a text)');
    });
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/no schema ledger/);
    expect(err.message).toMatch(/somebody_elses/);
  });

  it('refuses application tables without a ledger, naming them', async () => {
    const home = await freshHome('app-no-ledger');
    craft(localStatePath(home), (db) => {
      db.exec('create table registrations (id text primary key)');
    });
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/application tables \(registrations\)/);
  });

  it('refuses an empty file, which holds no ledger and no tables at all', async () => {
    const home = await freshHome('empty');
    writeFileSync(localStatePath(home), '');
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/no schema ledger and no tables at all/);
  });

  it('refuses a malformed ledger table', async () => {
    const home = await freshHome('malformed-ledger');
    craft(localStatePath(home), (db) => {
      db.exec(`create table ${LEDGER_TABLE} (step text, applied_at text, extra text)`);
    });
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/malformed schema ledger/);
    expect(err.message).toMatch(/rather than name, timestamp/);
  });

  it('refuses a ledger whose rows the migrator would order differently', async () => {
    const home = await freshHome('out-of-order');
    craft(localStatePath(home), (db) => {
      // Executed later, but sorts first: the migrator orders by name, so this
      // ledger is not a record of an ordered execution.
      withLedger(db, [
        { name: LADDER[0]!, timestamp: '2026-01-01T00:00:00.000Z' },
        { name: '0000_before_everything', timestamp: '2026-01-02T00:00:00.000Z' },
      ]);
    });
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/corrupt schema ledger/);
    expect(err.message).toMatch(/the migrator orders them as/);
  });

  it('refuses a ledger holding a step this build does not know', async () => {
    const home = await freshHome('newer');
    craft(localStatePath(home), (db) => {
      withLedger(db, [
        { name: LADDER[0]!, timestamp: '2026-01-01T00:00:00.000Z' },
        { name: '9999_from_a_later_build', timestamp: '2026-01-02T00:00:00.000Z' },
      ]);
    });
    const err = await refusal(home);
    expect(err.code).toBe(ORK_SQLITE_SCHEMA_UNSUPPORTED);
    expect(err.message).toMatch(/9999_from_a_later_build/);
    expect(err.message).toMatch(/written by a later ork/);
  });

  // A strict prefix — the empty ledger included — is *not* a refusal any
  // more: it is the schema-only upgrade, and `localStateUpgrade.test.ts` is
  // where it is proven. What is still refused here is everything around it.
});

describe('the ledger classifier reads a sequence as a sequence', () => {
  // A hole and a known step out of ladder order need a ladder with more than
  // one step to express, and this build ships one. `classifyLedger` is the
  // function admission reaches its verdict with, and the mapping from each
  // verdict to its code is proven end to end above — an `invalid` verdict by
  // the out-of-order refusal, `unsupported` by the later-build refusal.
  const ladder = ['0001_one', '0002_two', '0003_three'];
  const at = (name: string, i: number) => ({ name, timestamp: `2026-01-0${i + 1}T00:00:00.000Z` });

  it('accepts the ladder in order', () => {
    expect(classifyLedger(ladder.map(at), ladder)).toEqual({ kind: 'current' });
  });

  it('calls a hole corrupt, even when every name it holds is known', () => {
    const verdict = classifyLedger([at('0001_one', 0), at('0003_three', 1)], ladder);
    expect(verdict.kind).toBe('invalid');
    expect((verdict as { reason: string }).reason).toMatch(/not this build's ladder in order/);
  });

  it('calls a known step out of ladder order corrupt', () => {
    const verdict = classifyLedger(
      [
        { name: '0002_two', timestamp: '2026-01-01T00:00:00.000Z' },
        { name: '0001_one', timestamp: '2026-01-02T00:00:00.000Z' },
      ],
      ladder,
    );
    expect(verdict.kind).toBe('invalid');
  });

  it('calls a short ledger a strict prefix, and names what is missing', () => {
    expect(classifyLedger([at('0001_one', 0)], ladder)).toEqual({
      kind: 'prefix',
      missing: ['0002_two', '0003_three'],
    });
    expect(classifyLedger([], ladder)).toEqual({ kind: 'prefix', missing: ladder });
  });

  it('calls an unknown name unsupported', () => {
    const verdict = classifyLedger([at('0001_one', 0), at('0002_two', 1), at('0009_later', 2)], ladder);
    expect(verdict).toEqual({ kind: 'unsupported', unknown: ['0009_later'] });
  });
});

describe('an unfinished local-state record is consulted before anything else', () => {
  const base = (over: Partial<LocalStateRecord>): LocalStateRecord => ({
    ork: 'local-state',
    version: 1,
    kind: 'fresh',
    migration: 'm-1',
    source: [],
    target: [...LADDER],
    phase: 'building',
    error: null,
    temp: tempName('m-1'),
    completedAt: null,
    backup: null,
    ...over,
  });

  it('refuses two unfinished records rather than guessing which is live', async () => {
    const home = await freshHome('two-records');
    writeRecord(home, base({ migration: 'm-1', temp: tempName('m-1') }));
    writeRecord(home, base({ migration: 'm-2', temp: tempName('m-2') }));
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/2 unfinished local-state records/);
  });

  it('refuses a record whose target is not a prefix of this build\'s ladder', async () => {
    const home = await freshHome('forward-only');
    writeRecord(home, base({ target: ['0001_something_else'] }));
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/is not a prefix of this build's ladder/);
  });

  it('refuses a malformed record rather than reading past it', async () => {
    const home = await freshHome('malformed-record');
    writeRecord(home, base({}));
    const path = join(home, 'migrations', 'm-1', 'local-state.json');
    writeFileSync(path, '{"ork":"local-state","version":1,"kind":"fresh"}');
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/is malformed/);
  });

  it('refuses a live file under a building record: the rename only happens in publishing', async () => {
    const home = await freshHome('building-live');
    writeRecord(home, base({ phase: 'building' }));
    craft(localStatePath(home), (db) => withLedger(db, [{ name: LADDER[0]!, timestamp: 't' }]));
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/still says building/);
    expect(err.message).toMatch(/foreign state, not a crash/);
    expect(existsSync(localStatePath(home))).toBe(true);
  });

  it('refuses both files under a publishing record', async () => {
    const home = await freshHome('publishing-both');
    const record = base({ phase: 'publishing' });
    writeRecord(home, record);
    craft(localStatePath(home), (db) => withLedger(db, [{ name: LADDER[0]!, timestamp: 't' }]));
    craft(join(home, record.temp!), (db) => withLedger(db, [{ name: LADDER[0]!, timestamp: 't' }]));
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/both .* are present/);
    expect(existsSync(localStatePath(home))).toBe(true);
    expect(existsSync(join(home, record.temp!))).toBe(true);
  });

  it('refuses neither file under a publishing record', async () => {
    const home = await freshHome('publishing-neither');
    writeRecord(home, base({ phase: 'publishing' }));
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/neither .* is present/);
    expect(existsSync(localStatePath(home))).toBe(false);
  });

  it('refuses a complete record with no live file', async () => {
    const home = await freshHome('complete-missing');
    writeRecord(home, base({ phase: 'complete' }));
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/says complete and .* is not there/);
  });

  it('refuses an unfinished upgrade record with no database to upgrade', async () => {
    const home = await freshHome('upgrade-no-file');
    writeRecord(home, {
      ...base({}),
      kind: 'upgrade',
      phase: 'applying',
      temp: null,
      backup: { file: 'state.sqlite3.backup', hash: 'deadbeef' },
    });
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/is a schema-only upgrade and .* is not there/);
  });

  it('refuses an unfinished record that already failed, rather than trying it again', async () => {
    // "a *failed* step of either still stays here" — in maintenance, across
    // restarts, until explicit recovery. A crash writes nothing on its way
    // out, so an error in the record is what says this one did not crash.
    const home = await freshHome('failed-record');
    writeRecord(home, base({ phase: 'building', error: 'disk on fire' }));
    const err = await refusal(home);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/stays in maintenance/);
    expect(err.message).toMatch(/disk on fire/);
    expect(err.message).toMatch(/building/);
  });

  it('does not consider the file at all while a record is unfinished', async () => {
    // A perfectly good database, and a record that says a migration is in
    // flight: the record wins, because "resume or refuse per that record's
    // phase, before any other row is considered".
    const home = await freshHome('record-outranks-file');
    const opened = await openLocalState({ home });
    await opened.db.destroy();
    opened.handle.close();
    expect(existsSync(localStatePath(home))).toBe(true);
    writeRecord(home, base({ migration: 'later', temp: tempName('later'), phase: 'building' }));
    const err = await refusal(home);
    expect(err.message).toMatch(/still says building/);
  });
});

describe('a fresh home', () => {
  it('builds, publishes and verifies, leaving one database and a complete record', async () => {
    const home = await freshHome('fresh');
    const opened = await openLocalState({ home });
    try {
      expect(opened.initialized).toBe(true);
      expect(opened.ledger).toEqual([...LADDER]);
      expect(existsSync(localStatePath(home))).toBe(true);
      // The temporary file is gone: it was renamed, not copied.
      const leftovers = readdirSync(home).filter((f) => f.startsWith(`${LOCAL_STATE_FILE}.`));
      expect(leftovers.filter((f) => f.endsWith('.building'))).toEqual([]);
      const records = readdirSync(join(home, 'migrations'));
      expect(records).toHaveLength(1);
      const record = JSON.parse(
        readFileSync(join(home, 'migrations', records[0]!, 'local-state.json'), 'utf8'),
      ) as LocalStateRecord;
      expect(record.kind).toBe('fresh');
      expect(record.phase).toBe('complete');
      expect(record.completedAt).not.toBeNull();
      expect(record.source).toEqual([]);
      expect(record.target).toEqual([...LADDER]);

      // "Enforce owner-only directories and files": this database holds every
      // repository this user has open, and `bun:sqlite` would otherwise leave
      // it at the process umask.
      for (const suffix of ['', '-wal', '-shm']) {
        const path = localStatePath(home) + suffix;
        if (!existsSync(path)) continue;
        expect(statSync(path).mode & 0o777, `${path} must be owner-only`).toBe(0o600);
      }
    } finally {
      await opened.db.destroy();
      opened.handle.close();
    }
  }, 30_000);

  it('opens an already-current home without initializing anything again', async () => {
    const home = await freshHome('again');
    const first = await openLocalState({ home });
    await first.db.destroy();
    first.handle.close();
    const before = databases(home);

    const second = await openLocalState({ home });
    try {
      expect(second.initialized).toBe(false);
      expect(second.ledger).toEqual([...LADDER]);
      expect(readdirSync(join(home, 'migrations'))).toHaveLength(1);
      expect(databases(home)).toEqual(before);
    } finally {
      await second.db.destroy();
      second.handle.close();
    }
  }, 30_000);
});
