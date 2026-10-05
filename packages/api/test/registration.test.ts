import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore, SERVER_AUTHORITY_CAPABILITY, SERVER_MANIFEST_FORMAT, newUlid, serviceHostPath } from '@ork/core';
import { WITNESS_DIR, initializeManagedService, type ManagedStateService } from '@ork/core/managed-state';
import { parseGraphList } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  GateControl,
  GraphRegistry,
  ORK_DUPLICATE_REGISTRATION,
  startApiService,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * GitHub repository registration with stable identity and explicit reconnect
 * (ticket `01M44WQQWG`, specification `01M44SZ5ZZ` §2, §9, §10, §11).
 *
 * Real managed homes throughout — protected SQLite metadata and witness, the
 * native supervised runner, Git >= 2.42, real format-4 stores, the real
 * administrator socket and HTTP ingress — with a disposable in-memory GitHub
 * (`githubFixture.ts`) standing in for the App. No real GitHub account, App,
 * installation, token or repository is touched.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };

let box: string;
let n = 0;
const running: ApiService[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-registration-'));
});

afterAll(async () => {
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

interface Roots {
  home: string;
  hostState: string;
}

function makeRoots(): Roots {
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  return roots;
}

async function start(roots: Roots, github: FakeGitHub | undefined, extra: Partial<ApiServiceOptions> = {}): Promise<ApiService> {
  const { service, diagnosis } = await startApiService({
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    ...(github === undefined ? {} : { github }),
    reconcileIntervalMs: 0,
    ...extra,
  });
  expect(diagnosis.reasons, JSON.stringify(diagnosis.reasons)).toEqual([]);
  running.push(service!);
  return service!;
}

async function fresh(github: FakeGitHub, extra: Partial<ApiServiceOptions> = {}) {
  const roots = makeRoots();
  initializeManagedService(roots);
  return { roots, service: await start(roots, github, extra) };
}

async function stop(service: ApiService): Promise<void> {
  await service.stop();
  running.splice(running.indexOf(service), 1);
}

const admin = (roots: Roots, command: AdminCommand, args: Record<string, unknown> = {}) =>
  adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);

async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string; details?: Record<string, unknown> }> {
  try {
    await p;
  } catch (err) {
    return err as { code: string; message: string; details?: Record<string, unknown> };
  }
  throw new Error('expected a refusal');
}

/** A GitHub with installation 7001 granting three repositories; none registered. */
function github(): FakeGitHub {
  return new FakeGitHub()
    .install('7001')
    .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' })
    .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'tools' })
    .grant('7001', { repositoryId: '1003', owner: 'someone', name: 'plans', fork: true, parentRepositoryId: '1001' });
}

function rows<T>(roots: Roots, sql: string): T[] {
  const db = new Database(join(roots.home, 'service.db'), { readonly: true });
  try {
    return db.query(sql).all() as T[];
  } finally {
    db.close();
  }
}

function http(service: ApiService, path: string, token: string, method = 'GET', body?: string): Promise<{ status: number; json: any }> {
  return new Promise((done, fail) => {
    const socket = connect(service.http.port, '127.0.0.1');
    const lines = [`${method} ${path} HTTP/1.1`, `Host: 127.0.0.1:${service.http.port}`, 'Connection: close', `Authorization: Bearer ${token}`];
    if (body !== undefined) lines.push('Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`);
    const chunks: Buffer[] = [];
    socket.on('connect', () => socket.write(`${lines.join('\r\n')}\r\n\r\n${body ?? ''}`));
    socket.on('data', (c) => chunks.push(c));
    socket.on('error', fail);
    socket.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const [head = '', ...rest] = text.split('\r\n\r\n');
      let payload = rest.join('\r\n\r\n');
      if (/transfer-encoding: chunked/i.test(head)) {
        let out = '';
        for (;;) {
          const nl = payload.indexOf('\r\n');
          const size = parseInt(payload.slice(0, nl), 16);
          if (!size) break;
          out += payload.slice(nl + 2, nl + 2 + size);
          payload = payload.slice(nl + 2 + size + 2);
        }
        payload = out;
      }
      done({ status: Number(head.split(' ')[1]), json: JSON.parse(payload) });
    });
  });
}

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const repoOf = (roots: Roots, graphId: string): string => join(roots.home, 'graphs', graphId, 'repo');
const headOf = (roots: Roots, graphId: string): string => git(repoOf(roots, graphId), 'rev-parse', 'refs/heads/orchestrator');
const manifestOf = (roots: Roots, graphId: string): any => JSON.parse(git(repoOf(roots, graphId), 'cat-file', 'blob', 'refs/heads/orchestrator:manifest.json'));

async function registerActive(service: ApiService, repository: string) {
  const reg = await service.registry.register(ADMIN, { repository });
  const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
  return { graphId: reg.registration.graphId, reg, act };
}

