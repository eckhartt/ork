import { Database } from 'bun:sqlite';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { fenceSource, readHandoverRecord, unfenceSource, writeHandoverRecord, type AbandonProof, type FenceRecord } from '@ork/core/handover';
import { captureHistory, readSourceRefs } from '@ork/core/history-import';
import { initializeManagedService } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import { ABANDONED, ORK_DUPLICATE_REGISTRATION, startApiService, type AdministratorIdentity, type ApiService, type ReleaseRecord } from '../src/index.js';
import { makeSourceGraph, type SourceGraph } from '../../core/test/historyFixture.js';
import { FakeGitHub } from './githubFixture.js';
import type { RetryChildConfig, RetryKillPoint } from './cutoverRetryChild.js';

/**
 * Another cutover attempt after an abandoned one (the owner's retry decision,
 * release acceptance §D; specification `01M44SZ5ZZ` §10). Before this, an
 * abandoned import held its repository for good and a second attempt needed
 * server maintenance that did not exist. Now:
 *
 * - `releaseAbandoned` is that maintenance: explicit, audited, one protected
 *   transaction, only for an abandoned, never-activated import, which stays
 *   abandoned for ever (the schema refuses anything else);
 * - the new attempt is an ordinary new import of the same repository, under a
 *   new graph and import ID, through the whole cutover again — fenced on the
 *   laptop only after the earlier handover resumed completely;
 * - once a graph is active nothing is abandoned or released, and the
 *   repository stays held.
 *
 * Real managed homes, the native supervised runner and Git, disposable
 * laptop-shaped sources and a local bare "GitHub", a disposable App. The
 * interruption cases SIGKILL a real service process inside and after the
 * release transaction and after the new attempt's reservation, then restart
 * on the same home.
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
  box = await mkdtemp(join(tmpdir(), 'ork-cutover-retry-'));
});
afterAll(async () => {
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

interface Case {
  base: string;
  roots: { home: string; hostState: string };
  laptopHome: string;
  g: SourceGraph;
  capture: string;
}

const liveRef = (bare: string) => (ref: string): string | null => {
  try {
    return execFileSync(GIT!, ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
};

const github = (c: Case): FakeGitHub =>
  new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true }).serveRefs('1001', liveRef(c.g.github));

async function prepare(): Promise<Case> {
  const base = join(box, `c${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  const laptopHome = join(base, 'laptop-home');
  mkdirSync(laptopHome, { mode: 0o700 });
  const g = await makeSourceGraph(join(base, 'source'));
  const capture = join(base, 'capture');
  await captureHistory({ source: g.source, git: GIT!, out: capture });
  return { base, roots, laptopHome, g, capture };
}

async function start(c: Case, gh = github(c)): Promise<ApiService> {
  const { service, diagnosis } = await startApiService({ ...c.roots, runner: HOST!, git: GIT!, identity: IDENTITY, github: gh, reconcileIntervalMs: 0 });
  expect(service, JSON.stringify(diagnosis)).not.toBeNull();
  running.push(service!);
  return service!;
}

async function stop(service: ApiService): Promise<void> {
  await service.stop();
  running.splice(running.indexOf(service), 1);
}

async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string; details?: Record<string, unknown> }> {
  try {
    await p;
  } catch (err) {
    return err as { code: string; message: string; details?: Record<string, unknown> };
  }
  throw new Error('expected a refusal');
}

/** Through the administrator socket, as `ork admin graphs …` sends it. */
const admin = (c: Case, command: Parameters<typeof adminRequest>[1], args: Record<string, unknown>) => adminRequest(join(c.roots.hostState, ADMIN_SOCKET_NAME), command, args);

/** The first attempt: import into verified staging, fence the laptop copy against it, abandon it, resume the laptop completely. */
async function abandonedAttempt(c: Case, service: ApiService): Promise<{ graphId: string; importId: string; fence: FenceRecord; proof: AbandonProof }> {
  const report = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture });
  const { graphId, importId } = report.registration;
  const fence = await fenceSource({ home: c.laptopHome, checkout: c.g.source, capture: c.capture, authority: { serviceId: service.managed.serviceId, graphId }, handoverId: importId, git: GIT! });
  const proof = (await admin(c, 'graphs.abandonImport', { graph: graphId, reason: 'rehearsal: first attempt judged unsafe' })) as AbandonProof;
  // While the first fence stands the laptop branch is format 4: nothing captures it for another attempt.
  await expect(captureHistory({ source: c.g.source, git: GIT!, out: join(c.base, 'capture-while-fenced') })).rejects.toMatchObject({ reason: 'source-format' });
  // `ork handover resume-original`: the branch back, then — once routing, desktop mode and retirement are back too — complete.
  const resumed = await unfenceSource({ home: c.laptopHome, handoverId: importId, proof });
  writeHandoverRecord(c.laptopHome, { ...resumed, resumedOriginal: { ...resumed.resumedOriginal!, completedAt: new Date().toISOString() } });
  return { graphId, importId, fence, proof };
}

