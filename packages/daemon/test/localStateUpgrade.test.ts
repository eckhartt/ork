import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_LOCAL_STATE_UNAVAILABLE,
  OrkError,
  localStatePath,
  migrationDirPath,
  migrationsRoot,
} from '@ork/core';
import { Kysely } from 'kysely';
import {
  BASE_LADDER,
  LADDER,
  LEDGER_TABLE,
  applyLadder,
  type Ladder,
  ladderUpTo,
  ladderWith,
} from '../src/state/ladder.js';
import { BunSqliteDialect, BunSqliteDriver } from '../src/state/driver.js';
import { SCHEMA_TABLES, type LocalStateSchema } from '../src/state/schema.js';
import { LocalStateHeldError } from '../src/state/errors.js';
import { openLocalState, type OpenedLocalState } from '../src/state/open.js';
import { readRecords, writeRecord, type LocalStateRecord } from '../src/state/record.js';
import { backupPath, hashFile } from '../src/state/upgrade.js';

/**
 * The schema-only upgrade: a home whose local state was written by an older
 * build, brought to this build's ladder, under maintenance, behind a verified
 * backup — and an interrupted one finished by the next start.
 *
 * These run in process against `openLocalState`, which is the same code the
 * elected daemon runs before admission. What a spawned daemon adds is the
 * service state and the crash, and `localStateCrash.test.ts` and
 * `localStateService.test.ts` cover those.
 *
 * **Why a synthetic ladder.** This build ships one step, so the only shorter
 * ledger it can express on its own is the empty one — and the empty ledger
 * cannot carry the rows the upgrade has to preserve, because the tables that
 * hold them are what the missing step builds. `ladderWith` appends synthetic
 * steps through the same seam a spawned daemon reads from
 * `ORK_LOCAL_STATE_TEST_STEPS`, so a home can genuinely sit at
 * `0001_repository_registrations` with registrations in it while the build
 * knows a second step. The empty-ledger case is proven against the real
 * ladder, beside it.
 *
 * Every home is an isolated temp directory. Nothing here touches `~/.ork`.
 */

const STEP_TWO = '0007_probe';
const FULL: Ladder = ladderWith([STEP_TWO]);
const OLD: Ladder = ladderUpTo(FULL, 1);

let box: string;
let n = 0;

async function freshHome(name: string): Promise<string> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true });
  return home;
}

async function opened<T>(home: string, ladder: Ladder | undefined, use: (o: OpenedLocalState) => Promise<T> | T): Promise<T> {
  const o = await openLocalState({ home, ladder });
  try {
    return await use(o);
  } finally {
    await o.db.destroy();
    o.handle.close();
  }
}

/** Two registrations and a table nothing in the ladder knows about. */
async function seed(home: string, ladder: Ladder): Promise<void> {
  await opened(home, ladder, async (o) => {
    for (const id of ['reg-a', 'reg-b']) {
      await o.db
        .insertInto('registrations')
        .values({
          id,
          common_dir: `/repos/${id}/.git`,
          fingerprint_device: '16777232',
          fingerprint_inode: id === 'reg-a' ? '111' : '222',
          fingerprint_birth: '2026-01-01T00:00:00.000Z',
          last_checkout: `/repos/${id}`,
          display_name: id,
          last_opened_at: `2026-01-0${id === 'reg-a' ? '1' : '2'}T00:00:00.000Z`,
          availability: 'available',
          import_phase: null,
        })
        .execute();
    }
    // Rows no step of this ladder will ever look at: the upgrade must leave
    // them exactly where it found them, not merely leave the tables it knows.
    o.handle.exec('create table keepsakes (k text primary key, v text)');
    o.handle.query('insert into keepsakes (k, v) values (?, ?)').run('claim', 'still mine');
    o.handle.query('insert into keepsakes (k, v) values (?, ?)').run('tether', 'still here');
    // Big enough that a chunked backup copy really has more than one chunk.
    o.handle.exec('create table ballast (i integer primary key, blob text)');
    const insert = o.handle.query('insert into ballast (i, blob) values (?, ?)');
    for (let i = 0; i < 400; i += 1) insert.run(i, 'x'.repeat(512));
  });
}