describe.skipIf(!READY)('App access alone enrolls nothing; duplicates refuse transactionally', () => {
  it('a service whose App grants repositories has no graph until one is explicitly registered', async () => {
    const gh = github();
    const { roots, service } = await fresh(gh);
    const key = service.keys.issue(ADMIN, { name: 'reader', tier: 'read' });
    expect(await service.registry.reconcile()).toEqual([]); // background access checks: nothing to check, nothing enrolled
    expect(service.registry.list()).toEqual([]);
    expect(rows(roots, 'select graph_id from graph_enrollment')).toEqual([]);
    expect(readdirSync(join(roots.home, 'graphs'))).toEqual([]);
    expect(parseGraphList((await http(service, '/v1/graphs', key.token)).json.result).graphs).toEqual([]);
    expect(await admin(roots, 'graphs.list')).toEqual({ graphs: [] });
    // Restart with the App still granting everything: still nothing.
    await stop(service);
    const again = await start(roots, gh);
    expect(again.registry.list()).toEqual([]);
  });

  it('refuses duplicates by stable repository ID across staged, verified, active, suspended and renamed registrations', async () => {
    const gh = github();
    const { roots, service } = await fresh(gh);
    const first = await service.registry.register(ADMIN, { repository: 'acme/plans' });
    const graphId = first.registration.graphId;
    expect(first.registration).toMatchObject({ repositoryId: '1001', lifecycle: 'verified', accessState: 'connected', storage: 'enrolled' });

    const expectDuplicate = async (repository: string, state: string) => {
      const before = service.registry.get(graphId);
      const refused = await refusal(admin(roots, 'graphs.register', { repository }));
      expect(refused.code, state).toBe(ORK_DUPLICATE_REGISTRATION);
      expect(refused.details).toMatchObject({ graphId, repositoryId: '1001' });
      expect(service.registry.get(graphId), state).toEqual(before);
      return refused;
    };
    // verified, by name and by stable ID, any case
    await expectDuplicate('acme/plans', 'verified by name');
    await expectDuplicate('ACME/Plans', 'verified, other case');
    await expectDuplicate('1001', 'verified by ID');
    // active
    await service.registry.activate(ADMIN, { graph: graphId });
    await expectDuplicate('1001', 'active');
    // renamed on GitHub: the new name is the same stable repository
    gh.move('1001', { name: 'roadmap' });
    await service.registry.reconcile();
    expect(service.registry.get(graphId)).toMatchObject({ displayName: 'roadmap', repositoryId: '1001' });
    await expectDuplicate('acme/roadmap', 'renamed, new name');
    // suspended — even with the App's access gone, a duplicate is refused, never reconnected
    await service.registry.disconnect(ADMIN, { graph: graphId });
    const suspended = await expectDuplicate('1001', 'suspended');
    expect(suspended.details).toMatchObject({ accessState: 'suspended', hint: 'reconnect' });
    gh.revoke('7001', '1001');
    await expectDuplicate('1001', 'suspended, access gone');
    expect(service.registry.get(graphId)!.accessState).toBe('suspended'); // still suspended, not reconnected

    // One registration, one graph, one store; every refusal audited.
    expect(rows(roots, 'select graph_id from graph_registration')).toEqual([{ graph_id: graphId }]);
    expect(rows(roots, 'select graph_id from graph_enrollment')).toEqual([{ graph_id: graphId }]);
    const refusals = service.keys.audit().filter((a) => a.action === 'graph.register' && a.outcome === 'refused');
    expect(refusals.length).toBe(7);
    expect(refusals.every((a) => a.error_code === ORK_DUPLICATE_REGISTRATION && a.graph_id === graphId)).toBe(true);
  });

  it('the uniqueness is the database’s own: a second row for one repository cannot exist', async () => {
    const { roots, service } = await fresh(github());
    await service.registry.register(ADMIN, { repository: 'acme/plans' });
    expect(() =>
      service.managed.metadata.transact((db) => {
        db.query(
          `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, storage,
             import_id, import_mode, verification_health, registered_at) values (?, 'github', '1001', 'x', 'y', '7001', 'staging', 'reserved', ?, 'new-graph', 'healthy', 'now')`,
        ).run(newUlid(), newUlid());
      }),
    ).toThrow(/UNIQUE/);
    expect(rows(roots, 'select count(*) as c from graph_registration')).toEqual([{ c: 1 }]);
  });

  it('an interrupted registration keeps its reservation and store; a retry with the same import ID resumes it, a new request does not', async () => {
    const gh = github();
    const { roots, service } = await fresh(gh);
    // Interrupt between the store's creation and its enrollment: the store is
    // on disk, the enrolling transaction rolls back.
    const interrupting = new GraphRegistry({
      managed: {
        ...service.managed,
        metadata: service.managed.metadata,
        enrollNewGraph: (options) =>
          service.managed.enrollNewGraph({
            ...options,
            alongside: () => {
              throw new Error('injected: process died before the enrolling transaction committed');
            },
          }),
      } as ManagedStateService,
      gate: service.gate,
      keys: service.keys,
      connector: gh,
    });
    const interrupted = await refusal(interrupting.register(ADMIN, { repository: 'acme/plans' }));
    expect(interrupted.code).toBe('ORK_RECOVERY_REQUIRED');
    const [staged] = service.registry.list();
    expect(staged).toMatchObject({ repositoryId: '1001', lifecycle: 'needs-recovery', lifecycleReason: 'storage-interrupted', storage: 'started' });
    expect(interrupted.details).toEqual({ graphId: staged!.graphId, importId: staged!.importId });
    const graphId = staged!.graphId;
    const root = join(roots.home, 'graphs', graphId);
    const seed = headOf(roots, graphId);
    const inode = statSync(root).ino;
    expect(rows(roots, 'select graph_id from graph_enrollment')).toEqual([]);
    expect(service.managed.diagnosis().graphs[graphId]).toBeUndefined();

    // An orphan nobody reserved, beside it: never touched.
    mkdirSync(join(roots.home, 'graphs', 'orphan-left-by-someone'), { mode: 0o700 });
    writeFileSync(join(roots.home, 'graphs', 'orphan-left-by-someone', 'keep.txt'), 'evidence');

    // A new request for the same repository is a duplicate naming the import to retry.
    const dup = await refusal(service.registry.register(ADMIN, { repository: 'acme/plans' }));
    expect(dup.code).toBe(ORK_DUPLICATE_REGISTRATION);
    expect(dup.details).toMatchObject({ graphId, hint: `retry with importId ${staged!.importId}` });
    // An import ID nobody reserved is not a retry.
    expect((await refusal(service.registry.register(ADMIN, { importId: newUlid() }))).code).toBe('ORK_NOT_FOUND');

    // Restart: the reservation, its reason and the store are all still there.
    await stop(service);
    const again = await start(roots, gh);
    expect(again.registry.get(graphId)).toMatchObject({ lifecycle: 'needs-recovery', storage: 'started', importId: staged!.importId });
    expect(again.managed.diagnosis().orphans).toEqual([graphId, 'orphan-left-by-someone'].sort());

    // Resume by import ID: the very store is validated and enrolled — not replaced.
    const resumed = await again.registry.register(ADMIN, { importId: staged!.importId });
    expect(resumed.registration).toMatchObject({ graphId, importId: staged!.importId, lifecycle: 'verified', storage: 'enrolled' });
    expect(headOf(roots, graphId)).toBe(seed);
    expect(statSync(root).ino).toBe(inode);
    expect(readFileSync(join(roots.home, 'graphs', 'orphan-left-by-someone', 'keep.txt'), 'utf8')).toBe('evidence');
    expect(again.registry.history(graphId).map((e) => e.event)).toEqual([
      'reserved',
      'storage-started',
      'needs-recovery',
      'resumed',
      'store-enrolled',
      'verified',
    ]);
    // A retry of a verified import has nothing to resume.
    expect((await refusal(again.registry.register(ADMIN, { importId: staged!.importId }))).code).toBe('ORK_OBJECT_CONFLICT');
  });

  it('an interrupted store that is not a clean fresh seed stays for inspection; the retry refuses into needs-recovery', async () => {
    const gh = github();
    const { roots, service } = await fresh(gh);
    const interrupting = new GraphRegistry({
      managed: {
        ...service.managed,
        enrollNewGraph: (options) =>
          service.managed.enrollNewGraph({
            ...options,
            alongside: () => {
              throw new Error('injected');
            },
          }),
      } as ManagedStateService,
      gate: service.gate,
      keys: service.keys,
      connector: gh,
    });
    await refusal(interrupting.register(ADMIN, { repository: 'acme/tools' }));
    const [staged] = service.registry.list();
    const stray = join(roots.home, 'graphs', staged!.graphId, 'repo', '.git', 'ork', 'worktree', 'nodes', 'stray.md');
    writeFileSync(stray, 'unknown');
    const refused = await refusal(service.registry.register(ADMIN, { importId: staged!.importId }));
    expect(refused.code).toBe('ORK_RECOVERY_REQUIRED');
    expect(service.registry.get(staged!.graphId)).toMatchObject({ lifecycle: 'needs-recovery', storage: 'started' });
    expect(readFileSync(stray, 'utf8')).toBe('unknown');
    expect(rows(roots, 'select graph_id from graph_enrollment')).toEqual([]);
  });
});