function http(service: ApiService, path: string, token: string): Promise<{ status: number; json: any }> {
  return new Promise((done, fail) => {
    const socket = connect(service.http.port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('connect', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${service.http.port}\r\nConnection: close\r\nAuthorization: Bearer ${token}\r\n\r\n`));
    socket.on('data', (ch) => chunks.push(ch));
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

const listed = async (service: ApiService, graphId: string) => {
  const key = service.keys.issue(ADMIN, { name: `reader-${(n += 1)}`, tier: 'read' });
  const list = await http(service, '/v1/graphs', key.token);
  return list.json.result.graphs.find((g: { graphId: string }) => g.graphId === graphId);
};

function rows<T>(c: Case, sql: string): T[] {
  const db = new Database(join(c.roots.home, 'service.db'), { readonly: true });
  try {
    return db.query(sql).all() as T[];
  } finally {
    db.close();
  }
}

const audits = (service: ApiService, action: string) => service.keys.audit().filter((a: { action: string }) => a.action === action) as Array<{ outcome: string; error_code: string | null }>;

describe.skipIf(!READY)('another cutover attempt after an abandoned import', () => {
  it('release, then a new import of the same repository as a new graph, fenced and activated; the abandoned attempt stays abandoned and never activates', async () => {
    const c = await prepare();
    const service = await start(c);
    const first = await abandonedAttempt(c, service);
    const capture = join(c.base, 'capture-2');
    await captureHistory({ source: c.g.source, git: GIT!, out: capture });

    // Before the release, the abandoned registration holds the repository.
    const held = await refusal(admin(c, 'graphs.importHistory', { repository: 'acme/plans', capture }));
    expect(held.code).toBe(ORK_DUPLICATE_REGISTRATION);
    expect(held.details).toMatchObject({ graphId: first.graphId, lifecycle: 'needs-recovery' });

    // The maintenance: explicit, audited, once; a repeat answers the same release.
    const release = (await admin(c, 'graphs.releaseAbandoned', { graph: first.graphId, reason: 'rehearsal: try again' })) as ReleaseRecord;
    expect(release).toMatchObject({
      ork: 'handover-release',
      v: 1,
      serviceId: service.managed.serviceId,
      graphId: first.graphId,
      importId: first.importId,
      repositoryId: '1001',
      lifecycle: 'needs-recovery',
      lifecycleReason: ABANDONED,
      activatedAt: null,
    });
    expect(((await admin(c, 'graphs.releaseAbandoned', { graph: first.graphId })) as ReleaseRecord).releasedAt).toBe(release.releasedAt);
    expect(service.registry.get(first.graphId)).toMatchObject({ lifecycle: 'needs-recovery', lifecycleReason: ABANDONED, activatedAt: null, releasedAt: release.releasedAt });
    expect(service.registry.history(first.graphId).filter((e) => e.event === 'released')).toMatchObject([{ detail: { importId: first.importId, repositoryId: '1001', reason: 'rehearsal: try again' } }]);
    expect(audits(service, 'graph.import-release')).toMatchObject([{ outcome: 'succeeded' }]);
    // The release frees the repository for another import-history attempt only: an ordinary registration still refuses it.
    for (const repository of ['acme/plans', '1001']) {
      const register = await refusal(admin(c, 'graphs.register', { repository }));
      expect(register.code, repository).toBe(ORK_DUPLICATE_REGISTRATION);
      expect(register.details, repository).toMatchObject({ graphId: first.graphId, lifecycle: 'needs-recovery', hint: 'none' });
    }

    // The new attempt: a new graph and import ID, naming the attempt it follows.
    const second = (await admin(c, 'graphs.importHistory', { repository: 'acme/plans', capture })) as { registration: { graphId: string; importId: string; lifecycle: string } };
    const { graphId, importId } = second.registration;
    expect(second.registration.lifecycle).toBe('verified');
    expect(graphId).not.toBe(first.graphId);
    expect(importId).not.toBe(first.importId);
    expect(service.registry.history(graphId)[0]).toMatchObject({ event: 'reserved', detail: { repositoryId: '1001', follows: [{ graphId: first.graphId, importId: first.importId }] } });
    // Another new import is refused as a duplicate of the new attempt, never of the released one.
    const third = await refusal(admin(c, 'graphs.importHistory', { repository: 'acme/plans', capture }));
    expect(third.code).toBe(ORK_DUPLICATE_REGISTRATION);
    expect(third.details).toMatchObject({ graphId, hint: `retry with importId ${importId}` });
    // And an ordinary registration names the attempt that holds the repository now, never the released one.
    const registerAgain = await refusal(admin(c, 'graphs.register', { repository: 'acme/plans' }));
    expect(registerAgain.code).toBe(ORK_DUPLICATE_REGISTRATION);
    expect(registerAgain.details).toMatchObject({ graphId, hint: `retry with importId ${importId}` });

    // The laptop fences again for the new attempt; the first attempt's provenance is kept.
    const fence = await fenceSource({ home: c.laptopHome, checkout: c.g.source, capture, authority: { serviceId: service.managed.serviceId, graphId }, handoverId: importId, git: GIT! });
    const refs = readSourceRefs(c.g.commonDir);
    expect(refs.get('refs/heads/orchestrator')).toBe(fence.fencedHead);
    expect(refs.get(`refs/ork-handover/${first.importId}/fenced`)).toBe(first.fence.fencedHead);
    expect(readHandoverRecord(c.laptopHome, first.importId)).toMatchObject({ phase: 'resumed-original' });

    // Neither attempt's evidence activates the other.
    expect((await refusal(service.registry.activateImported(ADMIN, { graph: graphId, capture, fence: first.fence }))).code).toBe('ORK_IMPORT_MISMATCH');
    expect((await refusal(service.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence }))).code).toBe('ORK_IMPORT_MISMATCH');
    expect((await refusal(service.registry.activateImported(ADMIN, { graph: first.graphId, capture: c.capture, fence: first.fence }))).details).toMatchObject({ reason: ABANDONED });
    expect((await refusal(service.registry.activateImported(ADMIN, { graph: first.graphId, capture, fence }))).code).toBe('ORK_OBJECT_CONFLICT');
    expect((await refusal(service.registry.importHistory(ADMIN, { importId: first.importId, capture: c.capture }))).details).toMatchObject({ reason: ABANDONED });

    const activated = await service.registry.activateImported(ADMIN, { graph: graphId, capture, fence });
    expect(activated.registration).toMatchObject({ graphId, lifecycle: 'active', importId, releasedAt: null });
    expect(await listed(service, graphId)).toMatchObject({ availability: 'available' });
    expect(await listed(service, first.graphId)).toMatchObject({ availability: 'unavailable', reason: 'needs-recovery' });

    // Once active: nothing is abandoned or released, and the repository stays held.
    const abandonActive = await refusal(admin(c, 'graphs.abandonImport', { graph: graphId }));
    expect(abandonActive.code).toBe('ORK_HANDOVER_ACTIVE');
    const releaseActive = await refusal(admin(c, 'graphs.releaseAbandoned', { graph: graphId }));
    expect(releaseActive.code).toBe('ORK_HANDOVER_ACTIVE');
    expect(audits(service, 'graph.import-release')).toMatchObject([{ outcome: 'succeeded' }, { outcome: 'refused', error_code: 'ORK_HANDOVER_ACTIVE' }]);
    expect((await refusal(admin(c, 'graphs.importHistory', { repository: 'acme/plans', capture }))).details).toMatchObject({ graphId, lifecycle: 'active', hint: 'none' });
    expect(((await admin(c, 'graphs.releaseAbandoned', { graph: first.graphId })) as ReleaseRecord).releasedAt).toBe(release.releasedAt);
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'active', releasedAt: null });

    // Durable across an ordinary restart.
    await stop(service);
    const again = await start(c);
    expect(again.registry.get(graphId)).toMatchObject({ lifecycle: 'active' });
    expect(again.managed.generation(graphId)).toBe(activated.generation);
    expect(again.registry.get(first.graphId)).toMatchObject({ lifecycle: 'needs-recovery', lifecycleReason: ABANDONED, releasedAt: release.releasedAt });
    expect(rows<{ graph_id: string; released_at: string | null }>(c, 'select graph_id, released_at from graph_registration order by registered_at, graph_id')).toEqual([
      { graph_id: first.graphId, released_at: release.releasedAt },
      { graph_id: graphId, released_at: null },
    ]);
  }, 180_000);

  it('releases only an abandoned, never-activated import, and refuses without changing anything otherwise', async () => {
    const c = await prepare();
    const service = await start(c);
    const report = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture });
    const { graphId } = report.registration;

    // Verified and activatable: not abandoned.
    const notAbandoned = await refusal(admin(c, 'graphs.releaseAbandoned', { graph: graphId }));
    expect(notAbandoned.code).toBe('ORK_HANDOVER_NOT_ABANDONED');
    expect(notAbandoned.details).toMatchObject({ graphId, lifecycle: 'verified' });
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'verified', releasedAt: null });
    expect(service.registry.history(graphId).map((e) => e.event)).not.toContain('released');
    expect(audits(service, 'graph.import-release')).toMatchObject([{ outcome: 'refused', error_code: 'ORK_HANDOVER_NOT_ABANDONED' }]);
    expect((await refusal(admin(c, 'graphs.releaseAbandoned', { graph: 'not-a-graph' }))).code).toBe('ORK_VALIDATION');
    expect((await refusal(admin(c, 'graphs.releaseAbandoned', { graph: '01M48ZZZZZZZZZZZZZZZZZZZZZ' }))).code).toBe('ORK_GRAPH_NOT_FOUND');
    expect((await refusal(admin(c, 'graphs.releaseAbandoned', { graph: graphId, extra: 1 }))).code).toBe('ORK_VALIDATION');

    // Active: never released (and never abandoned).
    const fence = await fenceSource({ home: c.laptopHome, checkout: c.g.source, capture: c.capture, authority: { serviceId: service.managed.serviceId, graphId }, handoverId: report.registration.importId, git: GIT! });
    await service.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence });
    const active = await refusal(service.registry.releaseAbandoned(ADMIN, { graph: graphId }));
    expect(active.code).toBe('ORK_HANDOVER_ACTIVE');
    expect((await refusal(service.registry.abandonImport(ADMIN, { graph: graphId }))).code).toBe('ORK_HANDOVER_ACTIVE');
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'active', releasedAt: null });

    // A new graph, never imported: not an import at all.
    const fresh = new FakeGitHub()
      .install('7001')
      .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true })
      .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'other', private: true })
      .serveRefs('1001', liveRef(c.g.github));
    await stop(service);
    const again = await start(c, fresh);
    const registered = await again.registry.register(ADMIN, { repository: 'acme/other' });
    expect((await refusal(again.registry.releaseAbandoned(ADMIN, { graph: registered.registration.graphId }))).code).toBe('ORK_OBJECT_CONFLICT');
  }, 180_000);
});

const lockFree = (path: string): boolean => !existsSync(path) || spawnSync('flock', ['-n', path, 'true']).status === 0;

async function locksReleased(c: Case): Promise<void> {
  const graphs = join(c.roots.home, 'graphs');
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const locks = [join(c.roots.home, 'service.lock'), join(c.roots.hostState, 'host.lock'), ...readdirSync(graphs).map((g) => join(graphs, g, 'graph.lock'))];
    if (locks.every(lockFree)) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('the killed service still holds its locks');
}

function runChild(c: Case, point: RetryKillPoint, graphId: string, capture: string): Promise<string> {
  const config: RetryChildConfig = { ...c.roots, runner: HOST!, git: GIT!, identity: IDENTITY, github: c.g.github, graphId, capture, point };
  const file = join(c.base, `child-${point}.json`);
  writeFileSync(file, JSON.stringify(config));
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(__dirname, 'cutoverRetryChild.ts'), file], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ATC_SESSION_ID: '' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code, signal) => done(`${out}${signal === null ? `EXIT ${code}` : `SIGNAL ${signal}`}`));
  });
}

describe.skipIf(!READY)('a release or retry interrupted by a real SIGKILL', () => {
  for (const point of ['inside-release', 'after-release', 'after-retry-reservation'] as const) {
    it(`SIGKILL ${point}: the restarted service is released or not, never in between; the attempt then completes once`, async () => {
      const c = await prepare();
      const service = await start(c);
      const first = await abandonedAttempt(c, service);
      const capture = join(c.base, 'capture-2');
      await captureHistory({ source: c.g.source, git: GIT!, out: capture });
      await stop(service);

      const output = await runChild(c, point, first.graphId, capture);
      expect(output).toContain(`KILL ${point}`);
      expect(output).toContain('SIGNAL SIGKILL');
      expect(output).not.toContain('REFUSED');
      await locksReleased(c);

      const again = await start(c);
      const abandoned = again.registry.get(first.graphId)!;
      // Whatever happened, the abandoned attempt is still abandoned and never activated.
      expect(abandoned).toMatchObject({ lifecycle: 'needs-recovery', lifecycleReason: ABANDONED, activatedAt: null });
      const releasedEvents = again.registry.history(first.graphId).filter((e) => e.event === 'released');
      const others = again.registry.list().filter((r) => r.graphId !== first.graphId);
      if (point === 'inside-release') {
        // Rolled back whole: not released, no event, no audit; the repository is still held.
        expect(abandoned.releasedAt).toBeNull();
        expect(releasedEvents).toHaveLength(0);
        expect(audits(again, 'graph.import-release')).toHaveLength(0);
        expect(others).toHaveLength(0);
        expect((await refusal(again.registry.importHistory(ADMIN, { repository: 'acme/plans', capture }))).code).toBe(ORK_DUPLICATE_REGISTRATION);
        await again.registry.releaseAbandoned(ADMIN, { graph: first.graphId });
      } else {
        // Committed whole: released exactly once; a repeat is the same release.
        expect(abandoned.releasedAt).not.toBeNull();
        expect(releasedEvents).toHaveLength(1);
        expect(audits(again, 'graph.import-release')).toMatchObject([{ outcome: 'succeeded' }]);
        expect((await again.registry.releaseAbandoned(ADMIN, { graph: first.graphId })).releasedAt).toBe(abandoned.releasedAt);
        expect(again.registry.history(first.graphId).filter((e) => e.event === 'released')).toHaveLength(1);
      }
      let retry: { graphId: string; importId: string };
      if (point === 'after-retry-reservation') {
        // The new attempt's reservation is durable and resumes by its import ID; a new request refuses as its duplicate.
        expect(others).toHaveLength(1);
        expect(others[0]).toMatchObject({ lifecycle: 'staging', storage: 'reserved', importMode: 'local-history', releasedAt: null });
        retry = { graphId: others[0]!.graphId, importId: others[0]!.importId };
        expect(again.registry.history(retry.graphId)[0]).toMatchObject({ event: 'reserved', detail: { follows: [{ graphId: first.graphId, importId: first.importId }] } });
        expect((await refusal(again.registry.importHistory(ADMIN, { repository: 'acme/plans', capture }))).details).toMatchObject({ graphId: retry.graphId, hint: `retry with importId ${retry.importId}` });
        const resumed = await again.registry.importHistory(ADMIN, { importId: retry.importId, capture });
        expect(resumed.registration).toMatchObject({ graphId: retry.graphId, lifecycle: 'verified' });
      } else {
        expect(again.registry.list().filter((r) => r.graphId !== first.graphId)).toHaveLength(0);
        const report = await again.registry.importHistory(ADMIN, { repository: 'acme/plans', capture });
        retry = { graphId: report.registration.graphId, importId: report.registration.importId };
      }
      // And the new attempt goes through to active, once.
      const fence = await fenceSource({ home: c.laptopHome, checkout: c.g.source, capture, authority: { serviceId: again.managed.serviceId, graphId: retry.graphId }, handoverId: retry.importId, git: GIT! });
      const activated = await again.registry.activateImported(ADMIN, { graph: retry.graphId, capture, fence });
      expect(activated.registration).toMatchObject({ graphId: retry.graphId, lifecycle: 'active' });
      expect(again.registry.list().map((r) => [r.graphId, r.lifecycle, r.releasedAt !== null])).toEqual(
        [
          [first.graphId, 'needs-recovery', true],
          [retry.graphId, 'active', false],
        ].sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : 1)),
      );
      expect((await refusal(again.registry.releaseAbandoned(ADMIN, { graph: retry.graphId }))).code).toBe('ORK_HANDOVER_ACTIVE');
      expect(readFileSync(join(c.g.worktree, 'manifest.json'), 'utf8')).toBe(fence.fencedManifest);
    }, 180_000);
  }
});
