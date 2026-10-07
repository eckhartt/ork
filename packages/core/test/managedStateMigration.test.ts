import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '../src/host.js';
import {
  ORK_RECOVERY_REQUIRED,
  ORK_WITNESS_WRITE,
  ProtectedDatabase,
  retain,
  SERVICE_MIGRATIONS,
  WITNESS_DIR,
  initializeManagedService,
  inspectManagedState,
  migrateInMaintenance,
  parseWitness,
  protectedStateDigest,
  startManagedState,
  type ManagedStateLayout,
  type Migration,
  type MigrationFaults,
} from '../src/managedState.js';

/**
 * The explicit maintenance migration (specification `01M44SZ5ZZ` §9: "Apply
 * known schema migrations in maintenance after a consistent backup; never
 * downgrade or reset to get ready").
 *
 * A home initialized by an earlier build is behind this build's ledger, and
 * ordinary start refuses it into maintenance. `migrateInMaintenance` is the
 * one step forward: stopped service, a verified consistent backup, then one
 * witness-protected transaction. These cases use disposable homes only, the
 * native runner and Git >= 2.42 for the graph that carries a generation, and
 * a real SIGKILL inside each crash window.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const MANAGED_STATE = fileURLToPath(new URL('../src/managedState.ts', import.meta.url));

/** The ledger an earlier build initialized with: the service identity only. */
const OLDER = SERVICE_MIGRATIONS.slice(0, 1);
/** What migrating OLDER applies, and the schema it ends at (later builds append migrations). */
const NEWER = SERVICE_MIGRATIONS.slice(1).map((m) => m.name);
const LATEST = SERVICE_MIGRATIONS.at(-1)!.name;
/** A later build's ledger: this build's, plus one more migration. */
const LATER_FIXTURE: Migration = {
  name: '0003-fixture-later-build',
  sql: 'create table fixture_later (id integer primary key) strict;',
};
const LATER = [...SERVICE_MIGRATIONS, LATER_FIXTURE];

let box: string;
let n = 0;

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-migrate-'));
});
afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