describe.skipIf(!READY)('explicit graph, service and node addressing; rename, transfer and forks', () => {
  it('rename and transfer keep the graph after access checks; a fork is its own graph; matching node IDs stay apart', async () => {
    const gh = github().install('7002');
    const { roots, service } = await fresh(gh);
    const a = await registerActive(service, 'acme/plans');
    const fork = await registerActive(service, 'someone/plans');
    expect(fork.graphId).not.toBe(a.graphId);
    expect(fork.reg.registration).toMatchObject({ repositoryId: '1003', forkOf: '1001' });
    expect(a.reg.registration.forkOf).toBeNull();

    // Both graphs hold a node under the same full ID; each is addressed by its graph.
    const nodeId = newUlid();
    for (const [graphId, title] of [
      [a.graphId, 'in the original'],
      [fork.graphId, 'in the fork'],
    ] as const) {
      const store = await service.managed.graph(graphId).store({ serverAuthority: { serviceId: service.managed.serviceId, graphId } });
      const before = headOf(roots, graphId);
      const outcome = await store.serverCreateNode(nodeId, { type: 'feature', title }, {
        operationId: `op-${graphId}`,
        operation: 'create',
        actorId: 'fixture-actor',
        generation: service.managed.generation(graphId),
        requestDigest: 'digest-fixture',
      });
      expect(outcome.outcome).toBe('committed');
      service.managed.recordAcceptedHead(graphId, before, headOf(roots, graphId));
    }
    const read = async (graphId: string) =>
      (await (await service.managed.graph(graphId).store({ serverAuthority: { serviceId: service.managed.serviceId, graphId } })).load(true)).nodes.get(nodeId)?.fm
        .title;
    expect(await read(a.graphId)).toBe('in the original');
    expect(await read(fork.graphId)).toBe('in the fork');
    expect(manifestOf(roots, a.graphId).authority).toEqual({ serviceId: service.managed.serviceId, graphId: a.graphId });

    const generation = service.managed.generation(a.graphId);
    const head = headOf(roots, a.graphId);
    // Rename: display metadata only.
    gh.move('1001', { name: 'roadmap' });
    expect(await service.registry.reconcile(a.graphId)).toEqual([{ graphId: a.graphId, evidence: 'granted', changed: ['renamed'] }]);
    // Transfer to another owner under another installation: access is checked
    // where the repository is granted now, then the same graph continues.
    gh.move('1001', { owner: 'acme-labs', installationId: '7002' });
    expect(await service.registry.reconcile(a.graphId)).toEqual([
      { graphId: a.graphId, evidence: 'granted', changed: ['transferred', 'installation'] },
    ]);
    expect(service.registry.get(a.graphId)).toMatchObject({
      graphId: a.graphId,
      repositoryId: '1001',
      displayOwner: 'acme-labs',
      displayName: 'roadmap',
      installationId: '7002',
      lifecycle: 'active',
      accessState: 'connected',
    });
    expect([service.managed.generation(a.graphId), headOf(roots, a.graphId)]).toEqual([generation, head]);
    const key = service.keys.issue(ADMIN, { name: 'reader', tier: 'read' });
    expect(parseGraphList((await http(service, '/v1/graphs', key.token)).json.result).graphs).toEqual(
      [
        { graphId: a.graphId, displayName: 'acme-labs/roadmap', availability: 'available' },
        { graphId: fork.graphId, displayName: 'someone/plans', availability: 'available' },
      ].sort((x, y) => (x.graphId < y.graphId ? -1 : 1)),
    );
    // A transfer to where the App is not installed is authoritative loss: suspended, kept.
    gh.uninstall('7002');
    expect(await service.registry.reconcile(a.graphId)).toEqual([
      { graphId: a.graphId, evidence: 'not-granted', reason: 'not-installed', changed: ['suspended'] },
    ]);
    expect(service.registry.get(a.graphId)).toMatchObject({ accessState: 'suspended', accessReason: 'access-removed', repositoryId: '1001' });
    expect(await read(fork.graphId)).toBe('in the fork');
    expect(service.directory.availability(fork.graphId)).toEqual({ available: true });
  });
});