/** Everything in the database a test cares about surviving. */
function contents(home: string): Record<string, unknown[]> {
  const db = new Database(localStatePath(home), { readwrite: true, create: false });
  try {
    const tables = db
      .query<{ name: string }, []>("select name from sqlite_master where type = 'table' order by name")
      .all()
      .map((r) => r.name)
      .filter((name) => !name.startsWith('ork_schema_ledger'));
    const found: Record<string, unknown[]> = {};
    for (const table of tables) {
      found[table] = db.query(`select * from "${table.replaceAll('"', '""')}" order by rowid`).all();
    }
    return found;
  } finally {
    db.close();
  }
}

function ledgerOf(home: string): string[] {
  const db = new Database(localStatePath(home), { readwrite: true, create: false });
  try {
    return db
      .query<{ name: string }, []>(`select name from ${LEDGER_TABLE} order by timestamp, name`)
      .all()
      .map((r) => r.name);
  } finally {
    db.close();
  }
}

/** Every record under a home, oldest migration first. */
function records(home: string): LocalStateRecord[] {
  return readRecords(home)
    .map((r) => r.record)
    .sort((a, b) => a.migration.localeCompare(b.migration));
}

function upgradeRecords(home: string): LocalStateRecord[] {
  return records(home).filter((r) => r.kind === 'upgrade');
}

/** A database with a ledger table and the named rows, and nothing else. */
function craftLedger(path: string, names: readonly string[]): void {
  const db = new Database(path, { create: true });
  try {
    db.exec(
      `create table ${LEDGER_TABLE} (name varchar(255) not null primary key, timestamp varchar(255) not null)`,
    );
    names.forEach((name, i) => {
      db.query(`insert into ${LEDGER_TABLE} (name, timestamp) values (?, ?)`).run(
        name,
        `2026-01-0${i + 1}T00:00:00.000Z`,
      );
    });
  } finally {
    db.close();
  }
}

/**
 * Reproduce, on disk, exactly what a crash at a given phase leaves behind: the
 * live database at `live`, a backup copy of the pre-upgrade file, and an
 * unfinished record naming both.
 */
function interrupt(
  home: string,
  phase: LocalStateRecord['phase'],
  opts: { source: readonly string[]; target: readonly string[]; withBackup: boolean; hash?: string },
): LocalStateRecord {
  const migration = `m-${phase}`;
  const record: LocalStateRecord = {
    ork: 'local-state',
    version: 1,
    kind: 'upgrade',
    migration,
    source: [...opts.source],
    target: [...opts.target],
    phase,
    error: null,
    temp: null,
    completedAt: null,
    backup: null,
  };
  if (opts.withBackup) {
    const to = backupPath(home, migration);
    writeRecord(home, record); // creates the migration directory
    const bytes = readFileSync(localStatePath(home));
    writeFileSync(to, bytes, { mode: 0o600 });
    record.backup = { file: 'state.sqlite3.backup', hash: opts.hash ?? hashFile(to) };
  }
  writeRecord(home, record);
  return record;
}

/**
 * Do by hand exactly what a probe step's migration does: build its table and
 * record it in the ledger. This is how the state a crash *after* a step leaves
 * is reproduced without running the upgrade that would also finish it.
 */
/**
 * Every step the ladder is still missing, applied and recorded — the state a
 * process that died *after* its last step committed leaves behind.
 *
 * Through the real migrator rather than by hand-writing a ledger row, so the
 * tables are the ones the steps actually build: the point of the fixture is
 * that the ladder is genuinely finished and only the record is behind.
 */
