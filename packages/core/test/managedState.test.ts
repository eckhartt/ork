import { Database } from 'bun:sqlite';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '../src/host.js';
import { newUlid } from '../src/ids.js';
import type { ServerMutationOutcome } from '../src/store.js';
import {
  ENROLLMENT_FILE,
  ORK_ALREADY_INITIALIZED,
  ORK_HOST_STATE_HELD,
  ORK_NOT_INITIALIZED,
  ORK_RECOVERY_REQUIRED,
  ORK_SCHEMA_NEWER,
  ORK_WITNESS_WRITE,
  ProtectedDatabase,
  SERVICE_MIGRATIONS,
  WITNESS_DIR,
  initializeManagedService,
  inspectManagedState,
  parseWitness,
  protectedStateDigest,
  reenrollValidated,
  restoreVerified,
  retain,
  startManagedState,
  type ManagedStateService,
  type Migration,
  type TransactionFaults,
} from '../src/managedState.js';
import { ORK_REPO_HELD, ORK_ADMISSION_CLOSED, ORK_GIT_CONFIG, ORK_MANAGED_ROOT, ORK_SERVICE_HELD } from '../src/supervised.js';
import { OrkError } from '../src/types.js';

/**
 * Managed service state (ticket `01M44WQKHN`, specification `01M44SZ5ZZ` §9):
 * explicit bootstrap, the protected SQLite/witness protocol, restart
 * diagnostics, the controlled-store boundary and controlled maintenance.
 *
 * Real things throughout: real SQLite files in WAL mode, real witness files,
 * real `flock`s, the native runner from this checkout's build, real Git >=
 * 2.42 (`ORK_MANAGED_TEST_GIT`) and a real SIGKILL between the witness and
 * the commit. Fault hooks stand in only where a live failure has no honest
 * trigger (a COMMIT that fails while the process lives on). Without the
 * runner or a modern Git the service-level cases are skipped by name; the
 * protocol cases still run.
 */

const HOST = serviceHostPath();
const LINUX = process.platform === 'linux';
const MODERN_GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const MANAGED_STATE = fileURLToPath(new URL('../src/managedState.ts', import.meta.url));
const SERVICE_READY = LINUX && HOST !== null && MODERN_GIT !== null;

/**
 * A fixture schema beyond the service's own: a no-op operation receipt and a
 * credential that can be revoked — the two records an older copy at an
 * unchanged graph head must not be able to lose. Its restore step leaves no
 * usable credential, as every credential migration's must.
 */
const FIXTURE: Migration = {
  name: '0002-fixture-receipts-credentials',
  sql: `
    create table fixture_receipt (operation_id text primary key, state text not null, changed integer not null, revision text not null) strict;
    create table fixture_credential (credential_id text primary key, tier text not null, revoked_at text) strict;
  `,
  onRestore(db) {
    db.run('delete from fixture_credential');
  },
};
const MIGRATIONS = [...SERVICE_MIGRATIONS, FIXTURE];

let box: string;
let n = 0;
const children: ChildProcess[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-managed-state-'));
});

async function releaseLock(child: ChildProcess, path: string): Promise<void> {
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {
    // Already gone.
  }
  expect(await until(() => lockFree(path))).toBe(true);
}