describe.skipIf(!READY)('staging → verified → active under exclusive ownership, format 4', () => {
  it('a new disposable graph activates once with a fresh opaque generation; ordinary restart preserves it', async () => {
    const gh = github();
    const { roots, service } = await fresh(gh);
    const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
    const graphId = reg.registration.graphId;
    const staged = service.managed.generation(graphId);
    expect(reg.registration.lifecycle).toBe('verified');
    // Not served while verified.
    const key = service.keys.issue(ADMIN, { name: 'rw', tier: 'read-write' });
    expect(parseGraphList((await http(service, '/v1/graphs', key.token)).json.result).graphs).toEqual([
      { graphId, displayName: 'acme/plans', availability: 'unavailable', reason: 'staging' },
    ]);
    expect((await http(service, `/v1/graphs/${graphId}/operations/snapshot`, key.token, 'POST', '{}')).json.error.code).toBe('ORK_UNAVAILABLE');

    // The format-4 server-required manifest, naming this service and graph, and no secret.
    expect(manifestOf(roots, graphId)).toEqual({
      format: SERVER_MANIFEST_FORMAT,
      requires: [SERVER_AUTHORITY_CAPABILITY],
      authority: { serviceId: service.managed.serviceId, graphId },
    });
    expect(rows(roots, `select format from graph_enrollment`)).toEqual([{ format: 4 }]);

    // Exclusive ownership: a second service on the same home cannot even start, let alone activate.
    const second = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, github: gh, reconcileIntervalMs: 0 });
    expect(second.service).toBeNull();
    expect(second.diagnosis.state).toBe('held-by-survivors');

    const act = await admin(roots, 'graphs.activate', { graph: graphId }) as any;
    expect(act.registration).toMatchObject({ lifecycle: 'active', accessState: 'connected' });
    expect(act.generation).toMatch(/^[0-9a-f]{64}$/);
    expect(act.generation).not.toBe(staged);
    expect(act.format).toEqual({
      manifestFormat: 4,
      requires: ['server-authority'],
      processFencing: false,
      note: expect.stringContaining('does not stop, drain or fence any process'),
    });
    expect(service.managed.generation(graphId)).toBe(act.generation);
    expect(parseGraphList((await http(service, '/v1/graphs', key.token)).json.result).graphs).toEqual([
      { graphId, displayName: 'acme/plans', availability: 'available' },
    ]);
    // A second activation, or one of a staging, suspended or recovering graph, refuses.
    expect((await refusal(admin(roots, 'graphs.activate', { graph: graphId }))).code).toBe('ORK_OBJECT_CONFLICT');

    await stop(service);
    const again = await start(roots, gh);
    expect(again.managed.generation(graphId)).toBe(act.generation);
    expect(again.managed.diagnosis().graphs[graphId]!.state).toBe('ready');
    expect(again.registry.get(graphId)).toMatchObject({ lifecycle: 'active', accessState: 'connected' });
    expect(again.directory.availability(graphId)).toEqual({ available: true });
  });

  it('activation needs positive evidence and a store that still checks', async () => {
    const gh = github();
    const { roots, service } = await fresh(gh);
    const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
    const graphId = reg.registration.graphId;
    gh.degraded = 'timeout';
    expect((await refusal(service.registry.activate(ADMIN, { graph: graphId }))).code).toBe('ORK_UNAVAILABLE');
    gh.degraded = null;
    writeFileSync(join(repoOf(roots, graphId), '.git', 'ork', 'worktree', 'stray.txt'), 'x');
    expect((await refusal(service.registry.activate(ADMIN, { graph: graphId }))).code).toBe('ORK_RECOVERY_REQUIRED');
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'needs-recovery', activatedAt: null });
    expect(service.directory.availability(graphId)).toEqual({ available: false, reason: 'needs-recovery' });
  });
});