async function applyRestByHand(home: string, ladder: Ladder): Promise<void> {
  const handle = new Database(localStatePath(home), { readwrite: true, create: false });
  const db = new Kysely<LocalStateSchema>({
    dialect: new BunSqliteDialect(new BunSqliteDriver(handle)),
  });
  try {
    await applyLadder(db, ladder);
  } finally {
    await db.destroy();
    handle.close();
  }
}

async function refusal(home: string, ladder?: Ladder): Promise<OrkError> {
  const before = snapshotFiles(home);
  try {
    const o = await openLocalState({ home, ladder });
    await o.db.destroy();
    o.handle.close();
    throw new Error('local state opened where it should have refused');
  } catch (err) {
    expect(err, `refused with ${(err as Error).message}`).toBeInstanceOf(OrkError);
    expect(snapshotFiles(home), 'every file must be preserved, byte for byte').toEqual(before);
    return err as OrkError;
  }
}

/** Every database and backup under a home, by content hash. */
function snapshotFiles(home: string): Record<string, string> {
  const seen: Record<string, string> = {};
  const add = (dir: string, prefix: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        add(join(dir, entry.name), `${prefix}${entry.name}/`);
        continue;
      }
      // Main files and backups only: the `-wal` and `-shm` sidecars are
      // rebuilt by any reader and say nothing about content being preserved.
      if (!entry.name.includes('sqlite3')) continue;
      if (entry.name.endsWith('-wal') || entry.name.endsWith('-shm')) continue;
      seen[prefix + entry.name] = createHash('sha256')
        .update(readFileSync(join(dir, entry.name)))
        .digest('hex');
    }
  };
  add(home, '');
  add(migrationsRoot(home), 'migrations/');
  return seen;
}

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-ls-upgrade-'));
}, 30_000);

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe('a database at a shorter ledger is upgraded, behind a verified backup', () => {
  it('backs the file up under a migration-ID directory, applies the missing step and reaches the ladder', async () => {
    const home = await freshHome('shorter');
    await seed(home, OLD);
    expect(ledgerOf(home)).toEqual([...OLD.names]);
    const before = contents(home);

    const result = await openLocalState({ home, ladder: FULL });
    try {
      expect(result.initialized, 'an upgrade is whole-home work').toBe(true);
      expect(result.ledger).toEqual([...FULL.names]);
    } finally {
      await result.db.destroy();
      result.handle.close();
    }

    // One upgrade record, complete, with the source it started from and the
    // target it was started for — both immutable for its life.
    const upgrades = upgradeRecords(home);
    expect(upgrades).toHaveLength(1);
    const record = upgrades[0]!;
    expect(record.phase).toBe('complete');
    expect(record.completedAt).not.toBeNull();
    expect(record.error).toBeNull();
    expect(record.source).toEqual([...OLD.names]);
    expect(record.target).toEqual([...FULL.names]);
    expect(record.temp, 'an upgrade works in place, behind a backup').toBeNull();

    // The backup is a real file in the migration-ID directory, under Ork home
    // and outside `versions/`, and it hashes to what the record recorded.
    expect(record.backup).not.toBeNull();
    const backup = join(migrationDirPath(home, record.migration), record.backup!.file);
    expect(existsSync(backup)).toBe(true);
    expect(hashFile(backup)).toBe(record.backup!.hash);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(backup.includes(`${home}/migrations/${record.migration}/`)).toBe(true);
    expect(backup.includes('/versions/')).toBe(false);

    // And it is the database as it was *before* the step ran: the old ledger,
    // and the rows that were in it.
    const saved = new Database(backup, { readwrite: true, create: false });
    try {
      expect(
        saved
          .query<{ name: string }, []>(`select name from ${LEDGER_TABLE} order by timestamp`)
          .all()
          .map((r) => r.name),
        'the backup is of the pre-upgrade database',
      ).toEqual([...OLD.names]);
      expect(saved.query('select * from registrations order by rowid').all()).toEqual(
        before.registrations,
      );
    } finally {
      saved.close();
    }

    // The step really ran: its table is there, beside everything that was.
    const after = contents(home);
    expect(Object.keys(after)).toContain(STEP_TWO);
    expect(after.registrations, 'existing registrations survive').toEqual(before.registrations);
    expect(after.keepsakes, 'rows no ladder step knows about survive').toEqual(before.keepsakes);
    expect(after.ballast).toEqual(before.ballast);
  }, 60_000);

  it('takes the empty ledger down the same path, against the real ladder', async () => {
    const home = await freshHome('empty-ledger');
    craftLedger(localStatePath(home), []);

    await opened(home, undefined, (o) => {
      expect(o.initialized).toBe(true);
      expect(o.ledger).toEqual([...LADDER]);
    });

    const upgrades = upgradeRecords(home);
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.source, 'the empty ledger is the source it started from').toEqual([]);
    expect(upgrades[0]!.target).toEqual([...BASE_LADDER.names]);
    expect(upgrades[0]!.completedAt).not.toBeNull();
    expect(existsSync(join(migrationDirPath(home, upgrades[0]!.migration), 'state.sqlite3.backup'))).toBe(
      true,
    );
    // The step this build ships really built its table.
    expect(Object.keys(contents(home))).toContain('registrations');
  }, 60_000);

  it('opens the upgraded home again without upgrading anything a second time', async () => {
    const home = await freshHome('idempotent');
    await seed(home, OLD);
    await opened(home, FULL, (o) => expect(o.initialized).toBe(true));
    const before = snapshotFiles(home);

    await opened(home, FULL, (o) => {
      expect(o.initialized, 'a current ledger is not whole-home work').toBe(false);
      expect(o.ledger).toEqual([...FULL.names]);
    });
    expect(upgradeRecords(home)).toHaveLength(1);
    expect(snapshotFiles(home)).toEqual(before);
  }, 60_000);

  it('converts no graph, clears no claim or tether, and reseeds no preference', async () => {
    // The path "touches only the local-state file". A home with a Git-shaped
    // neighbourhood and legacy documents beside its database must come out of
    // an upgrade with every one of them byte-identical.
    const home = await freshHome('touches-nothing');
    await seed(home, OLD);
    const bystanders: Record<string, string> = {
      'layout/main.json': '{"terminalWidth":900,"nodePanelWidth":500}\n',
      'tethers.json': '{"session-1":{"node":"01ABC"}}\n',
      'claims.json': '{"01ABC":"somebody"}\n',
      'versions/keep-me.txt': 'a versioned artifact\n',
    };
    for (const [rel, text] of Object.entries(bystanders)) {
      await mkdir(join(home, rel, '..'), { recursive: true });
      writeFileSync(join(home, rel), text);
    }
    const keepsakesBefore = contents(home).keepsakes;

    await opened(home, FULL, (o) => expect(o.ledger).toEqual([...FULL.names]));

    for (const [rel, text] of Object.entries(bystanders)) {
      expect(readFileSync(join(home, rel), 'utf8'), `${rel} must be untouched`).toBe(text);
    }
    // Nothing was imported into the database either: the tables are the
    // ladder's, plus the one this test put there, and no more.
    const after = contents(home);
    expect(Object.keys(after).sort()).toEqual(
      [...SCHEMA_TABLES, 'ballast', 'keepsakes', STEP_TWO].sort(),
    );
    expect(after.keepsakes).toEqual(keepsakesBefore);
    expect(after[STEP_TWO], 'the new step seeds nothing').toEqual([]);
  }, 60_000);
});