afterAll(async () => {
  for (const child of children) {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  await rm(box, { recursive: true, force: true });
});

interface Roots {
  home: string;
  hostState: string;
}

function makeRoots(name: string): Roots {
  const base = join(box, `${name}-${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'host-state') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  return roots;
}

function init(roots: Roots, migrations: readonly Migration[] = MIGRATIONS) {
  return initializeManagedService({ ...roots, migrations });
}

async function start(roots: Roots, extra: { migrations?: readonly Migration[]; faults?: TransactionFaults } = {}) {
  return startManagedState({
    ...roots,
    runner: HOST!,
    git: MODERN_GIT!,
    identity: IDENTITY,
    migrations: extra.migrations ?? MIGRATIONS,
    faults: extra.faults,
  });
}

async function startReady(roots: Roots, extra: { faults?: TransactionFaults } = {}): Promise<ManagedStateService> {
  const { diagnosis, service } = await start(roots, extra);
  expect(diagnosis.reasons, JSON.stringify(diagnosis.reasons)).toEqual([]);
  expect(diagnosis.state).toBe('ready');
  return service!;
}

const witnessPath = (roots: Roots): string => join(roots.hostState, WITNESS_DIR, 'service.witness.json');
const dbPath = (roots: Roots): string => join(roots.home, 'service.db');
const readWitnessFile = (roots: Roots) => parseWitness(readFileSync(witnessPath(roots), 'utf8'))!;

/** A second, independent connection's view of the database. */
function independentState(path: string, kind = 'service'): { sequence: number; digest: string; incarnation: string } {
  const db = new Database(path, { readwrite: true, create: false, safeIntegers: true, strict: true });
  try {
    const row = db.query<{ sequence: bigint; incarnation: string }, []>('select sequence, incarnation from ork_database').get()!;
    return { sequence: Number(row.sequence), incarnation: row.incarnation, digest: protectedStateDigest(db, kind) };
  } finally {
    db.close();
  }
}

function rows<T>(path: string, sql: string): T[] {
  const db = new Database(path, { readwrite: true, create: false, strict: true });
  try {
    return db.query<T, []>(sql).all();
  } finally {
    db.close();
  }
}

/** Every file under a root, with its bytes' digest — what "changed nothing" is checked against. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const stats = lstatSync(path);
      if (stats.isDirectory()) walk(path);
      else out[path.slice(root.length)] = stats.isFile() ? Bun.hash(readFileSync(path)).toString(16) : 'other';
    }
  };
  walk(root);
  return out;
}

function expectThrowsCode(fn: () => unknown, code: string): OrkError {
  try {
    fn();
  } catch (err) {
    expect((err as OrkError).code, (err as Error).message).toBe(code);
    return err as OrkError;
  }
  throw new Error(`expected a refusal with ${code}`);
}

async function expectRejectsCode(promise: Promise<unknown>, code: string): Promise<OrkError> {
  try {
    await promise;
  } catch (err) {
    expect((err as OrkError).code, (err as Error).message).toBe(code);
    return err as OrkError;
  }
  throw new Error(`expected a refusal with ${code}`);
}

const insertReceipt = (service: ManagedStateService, id = randomUUID(), revision = 'r') =>
  service.metadata.transact((db) => {
    db.query("insert into fixture_receipt values (?, 'committed', 0, ?)").run(id, revision);
    return id;
  });

function op(operation = 'create') {
  return {
    operationId: randomUUID(),
    operation,
    actorId: 'actor-managed-state-test',
    generation: 'gen',
    requestDigest: `sha256:${randomBytes(32).toString('hex')}`,
  };
}

function committed<T>(outcome: ServerMutationOutcome<T>) {
  if (outcome.outcome !== 'committed') throw new Error(`expected committed, got ${outcome.outcome}`);
  return outcome;
}

/** Plain Git, outside the service — only ever the test standing in for an out-of-band change. */
function outOfBandGit(cwd: string, ...args: string[]): string {
  const result = spawnSync(MODERN_GIT!, ['-c', 'user.name=x', '-c', 'user.email=x@x', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: `${dirname(MODERN_GIT!)}:/usr/bin:/bin`, HOME: box, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

const lockFree = (path: string): boolean => spawnSync('flock', ['-n', path, 'true']).status === 0;

async function until(what: () => boolean, within = 15_000): Promise<boolean> {
  const deadline = Date.now() + within;
  while (Date.now() < deadline) {
    if (what()) return true;
    await new Promise((done) => setTimeout(done, 25));
  }
  return what();
}

/**
 * A process that is not this one holding a lock file: `flock(1)` around a
 * sleep, in its own process group. The sleep inherits the locked description
 * — a survivor in miniature — so releasing means ending the whole group.
 */
async function holdLock(path: string): Promise<ChildProcess> {
  const child = spawn('flock', ['-n', path, 'sleep', '120'], { stdio: 'ignore', detached: true });
  children.push(child);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!lockFree(path)) return child;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`flock(1) never took ${path}`);
}

// ── the protocol, without a service ─────────────────────────────────────

describe('a protected database and its witness', () => {
  function fresh(kind: string, migrations: readonly Migration[], faults?: TransactionFaults) {
    const roots = makeRoots(`db-${kind}`);
    const witnessDir = join(roots.hostState, 'witness');
    mkdirSync(witnessDir, { mode: 0o700 });
    const held = retain(witnessDir, 'dir', 'witness dir');
    const options = { kind, path: join(roots.home, `${kind}.db`), witnessDir: held, migrations, faults };
    return { roots, held, options, db: ProtectedDatabase.create(options) };
  }

  it('creates the ledger, an incarnation at sequence 1, and a witness of exactly that state', () => {
    const { options, db, held } = fresh('service', MIGRATIONS);
    try {
      const w = db.expected;
      expect(w.sequence).toBe(1);
      expect(w.incarnation).toMatch(/^[0-9a-f]{64}$/);
      expect(w.schema).toBe(FIXTURE.name);
      expect(independentState(options.path)).toEqual({ sequence: 1, incarnation: w.incarnation, digest: w.digest });
      const ledger = rows<{ name: string }>(options.path, 'select name from ork_migration_ledger order by position');
      expect(ledger.map((r) => r.name)).toEqual(['0000-protected-database', ...SERVICE_MIGRATIONS.map((m) => m.name), FIXTURE.name]);
      expect(lstatSync(options.path).mode & 0o777).toBe(0o600);
      expect(lstatSync(join(held.path, 'service.witness.json')).mode & 0o777).toBe(0o600);
    } finally {
      db.close();
      held.close();
    }
  });

  it('writes the witness before the commit and acknowledges only after it: an independent reader sees each step', () => {
    let seenAtCommit: { witness: number; database: number } | null = null;
    const faults: TransactionFaults = {};
    const { options, db, held } = fresh('service', MIGRATIONS, faults);
    try {
      faults.beforeCommit = () => {
        seenAtCommit = {
          witness: parseWitness(readFileSync(join(held.path, 'service.witness.json'), 'utf8'))!.sequence,
          database: independentState(options.path).sequence,
        };
      };
      const result = db.transact((tx) => {
        tx.query("insert into fixture_receipt values ('op-1', 'committed', 0, 'r')").run();
        return 'acknowledged';
      });
      // At the commit point the witness was durable at 2, unconfirmed, and the database still at 1.
      expect(seenAtCommit).toEqual({ witness: 2, database: 1 });
      expect(db.expected.committed).toBe(true);
      // On return both agree, and the digest is the independent reader's.
      expect(result).toBe('acknowledged');
      const after = independentState(options.path);
      expect(after.sequence).toBe(2);
      expect(after.digest).toBe(db.expected.digest);
      expect(db.expected.previous).toEqual({ sequence: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    } finally {
      db.close();
      held.close();
    }
  });

  it('the digest is canonical: row order, physical layout and checkpoints do not change it; any logical change does', () => {
    const { options, db, held } = fresh('service', MIGRATIONS);
    try {
      db.transact((tx) => {
        for (const id of ['c', 'a', 'b']) tx.query("insert into fixture_receipt values (?, 'committed', 0, 'r')").run(id);
      });
      const digest = db.expected.digest;
      // VACUUM INTO rewrites every page and row position; the logical state is the same.
      const copy = join(dirname(options.path), 'vacuumed.db');
      db.db.run(`vacuum into '${copy}'`);
      db.db.run('pragma wal_checkpoint(truncate)');
      const other = new Database(copy, { readwrite: true, safeIntegers: true, strict: true });
      try {
        expect(protectedStateDigest(other, 'service')).toBe(digest);
        other.run("update fixture_receipt set revision = 's' where operation_id = 'a'");
        expect(protectedStateDigest(other, 'service')).not.toBe(digest);
        // The same state under another kind is another digest.
        other.run("update fixture_receipt set revision = 'r' where operation_id = 'a'");
        expect(protectedStateDigest(other, 'oauth')).not.toBe(digest);
      } finally {
        other.close();
      }
    } finally {
      db.close();
      held.close();
    }
  });

  it('a witness that cannot be written prevents the commit, and admission stays open on the unchanged state', () => {
    const { options, db, held } = fresh('service', MIGRATIONS);
    try {
      const before = readFileSync(join(held.path, 'service.witness.json'), 'utf8');
      // A real failure: the witness directory refuses new files.
      chmodSync(held.path, 0o500);
      try {
        expectThrowsCode(() => db.transact((tx) => tx.query("insert into fixture_receipt values ('lost', 'committed', 0, 'r')").run()), ORK_WITNESS_WRITE);
      } finally {
        chmodSync(held.path, 0o700);
      }
      expect(readFileSync(join(held.path, 'service.witness.json'), 'utf8')).toBe(before);
      expect(independentState(options.path).sequence).toBe(1);
      expect(rows(options.path, 'select * from fixture_receipt')).toEqual([]);
      expect(db.admission.open).toBe(true);
      expect(readdirSync(held.path)).toEqual(['service.witness.json']);
      // The next transaction proceeds from the same expected state.
      db.transact((tx) => tx.query("insert into fixture_receipt values ('next', 'committed', 0, 'r')").run());
      expect(db.expected.sequence).toBe(2);
    } finally {
      db.close();
      held.close();
    }
  });

  it('a witness that may have advanced, then a rollback, closes admission into maintenance', () => {
    const faults: TransactionFaults = {};
    const { options, db, held } = fresh('service', MIGRATIONS, faults);
    try {
      faults.witness = {
        afterRename: () => {
          throw new Error('injected: directory fsync failed');
        },
      };
      expectThrowsCode(() => db.transact((tx) => tx.query("insert into fixture_receipt values ('x', 'committed', 0, 'r')").run()), ORK_RECOVERY_REQUIRED);
      expect(db.admission).toMatchObject({ open: false, state: 'maintenance' });
      expect(readFileSync(join(held.path, 'service.witness.json'), 'utf8')).toContain('"sequence":2');
      expect(independentState(options.path).sequence).toBe(1);
    } finally {
      db.close();
      held.close();
    }
  });

  it('a commit that fails after the witness advanced closes admission; no later transaction can overwrite the witness', () => {
    const faults: TransactionFaults = {};
    const { options, db, held } = fresh('service', MIGRATIONS, faults);
    try {
      faults.commit = () => {
        throw new Error('injected: disk I/O error at COMMIT');
      };
      expectThrowsCode(() => db.transact((tx) => tx.query("insert into fixture_receipt values ('uncertain', 'committed', 0, 'r')").run()), ORK_RECOVERY_REQUIRED);
      delete faults.commit;
      const witness = readFileSync(join(held.path, 'service.witness.json'), 'utf8');
      expect(parseWitness(witness)!.sequence).toBe(2);
      expect(independentState(options.path).sequence).toBe(1);
      // Admission is closed: nothing commits, the witness is untouched, reads refuse too.
      expectThrowsCode(() => db.transact((tx) => tx.query("insert into fixture_receipt values ('later', 'committed', 0, 'r')").run()), ORK_RECOVERY_REQUIRED);
      expectThrowsCode(() => db.read((tx) => tx.query('select 1').get()), ORK_RECOVERY_REQUIRED);
      expect(readFileSync(join(held.path, 'service.witness.json'), 'utf8')).toBe(witness);
      expect(rows(options.path, 'select * from fixture_receipt')).toEqual([]);
    } finally {
      db.close();
      held.close();
    }
  });

  it('a commit whose confirmation fails is durable but not acknowledged; reopening finds the matching state', () => {
    const faults: TransactionFaults = {};
    const { options, db, held } = fresh('service', MIGRATIONS, faults);
    try {
      faults.confirm = {
        beforeRename: () => {
          throw new Error('injected: confirmation write failed');
        },
      };
      expectThrowsCode(() => db.transact((tx) => tx.query("insert into fixture_receipt values ('durable', 'committed', 0, 'r')").run()), ORK_RECOVERY_REQUIRED);
      expect(db.admission.state).toBe('maintenance');
      expect(parseWitness(readFileSync(join(held.path, 'service.witness.json'), 'utf8'))).toMatchObject({ sequence: 2, committed: false });
      expect(independentState(options.path).sequence).toBe(2);
    } finally {
      db.close();
      delete faults.confirm;
    }
    try {
      // The database and its unconfirmed witness agree exactly: nothing is lost, and it opens ready.
      const reopened = ProtectedDatabase.open(options);
      expect(reopened.verdict.state).toBe('ready');
      reopened.database!.transact((tx) => tx.query("insert into fixture_receipt values ('after', 'committed', 0, 'r')").run());
      expect(reopened.database!.expected).toMatchObject({ sequence: 3, committed: true });
      reopened.database!.close();
    } finally {
      held.close();
    }
  });

  it('a witness or database changed behind the service closes admission rather than being overwritten', () => {
    const { options, db, held } = fresh('service', MIGRATIONS);
    try {
      const other = new Database(options.path, { readwrite: true, strict: true });
      other.run("insert into fixture_receipt values ('behind', 'committed', 0, 'r')");
      other.run('update ork_database set sequence = sequence + 1');
      other.close();
      expectThrowsCode(() => db.transact(() => undefined), ORK_RECOVERY_REQUIRED);
      expect(db.admission.state).toBe('maintenance');
      expect(parseWitness(readFileSync(join(held.path, 'service.witness.json'), 'utf8'))!.sequence).toBe(1);
    } finally {
      db.close();
      held.close();
    }
  });

  it('an out-of-band commit while open — un-revoking without moving the sequence — closes admission before it is read or blessed', () => {
    const { options, db, held } = fresh('service', MIGRATIONS);
    try {
      db.transact((tx) => tx.query("insert into fixture_credential values ('k1', 'read-write', 'revoked')").run());
      const witness = readFileSync(join(held.path, 'service.witness.json'), 'utf8');
      const rogue = new Database(options.path, { readwrite: true });
      rogue.run("update fixture_credential set revoked_at = null where credential_id = 'k1'");
      rogue.close();
      // A read refuses rather than serving the un-revoked credential.
      expectThrowsCode(() => db.read((tx) => tx.query('select revoked_at from fixture_credential').get()), ORK_RECOVERY_REQUIRED);
      expect(db.admission).toMatchObject({ open: false, reason: expect.stringMatching(/written by another connection.*data_version/) });
      // The next transaction refuses; the witness is not advanced over the edit.
      expectThrowsCode(() => db.transact((tx) => tx.query("insert into fixture_credential values ('k2', 'read-only', null)").run()), ORK_RECOVERY_REQUIRED);
      expect(readFileSync(join(held.path, 'service.witness.json'), 'utf8')).toBe(witness);
      expect(rows(options.path, "select * from fixture_credential where credential_id = 'k2'")).toEqual([]);
    } finally {
      db.close();
    }
    try {
      // Reopening finds the edit against the witness: same sequence, different state.
      const reopened = ProtectedDatabase.open(options);
      expect(reopened.database).toBeNull();
      expect(reopened.verdict.reasons[0]!.message).toMatch(/logical state differs from the witness at the same sequence/);
    } finally {
      held.close();
    }
  });

  it('the transaction checks for other writers under its own write lock, so an edit racing the check cannot slip in', () => {
    const faults: TransactionFaults = {};
    const { options, db, held } = fresh('service', MIGRATIONS, faults);
    try {
      db.transact((tx) => tx.query("insert into fixture_credential values ('k1', 'read-write', 'revoked')").run());
      // While this transaction holds the write lock, another connection cannot commit at all.
      let blocked: string | null = null;
      faults.beforeWitness = () => {
        const rogue = new Database(options.path, { readwrite: true });
        try {
          rogue.run('pragma busy_timeout = 0');
          rogue.run("update fixture_credential set revoked_at = null where credential_id = 'k1'");
        } catch (err) {
          blocked = (err as Error).message;
        } finally {
          rogue.close();
        }
      };
      db.transact((tx) => tx.query("insert into fixture_receipt values ('r', 'committed', 0, 'x')").run());
      expect(blocked).toMatch(/locked|busy/i);
      delete faults.beforeWitness;
      expect(rows(options.path, "select revoked_at from fixture_credential where credential_id = 'k1'")).toEqual([{ revoked_at: 'revoked' }]);
      // Its own commits never trip the check.
      db.transact((tx) => tx.query("insert into fixture_receipt values ('s', 'committed', 0, 'x')").run());
      expect(db.read((tx) => tx.query('select count(*) as n from fixture_receipt').get())).toEqual({ n: 2n });
      expect(db.admission.open).toBe(true);
    } finally {
      db.close();
      held.close();
    }
  });

  it('a database edited between open and its first transaction is caught too', () => {
    const { options, db, held } = fresh('service', MIGRATIONS);
    db.close();
    try {
      const reopened = ProtectedDatabase.open(options).database!;
      const rogue = new Database(options.path, { readwrite: true });
      rogue.run("insert into fixture_credential values ('planted', 'read-write', null)");
      rogue.close();
      expectThrowsCode(() => reopened.transact(() => undefined), ORK_RECOVERY_REQUIRED);
      expect(reopened.admission.state).toBe('maintenance');
      reopened.close();
    } finally {
      held.close();
    }
  });

  it('protects a separate OAuth database the same way, with its own witness', () => {
    const roots = makeRoots('oauth');
    const witnessDir = join(roots.hostState, 'witness');
    mkdirSync(witnessDir, { mode: 0o700 });
    const held = retain(witnessDir, 'dir', 'witness dir');
    const oauth: Migration = {
      name: '0001-oauth-grants',
      sql: 'create table oauth_grant (grant_id text primary key, actor text not null, revoked_at text) strict;',
    };
    const options = { kind: 'oauth', path: join(roots.home, 'oauth.db'), witnessDir: held, migrations: [oauth] };
    const service = ProtectedDatabase.create({ ...options, kind: 'service', path: join(roots.home, 'service.db'), migrations: MIGRATIONS });
    let db = ProtectedDatabase.create(options);
    try {
      db.transact((tx) => tx.query("insert into oauth_grant values ('g1', 'xoji', null)").run());
      db.close();
      const older = readFileSync(options.path);
      db = ProtectedDatabase.open(options).database!;
      db.transact((tx) => tx.query("update oauth_grant set revoked_at = 'now' where grant_id = 'g1'").run());
      db.close();
      // The revoked grant's older copy, at the same path and inode: refused.
      const ino = lstatSync(options.path).ino;
      writeFileSync(options.path, older);
      expect(lstatSync(options.path).ino).toBe(ino);
      const reopened = ProtectedDatabase.open(options);
      expect(reopened.database).toBeNull();
      expect(reopened.verdict.state).toBe('maintenance');
      expect(reopened.verdict.reasons[0]!.message).toMatch(/oauth database is at sequence 2, behind the witness's 3/);
      expect(readdirSync(held.path).sort()).toEqual(['oauth.witness.json', 'service.witness.json']);
      // The service database's witness is independent and unaffected.
      service.transact((tx) => tx.query("insert into fixture_receipt values ('s', 'committed', 0, 'r')").run());
      expect(service.expected.sequence).toBe(2);
    } finally {
      service.close();
      held.close();
    }
  });

  it('never creates a database on open, and refuses a symlinked or wide file', () => {
    const roots = makeRoots('open-refusals');
    const witnessDir = join(roots.hostState, 'witness');
    mkdirSync(witnessDir, { mode: 0o700 });
    const held = retain(witnessDir, 'dir', 'witness dir');
    try {
      const options = { kind: 'service', path: join(roots.home, 'service.db'), witnessDir: held, migrations: MIGRATIONS };
      expect(ProtectedDatabase.open(options).verdict.reasons[0]!.message).toMatch(/missing; ordinary start never creates one/);
      expect(existsSync(options.path)).toBe(false);
      const db = ProtectedDatabase.create(options);
      db.close();
      chmodSync(options.path, 0o644);
      expect(ProtectedDatabase.open(options).verdict.reasons[0]!.code).toBe(ORK_MANAGED_ROOT);
      chmodSync(options.path, 0o600);
      renameSync(options.path, `${options.path}.real`);
      symlinkSync(`${options.path}.real`, options.path);
      expect(ProtectedDatabase.open(options).verdict.reasons[0]!.code).toBe(ORK_MANAGED_ROOT);
    } finally {
      held.close();
    }
  });
});

// ── the service ─────────────────────────────────────────────────────────

describe('explicit initialization', () => {
  it('creates identity, ledger, incarnation, witness and enrollment — and only from empty private roots', () => {
    const roots = makeRoots('init');
    const report = init(roots);
    expect(report.serviceId).toMatch(/^svc-[0-9a-f]{32}$/);
    const witness = readWitnessFile(roots);
    expect(witness).toMatchObject({ kind: 'service', sequence: 1, incarnation: report.incarnation, digest: report.digest });
    expect(independentState(dbPath(roots))).toEqual({ sequence: 1, incarnation: report.incarnation, digest: report.digest });
    expect(rows(dbPath(roots), 'select service_id from service_identity')).toEqual([{ service_id: report.serviceId }]);
    expect(rows<{ action: string; actor: string }>(dbPath(roots), 'select action, actor from maintenance_log')[0]).toMatchObject({
      action: 'initialize',
      actor: expect.stringMatching(/\(uid \d+\)$/),
    });
    const enrollment = JSON.parse(readFileSync(join(roots.hostState, ENROLLMENT_FILE), 'utf8'));
    expect(enrollment).toMatchObject({ serviceId: report.serviceId, databases: { service: { incarnation: report.incarnation } } });
    // Nothing secret or graph-shaped in host state: identities, observations, digests.
    expect(readdirSync(roots.hostState).sort()).toEqual([ENROLLMENT_FILE, 'host.lock', WITNESS_DIR]);

    // Never twice, never over what exists.
    const snapshot = { home: tree(roots.home), host: tree(roots.hostState) };
    expectThrowsCode(() => init(roots), ORK_ALREADY_INITIALIZED);
    expect({ home: tree(roots.home), host: tree(roots.hostState) }).toEqual(snapshot);
    const busy = makeRoots('init-busy');
    writeFileSync(join(busy.home, 'stray'), '');
    expectThrowsCode(() => init(busy), ORK_ALREADY_INITIALIZED);
    expect(readdirSync(busy.home)).toEqual(['stray']);
    const wide = makeRoots('init-wide');
    chmodSync(wide.hostState, 0o755);
    expectThrowsCode(() => init(wide), ORK_MANAGED_ROOT);
    const nested = makeRoots('init-nested');
    const inner = join(nested.home, 'host');
    mkdirSync(inner, { mode: 0o700 });
    expectThrowsCode(() => initializeManagedService({ home: nested.home, hostState: inner }), ORK_MANAGED_ROOT);
  });
});

describe.skipIf(!SERVICE_READY)('ordinary start never initializes, migrates or adopts', () => {
  it('an uninitialized home is maintenance, and start creates no metadata', async () => {
    const roots = makeRoots('uninit');
    const { diagnosis, service } = await start(roots);
    expect(service).toBeNull();
    expect(diagnosis).toMatchObject({ state: 'maintenance', reasons: [{ code: ORK_NOT_INITIALIZED }] });
    expect(readdirSync(roots.home)).toEqual([]);
    expect(readdirSync(roots.hostState)).toEqual(['host.lock']);
  });

  it('a missing database or witness is maintenance; nothing is recreated', async () => {
    const a = makeRoots('missing-db');
    init(a);
    renameSync(dbPath(a), `${dbPath(a)}.aside`);
    const snapshot = tree(a.home);
    let { diagnosis } = await start(a);
    expect(diagnosis.state).toBe('maintenance');
    expect(diagnosis.reasons[0]!.message).toMatch(/missing; ordinary start never creates one/);
    expect(existsSync(dbPath(a))).toBe(false);
    expect(Object.keys(tree(a.home)).filter((p) => !p.startsWith('/git-env'))).toEqual(Object.keys(snapshot));

    const b = makeRoots('missing-witness');
    init(b);
    renameSync(witnessPath(b), `${witnessPath(b)}.aside`);
    ({ diagnosis } = await start(b));
    expect(diagnosis.state).toBe('maintenance');
    expect(diagnosis.reasons[0]!.message).toMatch(/witness is missing/);
    expect(existsSync(witnessPath(b))).toBe(false);
  });

  it('a newer schema refuses unchanged, and a ledger behind this build is not migrated by start', async () => {
    const future: Migration = { name: '0003-from-the-future', sql: 'create table later_thing (id text primary key) strict;' };
    const newer = makeRoots('newer');
    init(newer, [...MIGRATIONS, future]);
    const before = independentState(dbPath(newer));
    const { diagnosis } = await start(newer);
    expect(diagnosis).toMatchObject({ state: 'maintenance', reasons: [{ code: ORK_SCHEMA_NEWER }] });
    expect(independentState(dbPath(newer))).toEqual(before);
    expect(rows(dbPath(newer), "select name from ork_migration_ledger where name = '0003-from-the-future'")).toHaveLength(1);

    const behind = makeRoots('behind');
    init(behind, SERVICE_MIGRATIONS);
    const was = independentState(dbPath(behind));
    const result = await start(behind);
    expect(result.diagnosis.state).toBe('maintenance');
    expect(result.diagnosis.reasons[0]!.message).toMatch(/needs migrations 0002-fixture-receipts-credentials, applied only in maintenance/);
    expect(independentState(dbPath(behind))).toEqual(was);
    expect(inspectManagedState({ ...behind, migrations: MIGRATIONS }).classification).toBe('schema-behind');
  });

  it('a foreign database at the service path is maintenance, never adopted', async () => {
    const roots = makeRoots('foreign');
    init(roots);
    const foreign = new Database(join(roots.home, 'foreign.db'), { create: true });
    foreign.run('pragma journal_mode = wal');
    foreign.run('create table t (x integer primary key)');
    foreign.close();
    renameSync(dbPath(roots), `${dbPath(roots)}.aside`);
    renameSync(join(roots.home, 'foreign.db'), dbPath(roots));
    const { diagnosis } = await start(roots);
    expect(diagnosis.state).toBe('maintenance');
    expect(diagnosis.reasons[0]!.message).toMatch(/not one this service made/);
    expect(rows(dbPath(roots), "select name from sqlite_master where type = 'table'")).toEqual([{ name: 't' }]);
  });
});

describe.skipIf(!SERVICE_READY)('restart diagnostics and the controlled-store boundary', () => {
  it('ready: initialize, enroll, restart unchanged — same service, same generation, same head', async () => {
    const roots = makeRoots('ready');
    const { serviceId } = init(roots);
    let service = await startReady(roots);
    expect(service.serviceId).toBe(serviceId);
    const { graphId, generation, acceptedHead, store } = await service.enrollNewGraph();
    expect(generation).toMatch(/^[0-9a-f]{64}$/);
    const created = committed(await store.serverCreateNode(newUlid(), { type: 'doc', title: 't' }, op()));
    service.recordAcceptedHead(graphId, acceptedHead, created.revision);
    await service.stop();

    service = await startReady(roots);
    try {
      expect(service.generation(graphId)).toBe(generation);
      expect(service.diagnosis().graphs[graphId]).toMatchObject({ state: 'ready', acceptedHead: created.revision, generation });
      expect(service.graph(graphId).graphId).toBe(graphId);
    } finally {
      await service.stop();
    }
  }, 60_000);

  it('held-by-survivors: a home or graph lock still held by another process, named', async () => {
    const roots = makeRoots('held');
    init(roots);
    let service = await startReady(roots);
    const { graphId } = await service.enrollNewGraph();
    // A second start while the first runs: the host-state lock is held — by this process.
    const second = await start(roots);
    expect(second.diagnosis).toMatchObject({ state: 'held-by-survivors', reasons: [{ code: ORK_HOST_STATE_HELD }] });
    expect(second.diagnosis.reasons[0]!.message).toMatch(/held by this process already/);
    await service.stop();

    // A survivor holding the home lock after the service is gone.
    const homeHolder = await holdLock(join(roots.home, 'service.lock'));
    let result = await start(roots);
    expect(result.service).toBeNull();
    expect(result.diagnosis.state).toBe('held-by-survivors');
    expect(result.diagnosis.reasons[0]!.code).toBe(ORK_SERVICE_HELD);
    expect(result.diagnosis.holders!.holders.map((h) => h.pid)).toContain(homeHolder.pid);
    await releaseLock(homeHolder, join(roots.home, 'service.lock'));

    // A survivor holding one graph's lock: that graph is held, the service runs.
    const graphHolder = await holdLock(join(roots.home, 'graphs', graphId, 'graph.lock'));
    result = await start(roots);
    try {
      expect(result.diagnosis.state).toBe('held-by-survivors');
      const g = result.diagnosis.graphs[graphId]!;
      expect(g.state).toBe('held-by-survivors');
      expect(g.reasons[0]!.code).toBe(ORK_REPO_HELD);
      expect(g.holders!.holders.map((h) => h.pid)).toContain(graphHolder.pid);
      expectThrowsCode(() => result.service!.graph(graphId), ORK_RECOVERY_REQUIRED);
    } finally {
      await result.service?.stop();
      await releaseLock(graphHolder, join(roots.home, 'graphs', graphId, 'graph.lock'));
    }
  }, 60_000);

  it('needs-recovery: an unexpected head or unknown worktree file suspends that graph only, preserving the file', async () => {
    const roots = makeRoots('needs-recovery');
    init(roots);
    let service = await startReady(roots);
    const moved = await service.enrollNewGraph();
    const dirty = await service.enrollNewGraph();
    const fine = await service.enrollNewGraph();
    const worktreeOf = (id: string): string => join(roots.home, 'graphs', id, 'repo', '.git', 'ork', 'worktree');
    await service.stop();
    writeFileSync(join(worktreeOf(moved.graphId), 'nodes', 'stray.md'), 'out of band\n');
    outOfBandGit(worktreeOf(moved.graphId), 'add', '-A');
    outOfBandGit(worktreeOf(moved.graphId), 'commit', '-q', '-m', 'out of band');
    writeFileSync(join(worktreeOf(dirty.graphId), 'unknown.txt'), 'keep me\n');

    const { diagnosis, service: running } = await start(roots);
    service = running!;
    try {
      expect(diagnosis.state).toBe('needs-recovery');
      expect(diagnosis.graphs[moved.graphId]!.state).toBe('needs-recovery');
      expect(diagnosis.graphs[moved.graphId]!.reasons[0]!.message).toMatch(/not the accepted head/);
      expect(diagnosis.graphs[dirty.graphId]!.reasons[0]!.message).toMatch(/uncommitted or unknown files, preserved/);
      expect(diagnosis.graphs[fine.graphId]!.state).toBe('ready');
      expect(readFileSync(join(worktreeOf(dirty.graphId), 'unknown.txt'), 'utf8')).toBe('keep me\n');
      expectThrowsCode(() => service.graph(moved.graphId), ORK_RECOVERY_REQUIRED);
      expect(service.graph(fine.graphId).graphId).toBe(fine.graphId);
      // Validated re-enrollment refuses the moved head; a verified restore of it allocates a fresh generation.
      await expectRejectsCode(service.reenrollGraph(moved.graphId, { mode: 'validated' }), ORK_RECOVERY_REQUIRED);
      const head = outOfBandGit(worktreeOf(moved.graphId), 'rev-parse', 'HEAD');
      const restored = await service.reenrollGraph(moved.graphId, { mode: 'verified-restore', verifiedHead: head });
      expect(restored.state).toBe('ready');
      expect(restored.generation).not.toBe(moved.generation);
      expect(service.generation(moved.graphId)).toBe(restored.generation);
      expect(service.diagnosis().graphs[dirty.graphId]!.state).toBe('needs-recovery');
    } finally {
      await service.stop();
    }
  }, 90_000);

  it('Git link state, a replaced graph root, and post-open configuration tampering refuse', async () => {
    const roots = makeRoots('links');
    init(roots);
    let service = await startReady(roots);
    const linked = await service.enrollNewGraph();
    const swapped = await service.enrollNewGraph();
    const tampered = await service.enrollNewGraph();
    const repoOf = (id: string): string => join(roots.home, 'graphs', id, 'repo');

    // Live: configuration changed after it was validated is reported as tampering, and admission closes.
    const graph = service.graph(tampered.graphId);
    writeFileSync(join(repoOf(tampered.graphId), '.git', 'config'), `${readFileSync(join(repoOf(tampered.graphId), '.git', 'config'), 'utf8')}[core]\n\tfsmonitor = /bin/true\n`);
    await expectRejectsCode(graph.seam.git(graph.worktree, 'status', '--porcelain'), ORK_GIT_CONFIG);
    expect(graph.admission).toMatchObject({ open: false, reason: expect.stringMatching(/tampering detected/) });
    // Live: the graph root replaced while held refuses before Git starts.
    const other = service.graph(swapped.graphId);
    const root = join(roots.home, 'graphs', swapped.graphId);
    renameSync(root, `${root}.moved`);
    mkdirSync(root, { mode: 0o700 });
    await expectRejectsCode(other.seam.git(other.worktree, 'status', '--porcelain'), ORK_ADMISSION_CLOSED);
    // The graph's lock file lives in the moved root, so the lock check is the first to see it.
    expect(other.admission.reason).toMatch(/no longer names the lock this graph holds|was replaced while this service held it/);
    await service.stop();
    // Put the original content back as a copy: the same state, but a new directory inode at the same path.
    renameSync(root, `${root}.empty`);
    expect(spawnSync('cp', ['-a', `${root}.moved`, root]).status).toBe(0);

    // Between restarts: an extra linked worktree is unexpected Git link state.
    mkdirSync(join(repoOf(linked.graphId), '.git', 'worktrees', 'intruder'), { recursive: true });
    const { diagnosis, service: running } = await start(roots);
    service = running!;
    try {
      expect(diagnosis.graphs[linked.graphId]).toMatchObject({ state: 'needs-recovery', reasons: [{ code: ORK_GIT_CONFIG }] });
      expect(diagnosis.graphs[linked.graphId]!.reasons[0]!.message).toMatch(/linked worktrees .*intruder/);
      expect(diagnosis.graphs[tampered.graphId]).toMatchObject({ state: 'needs-recovery', reasons: [{ code: ORK_GIT_CONFIG }] });
      // The moved-back root has the enrolled state but not the enrolled directory: obvious mismatch, maintenance re-enrolls it.
      expect(diagnosis.graphs[swapped.graphId]!.state).toBe('needs-recovery');
      expect(diagnosis.graphs[swapped.graphId]!.reasons[0]!.message).toMatch(/not the enrolled one \(inode/);
      const back = await service.reenrollGraph(swapped.graphId, { mode: 'validated' });
      expect(back).toMatchObject({ state: 'ready', generation: swapped.generation });
    } finally {
      await service.stop();
    }
    // Next restart: the re-enrolled graph is ready, the others still need recovery.
    const again = await start(roots);
    try {
      expect(again.diagnosis.graphs[swapped.graphId]!.state).toBe('ready');
      expect(again.diagnosis.graphs[linked.graphId]!.state).toBe('needs-recovery');
    } finally {
      await again.service?.stop();
    }
  }, 90_000);

  it('protected roots: symlinks, foreign modes and replacement while held refuse', async () => {
    const roots = makeRoots('roots');
    init(roots);
    // Symlinked host state and wide home: maintenance before anything is opened.
    const link = join(dirname(roots.hostState), 'host-link');
    symlinkSync(roots.hostState, link);
    expect((await start({ home: roots.home, hostState: link })).diagnosis).toMatchObject({
      state: 'maintenance',
      reasons: [{ code: ORK_MANAGED_ROOT }],
    });
    chmodSync(roots.home, 0o750);
    expect((await start(roots)).diagnosis.reasons[0]!.code).toBe(ORK_MANAGED_ROOT);
    chmodSync(roots.home, 0o700);
    chmodSync(witnessPath(roots), 0o644);
    expect((await start(roots)).diagnosis.reasons[0]!.message).toMatch(/not owner-only/);
    chmodSync(witnessPath(roots), 0o600);

    // While held: the database file replaced by a copy refuses the next transaction, and all admission closes.
    const service = await startReady(roots);
    try {
      const { graphId } = await service.enrollNewGraph();
      const copy = `${dbPath(roots)}.copy`;
      writeFileSync(copy, readFileSync(dbPath(roots)));
      chmodSync(copy, 0o600);
      renameSync(copy, dbPath(roots));
      expectThrowsCode(() => insertReceipt(service), ORK_MANAGED_ROOT);
      expect(service.state).toBe('maintenance');
      expect(service.metadata.admission.reason).toMatch(/was replaced while this service held it/);
      expectThrowsCode(() => service.graph(graphId), ORK_RECOVERY_REQUIRED);
    } finally {
      await service.stop();
    }
  }, 60_000);
});

describe.skipIf(!SERVICE_READY)('stale metadata at an unchanged graph head', () => {
  /** Initialize, enroll a graph, and stop: the starting point every older-copy case shares. */
  async function prepared(name: string) {
    const roots = makeRoots(name);
    init(roots);
    const service = await startReady(roots);
    const { graphId, acceptedHead } = await service.enrollNewGraph();
    service.metadata.transact((db) => db.query("insert into fixture_credential values ('key-1', 'read-write', null)").run());
    return { roots, service, graphId, acceptedHead };
  }

  const headOf = (roots: Roots, graphId: string): string =>
    outOfBandGit(join(roots.home, 'graphs', graphId, 'repo'), 'rev-parse', 'refs/heads/orchestrator');

  it('an older copy that lost a no-op receipt is refused, in place with the same inode', async () => {
    const { roots, service, graphId, acceptedHead } = await prepared('lost-receipt');
    await service.stop();
    const older = readFileSync(dbPath(roots));
    const ino = lstatSync(dbPath(roots)).ino;

    const again = await startReady(roots);
    // A no-op: committed receipt, unchanged revision — the graph head does not move.
    insertReceipt(again, 'noop-op', acceptedHead);
    await again.stop();
    expect(headOf(roots, graphId)).toBe(acceptedHead);

    expect(existsSync(`${dbPath(roots)}-wal`)).toBe(false);
    writeFileSync(dbPath(roots), older);
    expect(lstatSync(dbPath(roots)).ino).toBe(ino); // same stat: device, inode and birth time unchanged
    const { diagnosis, service: none } = await start(roots);
    expect(none).toBeNull();
    expect(diagnosis.state).toBe('maintenance');
    expect(diagnosis.reasons[0]!.message).toMatch(/behind the witness's .*an older copy/);
    expect(headOf(roots, graphId)).toBe(acceptedHead);
    expect(inspectManagedState({ ...roots, migrations: MIGRATIONS })).toMatchObject({ classification: 'mismatch', permits: 'verified-restore' });
  }, 60_000);

  it('an older copy that resurrects a revoked credential is refused', async () => {
    const { roots, service, graphId, acceptedHead } = await prepared('revoked');
    await service.stop();
    const older = readFileSync(dbPath(roots));
    const again = await startReady(roots);
    again.metadata.transact((db) => db.query("update fixture_credential set revoked_at = 'now' where credential_id = 'key-1'").run());
    await again.stop();
    writeFileSync(dbPath(roots), older);
    expect(rows(dbPath(roots), 'select revoked_at from fixture_credential')).toEqual([{ revoked_at: null }]);
    const { diagnosis } = await start(roots);
    expect(diagnosis.state).toBe('maintenance');
    expect(headOf(roots, graphId)).toBe(acceptedHead);
  }, 60_000);

  it('a same-stat copy with a different state at the same sequence is refused by its digest', async () => {
    const { roots, service } = await prepared('same-sequence');
    await service.stop();
    // Rewrite a record behind the service without moving the sequence.
    const db = new Database(dbPath(roots), { readwrite: true, strict: true });
    db.run("update fixture_credential set tier = 'read-only'");
    db.close();
    const { diagnosis } = await start(roots);
    expect(diagnosis.state).toBe('maintenance');
    expect(diagnosis.reasons[0]!.message).toMatch(/logical state differs from the witness at the same sequence/);
  }, 60_000);

  it('the documented limit: an exact coherent copy of the expected state is not detected by stat values or markers', async () => {
    const { roots, service } = await prepared('exact-copy');
    await service.stop();
    // Byte-identical content written in place: same inode, same state. Nothing here can tell it
    // from the original, and the service does not claim to — this is the exact-copy limit (§9).
    writeFileSync(dbPath(roots), readFileSync(dbPath(roots)));
    const again = await startReady(roots);
    await again.stop();
    // The same coherent copy at a *new* inode is an obvious mismatch: maintenance, then validated re-enrollment.
    const copy = `${dbPath(roots)}.copy`;
    writeFileSync(copy, readFileSync(dbPath(roots)), { mode: 0o600 });
    renameSync(copy, dbPath(roots));
    const moved = await start(roots);
    expect(moved.diagnosis.state).toBe('maintenance');
    expect(moved.diagnosis.reasons[0]!.message).toMatch(/not the enrolled file \(inode .*although its state matches the witness/);
    const report = inspectManagedState({ ...roots, migrations: MIGRATIONS });
    expect(report).toMatchObject({ classification: 'consistent', permits: 'reenroll' });
    reenrollValidated({ ...roots, migrations: MIGRATIONS }, report.database!);
    const back = await startReady(roots);
    await back.stop();
  }, 60_000);
});

describe.skipIf(!SERVICE_READY)('interruption after the witness, and controlled maintenance', () => {
  /** A child process that starts the service and SIGKILLs itself after the witness is durable, before COMMIT. */
  function crashChild(roots: Roots): { code: number | null; signal: NodeJS.Signals | null; stdout: string } {
    const script = join(box, `crash-${(n += 1)}.ts`);
    writeFileSync(
      script,
      `
      import { startManagedState, SERVICE_MIGRATIONS } from ${JSON.stringify(MANAGED_STATE)};
      const migrations = [...SERVICE_MIGRATIONS, ${JSON.stringify(FIXTURE)}];
      migrations[migrations.length - 1].onRestore = undefined;
      const { service, diagnosis } = await startManagedState({
        home: ${JSON.stringify(roots.home)}, hostState: ${JSON.stringify(roots.hostState)},
        runner: ${JSON.stringify(HOST)}, git: ${JSON.stringify(MODERN_GIT)},
        identity: ${JSON.stringify(IDENTITY)}, migrations,
        faults: { beforeCommit: () => { console.log('witness durable'); process.kill(process.pid, 'SIGKILL'); } },
      });
      if (service === null) { console.log(JSON.stringify(diagnosis)); process.exit(3); }
      service.metadata.transact((db) => db.query("insert into fixture_receipt values ('crashed', 'committed', 0, 'r')").run());
      console.log('acknowledged');
      `,
    );
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 30_000 });
    return { code: result.status, signal: result.signal, stdout: result.stdout };
  }

  it('a crash between the witness and the commit: restart refuses into maintenance; validated re-enrollment advances, never resets', async () => {
    const roots = makeRoots('crash');
    init(roots);
    const service = await startReady(roots);
    const { graphId, generation } = await service.enrollNewGraph();
    await service.stop();
    const before = independentState(dbPath(roots));

    const child = crashChild(roots);
    expect(child.signal).toBe('SIGKILL');
    expect(child.stdout).toContain('witness durable');
    expect(child.stdout).not.toContain('acknowledged');

    // The dead service's runners may outlive it by a moment, holding the locks: wait for the last.
    expect(await until(() => lockFree(join(roots.home, 'service.lock')) && lockFree(join(roots.home, 'graphs', graphId, 'graph.lock')))).toBe(true);
    const leading = readWitnessFile(roots);
    expect(leading).toMatchObject({ sequence: before.sequence + 1, committed: false });
    expect(independentState(dbPath(roots))).toEqual(before);
    expect(rows(dbPath(roots), "select * from fixture_receipt where operation_id = 'crashed'")).toEqual([]);

    // Restart: maintenance, and starting changed nothing.
    const snapshot = { home: tree(roots.home), host: tree(roots.hostState) };
    const { diagnosis } = await start(roots);
    expect(diagnosis.state).toBe('maintenance');
    expect(diagnosis.reasons[0]!.message).toMatch(/behind the witness's .*a commit that never landed/);
    const strip = (t: Record<string, string>) => Object.fromEntries(Object.entries(t).filter(([p]) => !p.startsWith('/git-env')));
    expect({ home: strip(tree(roots.home)), host: tree(roots.hostState) }).toEqual({ home: strip(snapshot.home), host: snapshot.host });

    // Maintenance: inspection says the database is exactly the state before the unacknowledged transaction.
    const layout = { ...roots, migrations: MIGRATIONS };
    const report = inspectManagedState(layout);
    expect(report).toMatchObject({ classification: 'witness-leads', permits: 'reenroll' });
    // Naming any other state refuses.
    expectThrowsCode(() => reenrollValidated(layout, { ...report.database!, sequence: report.database!.sequence + 1 }), ORK_RECOVERY_REQUIRED);
    const after = reenrollValidated(layout, report.database!);
    expect(after.classification).toBe('consistent');
    // The sequence moves past every sequence the witness named; the leading witness is the new one's predecessor.
    expect(after.witness!.sequence).toBe(leading.sequence + 1);
    expect(after.witness!.previous).toEqual({ sequence: leading.sequence, digest: leading.digest });
    expect(rows<{ action: string }>(dbPath(roots), 'select action from maintenance_log order by position').at(-1)).toEqual({
      action: 'reenroll:witness-leads',
    });

    const back = await startReady(roots);
    try {
      expect(back.generation(graphId)).toBe(generation); // validated: same authority
      insertReceipt(back);
    } finally {
      await back.stop();
    }
  }, 90_000);

  it('a live commit failure after the witness advanced closes all admission until maintenance', async () => {
    const roots = makeRoots('live-commit');
    init(roots);
    const faults: TransactionFaults = {};
    const service = await startReady(roots, { faults });
    const { graphId } = await service.enrollNewGraph();
    faults.commit = () => {
      throw new Error('injected: SQLITE_IOERR at COMMIT');
    };
    expectThrowsCode(() => insertReceipt(service), ORK_RECOVERY_REQUIRED);
    delete faults.commit;
    const witness = readFileSync(witnessPath(roots), 'utf8');
    expect(service.state).toBe('maintenance');
    expectThrowsCode(() => insertReceipt(service), ORK_RECOVERY_REQUIRED);
    expectThrowsCode(() => service.graph(graphId), ORK_RECOVERY_REQUIRED);
    expectThrowsCode(() => service.recordAcceptedHead(graphId, 'a', 'b'), ORK_RECOVERY_REQUIRED);
    expect(readFileSync(witnessPath(roots), 'utf8')).toBe(witness);
    await service.stop();
    expect((await start(roots)).diagnosis.state).toBe('maintenance');
    expect(inspectManagedState({ ...roots, migrations: MIGRATIONS }).classification).toBe('witness-leads');
  }, 60_000);

  it('state the witness cannot vouch for requires a verified restore: new incarnation, fresh generations, no usable credential', async () => {
    const roots = makeRoots('restore');
    init(roots);
    let service = await startReady(roots);
    const { graphId, generation } = await service.enrollNewGraph();
    service.metadata.transact((db) => db.query("insert into fixture_credential values ('key-1', 'read-write', null)").run());
    await service.stop();
    const older = readFileSync(dbPath(roots));
    service = await startReady(roots);
    insertReceipt(service, 'kept-receipt');
    await service.stop();
    writeFileSync(dbPath(roots), older);
    const layout = { ...roots, migrations: MIGRATIONS };
    const report = inspectManagedState(layout);
    expect(report).toMatchObject({ classification: 'mismatch', permits: 'verified-restore' });
    // Re-enrollment refuses: the witness never vouched for this state.
    expectThrowsCode(() => reenrollValidated(layout, report.database!), ORK_RECOVERY_REQUIRED);

    // A restore source whose digest the operator did not verify refuses and changes nothing.
    const source = join(dirname(roots.home), 'restore-source.db');
    writeFileSync(source, older, { mode: 0o600 });
    const untouched = tree(roots.home);
    expectThrowsCode(() => restoreVerified(layout, { source, expectDigest: '0'.repeat(64) }), ORK_RECOVERY_REQUIRED);
    expect(Object.keys(tree(roots.home)).filter((p) => !p.includes('.restore-'))).toEqual(Object.keys(untouched));

    const restored = restoreVerified(layout, { source, expectDigest: report.database!.digest });
    expect(restored.classification).toBe('consistent');
    expect(restored.database!.incarnation).not.toBe(report.database!.incarnation);
    expect(restored.superseded).not.toBeNull();
    expect(existsSync(restored.superseded!)).toBe(true); // preserved, never deleted
    expect(rows(dbPath(roots), 'select * from fixture_credential')).toEqual([]); // reissue required
    const enrollment = JSON.parse(readFileSync(join(roots.hostState, ENROLLMENT_FILE), 'utf8'));
    expect(enrollment.databases.service.incarnation).toBe(restored.database!.incarnation);

    const back = await start(roots);
    try {
      expect(back.diagnosis.state, JSON.stringify(back.diagnosis.reasons)).toBe('ready');
      const fresh = back.service!.generation(graphId);
      expect(fresh).not.toBe(generation);
      expect(fresh).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await back.service?.stop();
    }
  }, 90_000);

  it('maintenance refuses while the service or a survivor holds the home', async () => {
    const roots = makeRoots('maintenance-held');
    init(roots);
    const service = await startReady(roots);
    try {
      expectThrowsCode(() => inspectManagedState({ ...roots, migrations: MIGRATIONS }), ORK_HOST_STATE_HELD);
    } finally {
      await service.stop();
    }
    const holder = await holdLock(join(roots.home, 'service.lock'));
    try {
      expectThrowsCode(() => inspectManagedState({ ...roots, migrations: MIGRATIONS }), ORK_SERVICE_HELD);
    } finally {
      await releaseLock(holder, join(roots.home, 'service.lock'));
    }
  }, 60_000);
});

describe('service-level cases are not skipped silently', () => {
  it('names what it needs', () => {
    if (!SERVICE_READY) {
      console.warn(
        `managed-state service cases skipped: ${!LINUX ? 'not Linux; ' : ''}${HOST === null ? 'no native runner built; ' : ''}${
          MODERN_GIT === null ? 'ORK_MANAGED_TEST_GIT unset' : ''
        }`,
      );
    }
    expect(true).toBe(true);
  });
});