describe.skipIf(!READY)('server-required format 4 against local and older entrypoints', () => {
  async function serverRepo(): Promise<{ dir: string; remote: string }> {
    const dir = join(box, `local-${(n += 1)}`);
    mkdirSync(dir);
    git(dir, 'init', '--quiet', '--initial-branch=main');
    git(dir, 'config', 'user.email', 'fixture@ork.invalid');
    git(dir, 'config', 'user.name', 'fixture');
    await OrkStore.init(dir, { serverAuthority: { serviceId: 'svc-fixture', graphId: newUlid() } });
    const remote = join(box, `clone-${(n += 1)}`);
    git(box, 'clone', '--quiet', '--no-checkout', dir, remote);
    return { dir, remote };
  }

  it('a local entrypoint refuses a server-authority branch before claiming a worktree or branch', async () => {
    const { dir, remote } = await serverRepo();
    git(dir, 'worktree', 'remove', '--force', join(dir, '.git', 'ork', 'worktree'));
    for (const open of [() => OrkStore.open(dir), () => OrkStore.openUnchecked(dir), () => OrkStore.openClassified(dir), () => OrkStore.init(dir)]) {
      const worktrees = git(dir, 'worktree', 'list');
      const refused = await refusal(open());
      expect(refused.code).toBe('ORK_SERVER_AUTHORITY_REQUIRED');
      expect(git(dir, 'worktree', 'list')).toBe(worktrees);
    }
    // Only a remote copy of the branch: no local branch is made for it.
    expect((await refusal(OrkStore.open(remote))).code).toBe('ORK_SERVER_AUTHORITY_REQUIRED');
    expect(git(remote, 'branch', '--list', 'orchestrator')).toBe('');
  });

  it('the server opens it only as that exact authority', async () => {
    const { dir } = await serverRepo();
    const manifest = JSON.parse(git(dir, 'cat-file', 'blob', 'refs/heads/orchestrator:manifest.json'));
    const store = await OrkStore.open(dir, { serverAuthority: manifest.authority });
    expect(store.format).toBe(4);
    expect((await refusal(OrkStore.open(dir, { serverAuthority: { ...manifest.authority, graphId: newUlid() } }))).code).toBe(
      'ORK_GRAPH_FORMAT_UNSUPPORTED',
    );
    // A format-3 branch is never taken for a server graph.
    const local = join(box, `plain-${(n += 1)}`);
    mkdirSync(local);
    git(local, 'init', '--quiet');
    await OrkStore.init(local);
    expect((await refusal(OrkStore.open(local, { serverAuthority: manifest.authority }))).code).toBe('ORK_GRAPH_FORMAT_UNSUPPORTED');
    expect((await OrkStore.open(local)).format).toBe(3); // ordinary local behaviour unchanged
  });

  it('the reviewed base build (298a9ab) rejects format 4 as above its ceiling', async () => {
    const base = join(box, 'base-298a9ab');
    mkdirSync(base);
    const root = git(process.cwd(), 'rev-parse', '--show-toplevel');
    for (const file of ['format', 'defaults', 'protocol', 'types']) {
      writeFileSync(join(base, `${file}.ts`), git(root, 'show', `298a9abddbed376524d5863ab38434014f5cde1f:packages/core/src/${file}.ts`));
    }
    const old = (await import(join(base, 'format.ts'))) as typeof import('@ork/core');
    expect(old.classifyFormat(4)).toBe('unsupported');
    expect(() => old.assertFormatServable(4)).toThrow(expect.objectContaining({ code: 'ORK_GRAPH_FORMAT_UNSUPPORTED' }));
    expect(old.classifyFormat(3)).toBe('current');
  });
});