describe('an interrupted upgrade resumes at the phase its record records', () => {
  it('discards a partial copy and backs up again from backing-up', async () => {
    const home = await freshHome('resume-backing-up');
    await seed(home, OLD);
    const before = contents(home);
    const record = interrupt(home, 'backing-up', {
      source: OLD.names,
      target: FULL.names,
      withBackup: false,
    });
    // The partial copy a crash mid-copy leaves: real bytes, not the whole file.
    const partial = backupPath(home, record.migration);
    writeFileSync(partial, readFileSync(localStatePath(home)).subarray(0, 4096));

    await opened(home, FULL, (o) => expect(o.ledger).toEqual([...FULL.names]));

    const finished = upgradeRecords(home).find((r) => r.migration === record.migration)!;
    expect(finished.completedAt).not.toBeNull();
    expect(finished.backup).not.toBeNull();
    // Backed up again: the file is the whole database now, and it hashes to
    // what the finished record says.
    expect(hashFile(partial)).toBe(finished.backup!.hash);
    expect(statSync(partial).size).toBeGreaterThan(4096);
    expect(contents(home).registrations).toEqual(before.registrations);
  }, 60_000);

  it('applies only what is missing from applying, without repeating an applied step', async () => {
    const home = await freshHome('resume-applying');
    await seed(home, OLD);
    interrupt(home, 'applying', { source: OLD.names, target: FULL.names, withBackup: true });

    await opened(home, FULL, (o) => expect(o.ledger).toEqual([...FULL.names]));
    expect(Object.keys(contents(home))).toContain(STEP_TWO);
  }, 60_000);

  it.each(['applied', 'verified'] as const)(
    'finishes verification from %s without re-applying the last step',
    async (phase) => {
      const home = await freshHome(`resume-${phase}`);
      await seed(home, OLD);
      // The backup is of the pre-upgrade file, as the real run took it...
      const record = interrupt(home, phase, {
        source: OLD.names,
        target: FULL.names,
        withBackup: true,
      });
      // ...and then the last step had already committed when the process died.
      await applyRestByHand(home, FULL);
      expect(ledgerOf(home)).toEqual([...FULL.names]);

      // Re-running that step would fail on its own table, so reaching the
      // ladder at all is the proof that nothing was applied twice.
      await opened(home, FULL, (o) => expect(o.ledger).toEqual([...FULL.names]));

      const finished = upgradeRecords(home).find((r) => r.migration === record.migration)!;
      expect(finished.phase).toBe('complete');
      expect(finished.completedAt).not.toBeNull();
      expect(finished.error).toBeNull();
    },
    60_000,
  );

  it('finishes a compatible record to its own target, then upgrades again for a longer ladder', async () => {
    // "A compatible record is finished to its recorded target first; if this
    // build's ladder then extends beyond it, that is classified afterwards as
    // a separate schema-only upgrade with its own record."
    const home = await freshHome('two-records');
    craftLedger(localStatePath(home), []);
    interrupt(home, 'backing-up', { source: [], target: OLD.names, withBackup: false });

    await opened(home, FULL, (o) => expect(o.ledger).toEqual([...FULL.names]));

    const upgrades = upgradeRecords(home);
    expect(upgrades, 'one record per upgrade, never one record for two').toHaveLength(2);
    const first = upgrades.find((r) => r.target.length === OLD.names.length)!;
    const second = upgrades.find((r) => r.target.length === FULL.names.length)!;
    expect(first.source).toEqual([]);
    expect(first.target).toEqual([...OLD.names]);
    expect(first.completedAt).not.toBeNull();
    // The second started from where the first finished.
    expect(second.source).toEqual([...OLD.names]);
    expect(second.target).toEqual([...FULL.names]);
    expect(second.completedAt).not.toBeNull();
    expect(second.migration).not.toBe(first.migration);
    // Two migration directories, two backups, neither overwritten.
    expect(existsSync(backupPath(home, first.migration))).toBe(true);
    expect(existsSync(backupPath(home, second.migration))).toBe(true);
  }, 60_000);
});

