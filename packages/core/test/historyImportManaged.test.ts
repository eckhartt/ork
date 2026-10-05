import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '../src/index.js';
import {
  SERVICE_MIGRATIONS,
  initializeManagedService,
  inspectManagedState,
  migrateInMaintenance,
  startManagedState,
} from '../src/managedState.js';
import { constrainArgs, importArgs, ORK_GIT_REFUSED, type ImportRequest } from '../src/supervised/managed.js';

/**
 * The managed primitives the initial history import adds (ticket
 * `01M44WRTJQ`, specification `01M44SZ5ZZ` §9, §10): the import's own closed
 * supervised capability, and service migration `0006-history-import` over a
 * home that already holds registrations.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const IMPORT = '01M46AAAAAAAAAAAAAAAAAAAAA';
const COMMIT = 'a'.repeat(40);

let box: string;
let n = 0;

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-import-managed-'));
});
afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

function graphRoot(): { root: string; bundle: string } {
  const root = join(box, `g${(n += 1)}`);
  mkdirSync(join(root, 'imports'), { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const bundle = join(root, 'imports', `${IMPORT}.bundle`);
  writeFileSync(bundle, 'bundle', { mode: 0o600 });
  return { root, bundle };
}

const refused = (request: unknown, root: string): string => {
  try {
    importArgs(request as ImportRequest, root, 'orchestrator');
  } catch (err) {
    expect((err as { code: string }).code).toBe(ORK_GIT_REFUSED);
    return (err as Error).message;
  }
  throw new Error(`not refused: ${JSON.stringify(request)}`);
};

describe('the import capability is a closed set of fixed invocations', () => {
  it('builds each invocation from the graph root and validated values only', () => {
    const { root, bundle } = graphRoot();
    expect(importArgs({ kind: 'unbundle', bundle }, root, 'orchestrator')).toEqual(['bundle', 'unbundle', bundle]);
    expect(importArgs({ kind: 'bundle-verify', bundle }, root, 'orchestrator')).toEqual(['bundle', 'verify', '--quiet', bundle]);
    // Create-only: the old value is the zero ID, so an existing ref is never moved.
    expect(importArgs({ kind: 'create-ref', ref: `refs/ork/import/${IMPORT}/heads/orchestrator`, revision: COMMIT }, root, 'orchestrator')).toEqual([
      'update-ref',
      '--no-deref',
      `refs/ork/import/${IMPORT}/heads/orchestrator`,
      COMMIT,
      '0'.repeat(40),
    ]);
    expect(importArgs({ kind: 'create-ref', ref: 'refs/heads/orchestrator', revision: COMMIT }, root, 'orchestrator')[2]).toBe('refs/heads/orchestrator');
    expect(importArgs({ kind: 'fsck' }, root, 'orchestrator')).toEqual(['fsck', '--full', '--no-dangling', '--no-progress']);
  });

  it('refuses any other bundle path, ref, revision or request', () => {
    const { root, bundle } = graphRoot();
    const other = graphRoot();
    expect(refused({ kind: 'unbundle', bundle: other.bundle }, root)).toContain('own imports');
    expect(refused({ kind: 'unbundle', bundle: join(root, 'imports', 'x.bundle') }, root)).toContain('own imports');
    expect(refused({ kind: 'unbundle', bundle: `${root}/imports/../imports/${IMPORT}.bundle` }, root)).toContain('own imports');
    expect(refused({ kind: 'unbundle', bundle: 'https://example.invalid/b.bundle' }, root)).toContain('own imports');
    const link = join(root, 'imports', '01M46BBBBBBBBBBBBBBBBBBBBB.bundle');
    symlinkSync(bundle, link);
    expect(refused({ kind: 'unbundle', bundle: link }, root)).toContain('owner-only plain');
    chmodSync(bundle, 0o644);
    expect(refused({ kind: 'bundle-verify', bundle }, root)).toContain('owner-only plain');
    for (const ref of ['refs/heads/main', 'refs/tags/v1', `refs/ork/import/${IMPORT}/tags/v1`, 'refs/ork/import/not-a-ulid/heads/x', `+refs/ork/import/${IMPORT}/heads/x`, `refs/ork/import/${IMPORT}/heads/../x`]) {
      expect(refused({ kind: 'create-ref', ref, revision: COMMIT }, root), ref).toContain('not an import ref');
    }
    expect(refused({ kind: 'create-ref', ref: 'refs/heads/orchestrator', revision: 'HEAD' }, root)).toContain('full object ID');
    expect(refused({ kind: 'commits', revisions: ['--all'] }, root)).toContain('full object ID');
    expect(refused({ kind: 'commits', revisions: [] }, root)).toContain('1 to 1000');
    expect(refused({ kind: 'fetch', url: 'file:///x' }, root)).toContain('unknown import request');
  });

  it('leaves the generic managed allowlist closed to bundle, fetch and ref writes', () => {
    const scope = { cwds: ['/r'], paths: ['/r/w'] };
    for (const args of [['bundle', 'unbundle', '/r/x.bundle'], ['fetch', '/src'], ['update-ref', 'refs/heads/orchestrator', COMMIT], ['fsck']]) {
      expect(() => constrainArgs(args, '/r', scope, IDENTITY), args.join(' ')).toThrow(/not allowlisted/);
    }
  });
});

describe.skipIf(!READY)('service migration 0006-history-import', () => {
  it('rebuilds graph_registration with every row intact, admits local-history, and adds the import binding', async () => {
    const base = join(box, `m${(n += 1)}`);
    mkdirSync(base, { mode: 0o700 });
    const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
    mkdirSync(roots.home, { mode: 0o700 });
    mkdirSync(roots.hostState, { mode: 0o700 });
    // Every migration before 0006: later ones (0007 checkpoints) follow it in the same maintenance run.
    const OLDER = SERVICE_MIGRATIONS.slice(0, SERVICE_MIGRATIONS.findIndex((m) => m.name === '0006-history-import'));
    initializeManagedService({ ...roots, migrations: OLDER });
    const { service } = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, migrations: OLDER });
    service!.metadata.transact((db) => {
      db.run(
        `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage,
           import_id, import_mode, verification_health, registered_at, publication_ref)
         values ('01M46CCCCCCCCCCCCCCCCCCCCC', 'github', '1001', 'acme', 'plans', '7001', 'active', 'enrolled', '01M46DDDDDDDDDDDDDDDDDDDDD', 'new-graph', 'healthy', 't', 'refs/heads/ork-graph')`,
      );
      expect(() =>
        db.run(
          `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage,
             import_id, import_mode, verification_health, registered_at) values ('01M46EEEEEEEEEEEEEEEEEEEEE', 'github', '1002', 'a', 'b', '7001', 'staging', 'reserved', '01M46FFFFFFFFFFFFFFFFFFFFF', 'local-history', 'healthy', 't')`,
        ),
      ).toThrow(/CHECK/);
    });
    await service!.stop();
    const read = (sql: string) => {
      const db = new Database(join(roots.home, 'service.db'), { readonly: true });
      try {
        return db.query(sql).all();
      } finally {
        db.close();
      }
    };
    const before = read('select * from graph_registration');

    const inspected = inspectManagedState(roots);
    const migrated = migrateInMaintenance(roots, {
      expect: { incarnation: inspected.database!.incarnation, sequence: inspected.database!.sequence, digest: inspected.database!.digest },
    });
    expect(migrated.applied).toEqual(SERVICE_MIGRATIONS.slice(OLDER.length).map((m) => m.name));
    expect(migrated.applied[0]).toBe('0006-history-import');
    // Every row and column intact; later migrations (0007) may add columns beside them.
    const after = read('select * from graph_registration') as Array<Record<string, unknown>>;
    expect(after.map((row) => Object.fromEntries(Object.keys((before as Array<Record<string, unknown>>)[0]!).map((k) => [k, row[k]])))).toEqual(before);

    const again = await startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });
    expect(again.diagnosis.state).toBe('ready');
    again.service!.metadata.transact((db) => {
      db.run(
        `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage,
           import_id, import_mode, verification_health, registered_at) values ('01M46EEEEEEEEEEEEEEEEEEEEE', 'github', '1002', 'a', 'b', '7001', 'staging', 'reserved', '01M46FFFFFFFFFFFFFFFFFFFFF', 'local-history', 'healthy', 't')`,
      );
      db.run(
        `insert into graph_import (graph_id, import_id, manifest_digest, source_head, bundle_sha256, phase, bound_at)
         values ('01M46EEEEEEEEEEEEEEEEEEEEE', '01M46FFFFFFFFFFFFFFFFFFFFF', 'd', '${COMMIT}', 'b', 'bound', 't')`,
      );
      // A phase past copying names its heads; one repository is still one registration.
      expect(() => db.run("update graph_import set phase = 'enrolled' where graph_id = '01M46EEEEEEEEEEEEEEEEEEEEE'")).toThrow(/CHECK/);
      expect(() =>
        db.run(
          `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage,
             import_id, import_mode, verification_health, registered_at) values ('01M46GGGGGGGGGGGGGGGGGGGGG', 'github', '1001', 'a', 'b', '7001', 'staging', 'reserved', '01M46HHHHHHHHHHHHHHHHHHHHH', 'local-history', 'healthy', 't')`,
        ),
      ).toThrow(/UNIQUE/);
    });
    await again.service!.stop();
  });
});