describe.skipIf(!READY)('access and verification health are distinct', () => {
  for (const reason of ['timeout', 'rate-limited', 'provider-error', 'transport', 'token-unavailable', 'indeterminate'] as const) {
    it(`${reason}: verification degrades, a connected graph keeps serving and committing`, async () => {
      const gh = github();
      const { service } = await fresh(gh);
      const { graphId } = await registerActive(service, 'acme/plans');
      const rw = service.keys.issue(ADMIN, { name: 'writer', tier: 'read-write' });
      gh.degraded = reason;
      expect(await service.registry.reconcile()).toEqual([{ graphId, evidence: 'degraded', reason, changed: ['health'] }]);
      expect(service.registry.get(graphId)).toMatchObject({ accessState: 'connected', verificationHealth: 'degraded', verificationReason: reason });
      expect(parseGraphList((await http(service, '/v1/graphs', rw.token)).json.result).graphs[0]).toMatchObject({ availability: 'available' });
      // The final authorization gate still admits a write's transition to committing.
      const principal = service.keys.authenticate(rw.token);
      expect(await service.authorizer.finalCheck(principal, graphId, 'w', () => 'committing')).toBe('committing');
      // Repeated degradation writes nothing more.
      expect((await service.registry.reconcile())[0]!.changed).toEqual([]);
      // A new registration needs positive evidence: nothing is reserved.
      const refused = await refusal(service.registry.register(ADMIN, { repository: 'acme/tools' }));
      expect([refused.code, refused.details]).toEqual(['ORK_UNAVAILABLE', { verification: 'degraded', reason }]);
      expect(service.registry.list().map((r) => r.repositoryId)).toEqual(['1001']);
      // A positive check clears degraded health.
      gh.degraded = null;
      expect(await service.registry.reconcile()).toEqual([{ graphId, evidence: 'granted', changed: ['health'] }]);
      expect(service.registry.get(graphId)).toMatchObject({ verificationHealth: 'healthy', verificationReason: null });
    });
  }
});

describe.skipIf(!READY)('disconnect and verified removal suspend durably; only explicit reconnect restores', () => {
  it('suspension preserves identity and history, survives restart and positive polling; reconnect rechecks the same repository', async () => {
    const gh = github();
    const { roots, service } = await fresh(gh);
    const { graphId, act } = await registerActive(service, 'acme/plans');
    const rw = service.keys.issue(ADMIN, { name: 'writer', tier: 'read-write' });
    const head = headOf(roots, graphId);

    const disconnected = (await admin(roots, 'graphs.disconnect', { graph: graphId })) as any;
    expect(disconnected).toMatchObject({ graphId, repositoryId: '1001', accessState: 'suspended', accessReason: 'disconnected', lifecycle: 'active' });
    expect((await http(service, `/v1/graphs/${graphId}/operations/snapshot`, rw.token, 'POST', '{}')).status).toBe(423);
    expect(parseGraphList((await http(service, '/v1/graphs', rw.token)).json.result).graphs).toEqual([
      { graphId, displayName: 'acme/plans', availability: 'unavailable', reason: 'suspended' },
    ]);

    // Positive polling never reopens it.
    expect(await service.registry.reconcile()).toEqual([{ graphId, evidence: 'granted', changed: [] }]);
    expect(service.registry.get(graphId)!.accessState).toBe('suspended');

    // Durable: restart, still suspended, still the same graph, head and generation.
    await stop(service);
    const again = await start(roots, gh);
    expect(again.registry.get(graphId)).toMatchObject({ accessState: 'suspended', accessReason: 'disconnected' });
    expect(again.directory.availability(graphId)).toEqual({ available: false, reason: 'suspended' });
    expect(await again.registry.reconcile()).toEqual([{ graphId, evidence: 'granted', changed: [] }]);
    expect(again.registry.get(graphId)!.accessState).toBe('suspended');
    expect([headOf(roots, graphId), again.managed.generation(graphId)]).toEqual([head, act.generation]);

    // Reconnect names the same repository or none; another one refuses.
    const other = await refusal(admin(roots, 'graphs.reconnect', { graph: graphId, repository: 'acme/tools' }));
    expect(other.code).toBe('ORK_OBJECT_CONFLICT');
    expect((await refusal(admin(roots, 'graphs.reconnect', { graph: graphId, repository: '1002' }))).code).toBe('ORK_OBJECT_CONFLICT');
    expect((await refusal(admin(roots, 'graphs.reconnect', { graph: graphId, importId: newUlid() }))).code).toBe('ORK_VALIDATION');
    // It needs positive evidence.
    gh.degraded = 'provider-error';
    expect((await refusal(admin(roots, 'graphs.reconnect', { graph: graphId }))).code).toBe('ORK_UNAVAILABLE');
    gh.degraded = null;
    gh.revoke('7001', '1001');
    expect((await refusal(admin(roots, 'graphs.reconnect', { graph: graphId }))).code).toBe('ORK_SCOPE_DENIED');
    expect(again.registry.get(graphId)!.accessState).toBe('suspended');
    gh.grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
    const reconnected = (await admin(roots, 'graphs.reconnect', { graph: graphId, repository: 'acme/plans' })) as any;
    expect(reconnected).toMatchObject({ graphId, accessState: 'connected', lifecycle: 'active', verificationHealth: 'healthy' });
    // No import, no new store, no new generation: the same graph is back.
    expect(rows(roots, 'select graph_id from graph_enrollment')).toEqual([{ graph_id: graphId }]);
    expect([headOf(roots, graphId), again.managed.generation(graphId)]).toEqual([head, act.generation]);
    const rw2 = again.keys.issue(ADMIN, { name: 'writer2', tier: 'read-write' });
    expect(parseGraphList((await http(again, '/v1/graphs', rw2.token)).json.result).graphs[0]).toMatchObject({ availability: 'available' });
    expect(again.registry.history(graphId).map((e) => e.event)).toEqual([
      'reserved',
      'storage-started',
      'store-enrolled',
      'verified',
      'activated',
      'suspended',
      'reconnected',
    ]);
  });

  it('verified removal suspends inside the gate, after a write that already crossed the cutoff and before one that has not', async () => {
    const gh = github();
    const control = new GateControl();
    const { service } = await fresh(gh, { gateHooks: control.hooks });
    const { graphId } = await registerActive(service, 'acme/plans');
    const rw = service.keys.issue(ADMIN, { name: 'writer', tier: 'read-write' });
    const principal = service.keys.authenticate(rw.token);

    // A write that transitioned first finishes; the suspension waits for the gate.
    const transitioned = control.hold('commit', 'transitioned', 'first');
    const first = service.authorizer.finalCheck(principal, graphId, 'first', () => 'committing');
    await transitioned.reached;
    gh.revoke('7001', '1001');
    const queued = control.hold('suspend', 'queued', graphId);
    const removal = service.registry.reconcile();
    await queued.reached;
    queued.release();
    // Let the released suspension take its place in the gate's queue (microtasks only; no timer race).
    await new Promise((r) => setImmediate(r));
    // A write queued behind the suspension is refused with no effect.
    const held = control.hold('commit', 'queued', 'second');
    const second = service.authorizer.finalCheck(principal, graphId, 'second', () => 'committing');
    await held.reached;
    held.release();
    transitioned.release();
    expect(await first).toBe('committing');
    expect(await removal).toEqual([{ graphId, evidence: 'not-granted', reason: 'not-selected', changed: ['suspended'] }]);
    expect((await refusal(second)).code).toBe('ORK_GRAPH_SUSPENDED');
    expect(control.log.filter((e) => e.point === 'entered').map((e) => `${e.kind}:${e.label}`)).toEqual([
      `commit:first`,
      `suspend:${graphId}`,
      `commit:second`,
    ]);
    expect(service.keys.audit().filter((a) => a.action === 'graph.suspend').map((a) => [a.administrator, a.graph_id])).toEqual([
      ['github-app-evidence', graphId],
    ]);
  });
});