function makeRoots(): { home: string; hostState: string } {
  const base = join(box, `m${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  return roots;
}

const dbPath = (roots: { home: string }): string => join(roots.home, 'service.db');
const witnessOf = (roots: { hostState: string }) =>
  parseWitness(readFileSync(join(roots.hostState, WITNESS_DIR, 'service.witness.json'), 'utf8'))!;

function query<T>(roots: { home: string }, sql: string): T[] {
  const db = new Database(dbPath(roots), { readonly: true });
  try {
    return db.query<T, []>(sql).all();
  } finally {
    db.close();
  }
}

/** Inspect, and name the state inspection found — what an operator validates before migrating. */
function inspected(layout: ManagedStateLayout) {
  const r = inspectManagedState(layout);
  return { report: r, expect: { incarnation: r.database!.incarnation, sequence: r.database!.sequence, digest: r.database!.digest } };
}

/** An older home with one enrolled graph, stopped. */
async function olderHomeWithGraph() {
  const roots = makeRoots();
  initializeManagedService({ ...roots, migrations: OLDER });
  const { service } = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, migrations: OLDER });
  const graph = await service!.enrollNewGraph();
  await service!.stop();
  return { roots, graph };
}

/** Run a migration in a child process that SIGKILLs itself at one fault point. */
function migrateAndDie(roots: { home: string; hostState: string }, expect: unknown, point: keyof MigrationFaults): Promise<number | null> {
  const script = `
    import { migrateInMaintenance, SERVICE_MIGRATIONS } from ${JSON.stringify(MANAGED_STATE)};
    migrateInMaintenance(
      { ...${JSON.stringify(roots)}, migrations: SERVICE_MIGRATIONS, faults: { ${point}: () => process.kill(process.pid, 'SIGKILL') } },
      { expect: ${JSON.stringify(expect)} },
    );
    process.stdout.write('survived');
  `;
  return new Promise((done) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.on('close', (code, signal) => done(signal === 'SIGKILL' ? null : code));
  });
}

describe.skipIf(!READY)('migrating service metadata in maintenance', () => {
  it('ordinary start refuses an older ledger; migration backs up, applies it, and preserves incarnation and generations', async () => {
    const { roots, graph } = await olderHomeWithGraph();
    const refused = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    expect(refused.service).toBeNull();
    expect(refused.diagnosis.state).toBe('maintenance');
    expect(refused.diagnosis.reasons[0]!.message).toContain('0002-named-keys-audit');

    const { report, expect: state } = inspected(roots);
    expect(report.classification).toBe('schema-behind');
    expect(report.permits).toBe('migrate-or-restore');
    const before = witnessOf(roots);

    const migrated = migrateInMaintenance(roots, { expect: state });
    expect(migrated.applied).toEqual(NEWER);
    expect(migrated.classification).toBe('consistent');
    // The consistent backup holds exactly the inspected state, owner-only.
    expect(migrated.backup).toMatchObject({ ...state, schema: '0001-service-identity' });
    expect(lstatSync(migrated.backup.path).mode & 0o777).toBe(0o600);
    const backup = new Database(migrated.backup.path, { readonly: true, safeIntegers: true, strict: true });
    expect(protectedStateDigest(backup, 'service')).toBe(state.digest);
    backup.close();
    // Same incarnation, sequence past every witnessed one, witness confirmed.
    const after = witnessOf(roots);
    expect(after).toMatchObject({ incarnation: before.incarnation, committed: true, schema: LATEST });
    expect(after.sequence).toBe(before.sequence + 1);
    expect(after.previous).toEqual({ sequence: before.sequence, digest: before.digest });
    expect(query<{ action: string }>(roots, "select action from maintenance_log where action = 'migrate'")).toHaveLength(1);

    const { diagnosis, service } = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    expect(diagnosis.reasons).toEqual([]);
    expect(diagnosis.state).toBe('ready');
    expect(service!.generation(graph.graphId)).toBe(graph.generation);
    expect(diagnosis.graphs[graph.graphId]!.acceptedHead).toBe(graph.acceptedHead);
    await service!.stop();
  });

  it('preserves every credential row across a later migration', async () => {
    const roots = makeRoots();
    initializeManagedService(roots);
    const { service } = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    service!.metadata.transact((db) => {
      db.run("insert into principal (actor_id, label, created_at) values ('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'desktop', 't')");
      db.run(
        `insert into credential (credential_id, actor_id, tier, secret_hash, issued_at) values ('01ARZ3NDEKTSV4RRFFQ69G5FAW', '01ARZ3NDEKTSV4RRFFQ69G5FAV', 'read-write', '${'a'.repeat(64)}', 't')`,
      );
    });
    await service!.stop();
    const credentials = query(roots, 'select * from credential');
    const layout = { ...roots, migrations: LATER };
    const migrated = migrateInMaintenance(layout, { expect: inspected(layout).expect });
    expect(migrated.applied).toEqual(['0003-fixture-later-build']);
    expect(query(roots, 'select * from credential')).toEqual(credentials);
  });

  it('carries every registration row across 0008-abandoned-import-release, after which the schema itself keeps a released registration abandoned and released', async () => {
    const roots = makeRoots();
    const BEFORE_0008 = SERVICE_MIGRATIONS.filter((m) => m.name !== '0008-abandoned-import-release');
    expect(BEFORE_0008).toHaveLength(SERVICE_MIGRATIONS.length - 1);
    initializeManagedService({ ...roots, migrations: BEFORE_0008 });
    const older = (await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, migrations: BEFORE_0008 })).service!;
    const register = (db: Database, graph: string, repo: string, lifecycle: string, reason: string | null, mode: string, activated: string | null, recovery = false): void => {
      db.query(
        `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, lifecycle_reason,
           storage, import_id, import_mode, verification_health, registered_at, activated_at, recovery_repository_id, recovery_ref, recovery_installation_id)
         values (?, 'github', ?, 'acme', ?, '7001', ?, ?, 'enrolled', ?, ?, 'healthy', 't', ?, ?, ?, ?)`,
      ).run(graph, repo, `r${repo}`, lifecycle, reason, `${graph.slice(0, 25)}I`, mode, activated, recovery ? '2002' : null, recovery ? 'refs/heads/ork-recovery' : null, recovery ? '7002' : null);
    };
    const ACTIVE = '01M48AAAAAAAAAAAAAAAAAAAAA';
    const ABANDONED_GRAPH = '01M48BBBBBBBBBBBBBBBBBBBBB';
    const VERIFIED = '01M48CCCCCCCCCCCCCCCCCCCCC';
    older.metadata.transact((db) => {
      register(db, ACTIVE, '1001', 'active', null, 'new-graph', 't', true);
      register(db, ABANDONED_GRAPH, '1002', 'needs-recovery', 'handover-abandoned', 'local-history', null);
      register(db, VERIFIED, '1003', 'verified', null, 'local-history', null);
    });
    await older.stop();
    const rows = query<Record<string, unknown>>(roots, 'select * from graph_registration order by graph_id');
    expect(rows).toHaveLength(3);

    const migrated = migrateInMaintenance(roots, { expect: inspected(roots).expect });
    expect(migrated.applied).toEqual(['0008-abandoned-import-release']);
    expect(query(roots, 'select * from graph_registration order by graph_id')).toEqual(rows.map((r) => ({ ...r, released_at: null })));

    const { service } = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    const m = service!;
    try {
      const fails = (sql: string, pattern: RegExp): void => {
        expect(() => m.metadata.transact((db) => db.run(sql))).toThrow(pattern);
      };
      // Unreleased, every registration still holds its repository.
      fails(`insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage, import_id, import_mode, verification_health, registered_at)
             values ('01M48DDDDDDDDDDDDDDDDDDDDD', 'github', '1002', 'acme', 'again', '7001', 'staging', 'reserved', '01M48DDDDDDDDDDDDDDDDDDDDE', 'local-history', 'healthy', 't')`, /UNIQUE/);
      // Only an abandoned, never-activated import is released.
      fails(`update graph_registration set released_at = 't' where graph_id = '${VERIFIED}'`, /CHECK/);
      fails(`update graph_registration set released_at = 't' where graph_id = '${ACTIVE}'`, /CHECK/);
      m.metadata.transact((db) => db.run(`update graph_registration set released_at = '2026-10-07T00:00:00.000Z' where graph_id = '${ABANDONED_GRAPH}'`));
      // Released, it no longer holds the repository: one new registration may reserve it — and only one.
      m.metadata.transact((db) =>
        db.run(`insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage, import_id, import_mode, verification_health, registered_at)
                values ('01M48DDDDDDDDDDDDDDDDDDDDD', 'github', '1002', 'acme', 'again', '7001', 'staging', 'reserved', '01M48DDDDDDDDDDDDDDDDDDDDE', 'local-history', 'healthy', 't')`),
      );
      fails(`insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage, import_id, import_mode, verification_health, registered_at)
             values ('01M48EEEEEEEEEEEEEEEEEEEEE', 'github', '1002', 'acme', 'third', '7001', 'staging', 'reserved', '01M48EEEEEEEEEEEEEEEEEEEEF', 'local-history', 'healthy', 't')`, /UNIQUE/);
      fails(`insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage, import_id, import_mode, verification_health, registered_at)
             values ('01M48EEEEEEEEEEEEEEEEEEEEE', 'github', '1001', 'acme', 'dup', '7001', 'staging', 'reserved', '01M48EEEEEEEEEEEEEEEEEEEEF', 'new-graph', 'healthy', 't')`, /UNIQUE/);
      // A released registration never activates, resumes or moves, and is never un-released.
      fails(`update graph_registration set lifecycle = 'active', activated_at = 't' where graph_id = '${ABANDONED_GRAPH}'`, /CHECK/);
      fails(`update graph_registration set lifecycle = 'verified', lifecycle_reason = null where graph_id = '${ABANDONED_GRAPH}'`, /CHECK/);
      fails(`update graph_registration set released_at = null where graph_id = '${ABANDONED_GRAPH}'`, /stays released/);
      fails(`update graph_registration set released_at = '2027-01-01T00:00:00.000Z' where graph_id = '${ABANDONED_GRAPH}'`, /stays released/);
      expect(query<{ graph_id: string; released_at: string | null; lifecycle: string }>(roots, 'select graph_id, released_at, lifecycle from graph_registration order by graph_id')).toEqual([
        { graph_id: ACTIVE, released_at: null, lifecycle: 'active' },
        { graph_id: ABANDONED_GRAPH, released_at: '2026-10-07T00:00:00.000Z', lifecycle: 'needs-recovery' },
        { graph_id: VERIFIED, released_at: null, lifecycle: 'verified' },
        { graph_id: '01M48DDDDDDDDDDDDDDDDDDDDD', released_at: null, lifecycle: 'staging' },
      ]);
    } finally {
      await m.stop();
    }
  });

  it('refuses without changing anything when there is nothing to migrate, the state is not the inspected one, or the service is running', async () => {
    const roots = makeRoots();
    initializeManagedService(roots);
    const current = inspected(roots);
    expect(() => migrateInMaintenance(roots, { expect: current.expect })).toThrow(/nothing to migrate/);

    const older = makeRoots();
    initializeManagedService({ ...older, migrations: OLDER });
    const { expect: state } = inspected(older);
    expect(() => migrateInMaintenance(older, { expect: { ...state, sequence: state.sequence + 1 } })).toThrow(
      expect.objectContaining({ code: ORK_RECOVERY_REQUIRED }),
    );
    // A backup directory that is not private refuses before anything is written.
    const open = join(older.home, 'open');
    mkdirSync(open, { mode: 0o755 });
    chmodSync(open, 0o755);
    expect(() => migrateInMaintenance(older, { expect: state, backupDir: open })).toThrow(expect.objectContaining({ code: 'ORK_MANAGED_ROOT' }));
    // A running service holds the locks.
    const { service } = await startManagedState({ ...older, runner: HOST!, git: GIT!, identity: IDENTITY, migrations: OLDER });
    expect(() => migrateInMaintenance(older, { expect: state })).toThrow(expect.objectContaining({ code: 'ORK_HOST_STATE_HELD' }));
    await service!.stop();
    expect(readdirSync(older.home).filter((e) => e.includes('backup'))).toEqual([]);
    expect(readdirSync(open)).toEqual([]);
    expect(inspected(older).expect).toEqual(state);
    // A newer ledger is never downgraded or migrated.
    const newer = makeRoots();
    initializeManagedService({ ...newer, migrations: LATER });
    const n2 = inspectManagedState(newer);
    expect(n2.classification).toBe('schema-newer');
    expect(() =>
      migrateInMaintenance(newer, { expect: { incarnation: n2.database!.incarnation, sequence: n2.database!.sequence, digest: n2.database!.digest } }),
    ).toThrow(/never downgrades/);
  });

  it('refuses an existing file, empty file or symlink at the backup path before any change', () => {
    const roots = makeRoots();
    initializeManagedService({ ...roots, migrations: OLDER });
    const { expect: state } = inspected(roots);
    const witness = witnessOf(roots);
    const dir = join(roots.home, '..', 'backups');
    mkdirSync(dir, { mode: 0o700 });
    const existing = join(dir, 'existing.db');
    writeFileSync(existing, 'keep me', { mode: 0o600 });
    const empty = join(dir, 'empty.db');
    writeFileSync(empty, '', { mode: 0o600 });
    const target = join(dir, 'target');
    writeFileSync(target, 'target', { mode: 0o600 });
    const link = join(dir, 'link.db');
    symlinkSync(target, link);
    for (const backupFile of [existing, empty, link]) {
      expect(() => migrateInMaintenance(roots, { expect: state, backupFile }), backupFile).toThrow(/never overwritten/);
    }
    expect(readFileSync(existing, 'utf8')).toBe('keep me');
    expect(readFileSync(empty, 'utf8')).toBe('');
    expect(readFileSync(target, 'utf8')).toBe('target');
    expect(inspected(roots).expect).toEqual(state);
    expect(witnessOf(roots)).toEqual(witness);
    // The same path, once free, is used exactly as named.
    const fresh = join(dir, 'fresh.db');
    expect(migrateInMaintenance(roots, { expect: state, backupFile: fresh }).backup.path).toBe(fresh);
  });

  it('the backup is owner-only under a permissive umask and holds state still in the WAL', async () => {
    const roots = makeRoots();
    initializeManagedService({ ...roots, migrations: OLDER });
    // One acknowledged transaction left in the WAL: a reader stays open so no checkpoint empties it.
    const witnessDir = retain(join(roots.hostState, WITNESS_DIR), 'dir', 'witness');
    const opened = ProtectedDatabase.open({ kind: 'service', path: dbPath(roots), witnessDir, migrations: OLDER });
    opened.database!.db.run('pragma wal_autocheckpoint = 0');
    const reader = new Database(dbPath(roots), { readonly: true });
    reader.query('select 1').get();
    opened.database!.transact((db) => {
      db.run("insert into maintenance_log (at, actor, action, detail) values ('t', 'fixture', 'in-wal', '{}')");
    });
    opened.database!.close();
    witnessDir.close();
    expect(statSync(`${dbPath(roots)}-wal`).size).toBeGreaterThan(0);
    const { expect: state } = inspected(roots);
    const backupFile = join(roots.home, 'umask.backup');
    const script = `
      import { migrateInMaintenance, SERVICE_MIGRATIONS } from ${JSON.stringify(MANAGED_STATE)};
      process.umask(0);
      const r = migrateInMaintenance({ ...${JSON.stringify(roots)}, migrations: SERVICE_MIGRATIONS }, { expect: ${JSON.stringify(state)}, backupFile: ${JSON.stringify(backupFile)} });
      process.stdout.write(JSON.stringify(r.backup));
    `;
    const out = await new Promise<string>((done) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
      let text = '';
      child.stdout.on('data', (c) => (text += c));
      child.on('close', () => done(text));
    });
    reader.close();
    expect(JSON.parse(out)).toMatchObject({ path: backupFile, ...state });
    expect(lstatSync(backupFile).mode & 0o777).toBe(0o600);
    const backup = new Database(backupFile, { readonly: true, safeIntegers: true, strict: true });
    expect(backup.query("select action from maintenance_log where action = 'in-wal'").all()).toHaveLength(1);
    expect(protectedStateDigest(backup, 'service')).toBe(state.digest);
    expect(backup.query<{ journal_mode: string }, []>('pragma journal_mode').get()!.journal_mode).toBe('delete');
    backup.close();
  });

  it('a database behind an acknowledged witness transaction is a restore, never a migration', async () => {
    const roots = makeRoots();
    initializeManagedService({ ...roots, migrations: OLDER });
    const { service } = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, migrations: OLDER });
    service!.metadata.transact((db) => {
      db.run("insert into maintenance_log (at, actor, action, detail) values ('t', 'fixture', 'acknowledged', '{}')");
    });
    await service!.stop();
    const acknowledged = witnessOf(roots);
    expect(acknowledged.committed).toBe(true);
    // The same file, put back to the state before that acknowledged transaction: an older copy in place.
    const db = new Database(dbPath(roots), { readwrite: true });
    db.run("delete from maintenance_log where action = 'acknowledged'");
    db.query('update ork_database set sequence = ?').run(acknowledged.previous!.sequence);
    db.close();
    const { report, expect: state } = inspected(roots);
    expect(state).toMatchObject({ sequence: acknowledged.previous!.sequence, digest: acknowledged.previous!.digest });
    expect(report.classification).toBe('schema-behind');
    expect(() => migrateInMaintenance(roots, { expect: state })).toThrow(/verified restore is required/);
    expect(readdirSync(roots.home).filter((e) => e.includes('backup'))).toEqual([]);
    expect(witnessOf(roots)).toEqual(acknowledged);
  });

  it('a witness that cannot be written commits nothing; a failed commit leaves maintenance that a rerun resolves', async () => {
    const roots = makeRoots();
    initializeManagedService({ ...roots, migrations: OLDER });
    const { expect: state } = inspected(roots);
    const failWitness: MigrationFaults = {
      witness: {
        beforeRename: () => {
          throw new Error('disk full (injected)');
        },
      },
    };
    expect(() => migrateInMaintenance({ ...roots, faults: failWitness }, { expect: state })).toThrow(
      expect.objectContaining({ code: ORK_WITNESS_WRITE }),
    );
    expect(inspected(roots).expect).toEqual(state);
    expect(witnessOf(roots).committed).toBe(true);

    const failCommit: MigrationFaults = {
      commit: () => {
        throw new Error('I/O error (injected)');
      },
    };
    expect(() => migrateInMaintenance({ ...roots, faults: failCommit }, { expect: state })).toThrow(
      expect.objectContaining({ code: ORK_RECOVERY_REQUIRED }),
    );
    expect(witnessOf(roots)).toMatchObject({ committed: false, schema: LATEST, previous: { sequence: state.sequence, digest: state.digest } });
    const start = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    expect(start.diagnosis.state).toBe('maintenance');
    const rerun = migrateInMaintenance(roots, { expect: inspected(roots).expect });
    expect(rerun.classification).toBe('consistent');
    expect(witnessOf(roots).sequence).toBeGreaterThan(state.sequence + 1);
  });

  it('a SIGKILL between witness and commit leaves maintenance and an unmigrated database; the rerun completes it', async () => {
    const { roots, graph } = await olderHomeWithGraph();
    const { expect: state } = inspected(roots);
    expect(await migrateAndDie(roots, state, 'beforeCommit')).toBeNull();
    expect(query<{ name: string }>(roots, 'select name from ork_migration_ledger').map((r) => r.name)).not.toContain('0002-named-keys-audit');
    expect(witnessOf(roots)).toMatchObject({ committed: false, schema: LATEST });
    const refused = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    expect(refused.diagnosis.state).toBe('maintenance');
    // A second crash in the same window is still recoverable.
    expect(await migrateAndDie(roots, inspected(roots).expect, 'beforeCommit')).toBeNull();
    const rerun = migrateInMaintenance(roots, { expect: inspected(roots).expect });
    expect(rerun.applied).toEqual(NEWER);
    const { diagnosis, service } = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    expect(diagnosis.state).toBe('ready');
    expect(service!.generation(graph.graphId)).toBe(graph.generation);
    await service!.stop();
  });

  it('a SIGKILL after the commit, before the confirmation, starts ready on the migrated state', async () => {
    const { roots, graph } = await olderHomeWithGraph();
    const { expect: state } = inspected(roots);
    expect(await migrateAndDie(roots, state, 'afterCommit')).toBeNull();
    expect(witnessOf(roots)).toMatchObject({ committed: false, schema: LATEST });
    const { diagnosis, service } = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    expect(diagnosis.reasons).toEqual([]);
    expect(diagnosis.state).toBe('ready');
    expect(service!.generation(graph.graphId)).toBe(graph.generation);
    await service!.stop();
  });
});