describe('an upgrade that cannot be resumed refuses, and preserves every file', () => {
  it('refuses a live ledger that is not a progress state of the record', async () => {
    const home = await freshHome('not-progress');
    await seed(home, OLD);
    // A record whose source is a ledger the live file is *behind*: the live
    // ledger does not extend it, so this migration cannot have produced it.
    interrupt(home, 'applying', { source: FULL.names, target: FULL.names, withBackup: true });

    const err = await refusal(home, FULL);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/not a progress state of the local-state record/);
    // A validity check, not a failed migration: it is reached before
    // maintenance is entered and before anything is written, so the record is
    // left exactly as it was found.
    expect(err).not.toBeInstanceOf(LocalStateHeldError);
    expect(readRecords(home).find((r) => r.record.migration === 'm-applying')!.record.error).toBeNull();
  }, 60_000);

  it('refuses a record whose target is not a prefix of this build\'s ladder', async () => {
    const home = await freshHome('forward-only');
    await seed(home, OLD);
    interrupt(home, 'applying', {
      source: OLD.names,
      target: [...OLD.names, '0002_from_another_build'],
      withBackup: true,
    });
    const err = await refusal(home, FULL);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/is not a prefix of this build's ladder/);
  }, 60_000);

  it('stays in maintenance when the backup no longer matches its recorded hash', async () => {
    const home = await freshHome('hash-mismatch');
    await seed(home, OLD);
    const record = interrupt(home, 'applying', {
      source: OLD.names,
      target: FULL.names,
      withBackup: true,
      hash: 'f'.repeat(64),
    });

    const err = await refusal(home, FULL);
    expect(err).toBeInstanceOf(LocalStateHeldError);
    expect(err.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(err.message).toMatch(/stays in maintenance/);
    expect((err as LocalStateHeldError).hold.phase).toBe('applying');
    expect((err as LocalStateHeldError).hold.kind).toBe('upgrade');
    expect((err as LocalStateHeldError).hold.error).toMatch(/no longer matches the hash/);

    // And it stays there across restarts: the second start reads the error the
    // first wrote into the record and holds again rather than trying it again.
    const again = await refusal(home, FULL);
    expect(again).toBeInstanceOf(LocalStateHeldError);
    expect((again as LocalStateHeldError).hold.migration).toBe(record.migration);
    expect((again as LocalStateHeldError).hold.error).toMatch(/no longer matches the hash/);
    expect(readRecords(home).find((r) => r.record.migration === record.migration)!.record.error).toMatch(
      /no longer matches the hash/,
    );
  }, 60_000);

  it('stays in maintenance when a ladder step fails, with the backup already taken', async () => {
    const home = await freshHome('failed-step');
    await seed(home, OLD);
    const before = contents(home);
    // A step that cannot apply: its table is already there, put by something
    // that is not the ladder.
    await opened(home, OLD, (o) => {
      o.handle.exec(`create table "${STEP_TWO}" (id text primary key)`);
    });

    let held: LocalStateHeldError | null = null;
    try {
      const o = await openLocalState({ home, ladder: FULL });
      await o.db.destroy();
      o.handle.close();
    } catch (err) {
      held = err as LocalStateHeldError;
    }
    expect(held, 'a failed step holds this home in maintenance').toBeInstanceOf(LocalStateHeldError);
    expect(held!.code).toBe(ORK_LOCAL_STATE_UNAVAILABLE);
    expect(held!.hold.kind).toBe('upgrade');
    expect(held!.hold.error).toMatch(/did not apply|already exists/);

    // "only now may the first step run": the backup was taken before the step
    // that failed, so the recovery set is there and intact.
    const record = upgradeRecords(home)[0]!;
    expect(record.backup).not.toBeNull();
    const backup = backupPath(home, record.migration);
    expect(hashFile(backup)).toBe(record.backup!.hash);
    expect(record.error, 'the reason is durable in the record').toMatch(/did not apply|already exists/);
    expect(record.completedAt, 'a failed record is still unfinished').toBeNull();

    // Nothing was lost, and a restart holds rather than retrying.
    expect(contents(home).registrations).toEqual(before.registrations);
    expect(contents(home).keepsakes).toEqual(before.keepsakes);
    const again = await refusal(home, FULL);
    expect(again).toBeInstanceOf(LocalStateHeldError);
    expect((again as LocalStateHeldError).hold.phase).toBe(record.phase);
  }, 60_000);
});