describe.skipIf(!READY)('key coverage, narrow targets and recovery obligations', () => {
  it('reports that existing keys cover the graph; a key issued before registration reads it once active', async () => {
    const gh = github();
    const { service } = await fresh(gh);
    const early = service.keys.issue(ADMIN, { name: 'early', tier: 'read' });
    const revoked = service.keys.issue(ADMIN, { name: 'gone', tier: 'read-write' });
    await service.gate.revoke('r', () => service.keys.revoke(ADMIN, { key: 'gone' }), (r) => [r.credentialId]);
    const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
    expect(reg.keyCoverage.keys).toEqual([{ credentialId: early.credentialId, name: 'early', tier: 'read' }]);
    expect(reg.keyCoverage.statement).toContain('all 1 existing service-wide data key will include this graph');
    expect(reg.keyCoverage.statement).toContain('future registered graphs');
    expect(JSON.stringify(reg)).not.toContain(early.token);
    expect(JSON.stringify(reg)).not.toContain(revoked.token);
    await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
    const listed = await http(service, '/v1/graphs', early.token);
    expect(parseGraphList(listed.json.result).graphs).toEqual([
      { graphId: reg.registration.graphId, displayName: 'acme/plans', availability: 'available' },
    ]);
    // A read key reaches the graph's read route (refused only as not yet served), never a write.
    const graphId = reg.registration.graphId;
    expect((await http(service, `/v1/graphs/${graphId}/operations/snapshot`, early.token, 'POST', '{}')).json.error.code).toBe(
      'ORK_CAPABILITY_UNSUPPORTED',
    );
    expect((await http(service, `/v1/graphs/${graphId}/operations/setTitle`, early.token, 'POST', '{}')).json.error.code).toBe('ORK_SCOPE_DENIED');
  });

  it('stores only narrowly typed publication and private recovery targets', async () => {
    const gh = github()
      .grant('7001', { repositoryId: '2001', owner: 'acme', name: 'ork-recovery', private: true })
      .grant('7001', { repositoryId: '2002', owner: 'acme', name: 'public-site', private: false });
    const { roots, service } = await fresh(gh);
    for (const [args, code] of [
      [{ repository: 'acme/plans', publicationRef: 'https://github.com/acme/plans.git' }, 'ORK_VALIDATION'],
      [{ repository: 'acme/plans', publicationRef: 'refs/heads/../main' }, 'ORK_VALIDATION'],
      [{ repository: 'acme/plans', publicationRef: 'orchestrator' }, 'ORK_VALIDATION'],
      [{ repository: 'acme/plans', recoveryRepository: 'acme/ork-recovery' }, 'ORK_VALIDATION'],
      [{ repository: 'acme/plans', recoveryRepository: 'acme/public-site', recoveryRef: 'refs/heads/ork-recovery' }, 'ORK_VALIDATION'],
      [{ repository: 'acme/public-site', publicationRef: 'refs/heads/ork-graph' }, 'ORK_VALIDATION'],
      [{ repository: 'git@github.com:acme/plans' }, 'ORK_VALIDATION'],
      [{ repository: 'acme/plans', remoteUrl: 'https://example.invalid' }, 'ORK_VALIDATION'],
    ] as const) {
      expect((await refusal(service.registry.register(ADMIN, args))).code, JSON.stringify(args)).toBe(code);
    }
    expect(service.registry.list()).toEqual([]);
    const reg = await service.registry.register(ADMIN, {
      repository: 'acme/plans',
      publicationRef: 'refs/heads/ork-graph',
      recoveryRepository: 'acme/ork-recovery',
      recoveryRef: 'refs/heads/ork-recovery',
    });
    expect(reg.registration).toMatchObject({ publication: { ref: 'refs/heads/ork-graph' }, recovery: { repositoryId: '2001', ref: 'refs/heads/ork-recovery' } });
    const pub = await service.registry.register(ADMIN, { repository: 'acme/public-site', publicationRef: 'refs/heads/ork-graph', publishPublic: true });
    expect(pub.registration.publication).toEqual({ ref: 'refs/heads/ork-graph' });
    // Contents write is required where publication is configured.
    const ro = github().install('7009', { contents: 'read' }).grant('7009', { repositoryId: '3001', owner: 'ro', name: 'repo' });
    const { service: roService } = await fresh(ro);
    expect((await refusal(roService.registry.register(ADMIN, { repository: 'ro/repo', publicationRef: 'refs/heads/ork-graph' }))).code).toBe('ORK_SCOPE_DENIED');
    expect((await roService.registry.register(ADMIN, { repository: 'ro/repo' })).registration.lifecycle).toBe('verified');
    // Nothing URL-shaped or token-shaped is stored.
    const stored = readFileSync(join(roots.home, 'service.db')).toString('latin1') + readFileSync(join(roots.hostState, WITNESS_DIR, 'service.witness.json'), 'utf8');
    expect(stored).not.toMatch(/https?:\/\/|git@|ghs_|ghp_/);
  });

  it('advances the graph’s recovery-needed sequence for every included registration change, not for health bookkeeping', async () => {
    const gh = github();
    const { service } = await fresh(gh);
    const seq = (graphId: string) => service.keys.recoverySequences()[`graph:${graphId}`]?.needed ?? 0;
    const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
    const graphId = reg.registration.graphId;
    const steps: Array<[string, number]> = [['register', seq(graphId)]];
    await service.registry.activate(ADMIN, { graph: graphId });
    steps.push(['activate', seq(graphId)]);
    gh.degraded = 'timeout';
    await service.registry.reconcile();
    steps.push(['degraded health', seq(graphId)]);
    gh.degraded = null;
    await service.registry.reconcile();
    steps.push(['healed health', seq(graphId)]);
    gh.move('1001', { name: 'renamed' });
    await service.registry.reconcile();
    steps.push(['rename', seq(graphId)]);
    await service.registry.disconnect(ADMIN, { graph: graphId });
    steps.push(['disconnect', seq(graphId)]);
    await service.registry.reconnect(ADMIN, { graph: graphId });
    steps.push(['reconnect', seq(graphId)]);
    const diffs = steps.map(([name, value], i) => [name, i === 0 ? value : value - steps[i - 1]![1]]);
    // register: reserved, store-enrolled, verified (3); then one per included change; health: none.
    expect(diffs).toEqual([
      ['register', 3],
      ['activate', 1],
      ['degraded health', 0],
      ['healed health', 0],
      ['rename', 1],
      ['disconnect', 1],
      ['reconnect', 1],
    ]);
    // Issuing a key (service-wide) also advances the registered graph.
    const before = seq(graphId);
    service.keys.issue(ADMIN, { name: 'later', tier: 'read' });
    expect(seq(graphId)).toBe(before + 1);
  });

  it('registration administration is local owner-only IPC; no data key reaches it', async () => {
    const { roots, service } = await fresh(github());
    const rw = service.keys.issue(ADMIN, { name: 'writer', tier: 'read-write' });
    for (const path of ['/v1/admin/graphs/register', '/v1/graphs/register', '/v1/registrations']) {
      expect((await http(service, path, rw.token, 'POST', JSON.stringify({ repository: 'acme/plans' }))).status).toBe(404);
    }
    expect(service.registry.list()).toEqual([]);
    expect(existsSync(join(roots.hostState, ADMIN_SOCKET_NAME))).toBe(true);
    const reg = (await admin(roots, 'graphs.register', { repository: 'acme/plans' })) as any;
    expect(reg.registration.lifecycle).toBe('verified');
    const audit = service.keys.audit().filter((a) => String(a.action).startsWith('graph.'));
    expect(audit.map((a) => [a.action, a.outcome, a.administrator])).toEqual([
      ['graph.reserve', 'succeeded', expect.stringMatching(new RegExp(`^uid ${ME} `))],
      ['graph.register', 'succeeded', expect.stringMatching(new RegExp(`^uid ${ME} `))],
    ]);
  });

  it('without a configured connector, registration refuses and nothing is reserved', async () => {
    const roots = makeRoots();
    initializeManagedService(roots);
    const service = await start(roots, undefined);
    expect((await refusal(admin(roots, 'graphs.register', { repository: 'acme/plans' }))).code).toBe('ORK_CAPABILITY_UNSUPPORTED');
    expect(service.registry.list()).toEqual([]);
  });
});
