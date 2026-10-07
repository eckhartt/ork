import { Database } from 'bun:sqlite';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { fenceSource, type FenceRecord } from '@ork/core/handover';
import { captureHistory } from '@ork/core/history-import';
import { initializeManagedService } from '@ork/core/managed-state';
import { ABANDONED, startApiService, type AdministratorIdentity, type ApiService } from '../src/index.js';
import { makeSourceGraph, sh, type SourceGraph } from '../../core/test/historyFixture.js';
import { FakeGitHub } from './githubFixture.js';
import { FakeCredentials, ManualClock } from './publicationFixture.js';
import type { ActivationChildConfig, ActivationKillPoint } from './cutoverActivationChild.js';

/**
 * The server step of the stopped-service cutover (ticket `01M44WRXYP`,
 * specification `01M44SZ5ZZ` §10): activation of a verified local-history
 * import only against the laptop's fence, with GitHub read live again, in
 * one protected transaction that records the active lifecycle, the verified
 * head and a fresh generation — or nothing; and the pre-activation abandon
 * that is the laptop's only way back.
 *
 * Real managed homes, the native supervised runner and Git, disposable
 * laptop-shaped sources and a local bare "GitHub", a disposable App. The
 * interruption cases SIGKILL a real service process at the transaction
 * boundary and restart on the same home.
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
  box = await mkdtemp(join(tmpdir(), 'ork-cutover-activation-'));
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

/** Import into verified staging, then fence the laptop copy against it. */
async function verifiedAndFenced(c: Case, service: ApiService): Promise<{ graphId: string; importId: string; fence: FenceRecord }> {
  const report = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture });
  const { graphId, importId } = report.registration;
  const fence = await fenceSource({ home: c.laptopHome, checkout: c.g.source, capture: c.capture, authority: { serviceId: service.managed.serviceId, graphId }, handoverId: importId, git: GIT! });
  return { graphId, importId, fence };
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

describe.skipIf(!READY)('activating a verified import against the laptop fence', () => {
  it('records active, the verified head and a fresh generation in one transaction, with the fence and GitHub evidence', async () => {
    const c = await prepare();
    const service = await start(c);
    const { graphId, importId, fence } = await verifiedAndFenced(c, service);
    const staging = service.managed.generation(graphId);
    const candidate = rows<{ candidate_head: string }>(c, 'select candidate_head from graph_import')[0]!.candidate_head;
    expect(await listed(service, graphId)).toMatchObject({ availability: 'unavailable', reason: 'staging' });

    const report = await service.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence });
    expect(report.registration).toMatchObject({ graphId, lifecycle: 'active', importId });
    expect(report.registration.activatedAt).not.toBeNull();
    expect(report.acceptedHead).toBe(candidate);
    expect(report.generation).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(report.generation).not.toBe(staging);
    expect(service.managed.generation(graphId)).toBe(report.generation);
    expect(report.github).toEqual([{ ref: 'refs/heads/orchestrator', state: 'contained', revision: c.g.pushedHead }]);
    expect(report.fence).toEqual({ sourceHead: c.g.head, fencedHead: fence.fencedHead });

    const events = service.registry.history(graphId);
    expect(events.map((e) => e.event)).toEqual(['reserved', 'import-bound', 'storage-started', 'store-enrolled', 'import-verified', 'activated']);
    expect(events.at(-1)!.detail).toMatchObject({ importId, candidateHead: candidate, importedHead: c.g.head, fence: { sourceHead: c.g.head, fencedHead: fence.fencedHead } });
    expect(service.keys.audit().filter((a: { action: string }) => a.action === 'graph.import-activate')).toMatchObject([{ outcome: 'succeeded' }]);
    expect(await listed(service, graphId)).toMatchObject({ availability: 'available' });

    // Once only; and the server's abandon can no longer be had.
    expect((await refusal(service.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence }))).code).toBe('ORK_OBJECT_CONFLICT');
    const abandon = await refusal(service.registry.abandonImport(ADMIN, { graph: graphId }));
    expect(abandon.code).toBe('ORK_HANDOVER_ACTIVE');
    expect(service.keys.audit().filter((a: { action: string }) => a.action === 'graph.import-abandon')).toMatchObject([{ outcome: 'refused' }]);

    // Durable across an ordinary restart: same generation, still active.
    await stop(service);
    const again = await start(c);
    expect(again.registry.get(graphId)).toMatchObject({ lifecycle: 'active' });
    expect(again.managed.generation(graphId)).toBe(report.generation);
  });

  it('refuses every fence or capture that does not describe this verified import, and changes nothing', async () => {
    const c = await prepare();
    // A second capture of the same, unchanged source: same history, not the capture the import is bound to.
    const other = join(c.base, 'capture-2');
    await captureHistory({ source: c.g.source, git: GIT!, out: other });
    const service = await start(c);
    const { graphId, fence } = await verifiedAndFenced(c, service);
    const generation = service.managed.generation(graphId);
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['fence-authority', { fence: { ...fence, graphId: '01M48ZZZZZZZZZZZZZZZZZZZZ1' } }],
      ['fence-authority', { fence: { ...fence, serviceId: 'another-service' } }],
      ['fence-import-id', { fence: { ...fence, handoverId: '01M48YYYYYYYYYYYYYYYYYYYY1' } }],
      ['fence-source-head', { fence: { ...fence, sourceHead: c.g.pushedHead } }],
      ['fence-manifest', { fence: { ...fence, fencedManifest: '{"format":3}\n' } }],
      ['fence-capture', { fence: { ...fence, manifestDigest: 'e'.repeat(64) } }],
      ['fence-bundle', { fence: { ...fence, bundleSha256: 'e'.repeat(64) } }],
    ];
    for (const [reason, change] of attempts) {
      const refused = await refusal(service.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, ...change }));
      expect(refused.code, reason).toBe('ORK_IMPORT_MISMATCH');
      expect(refused.details, reason).toMatchObject({ reason });
    }
    const unread = await refusal(service.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence: { ...fence, verified: { ref: 'none' } } }));
    expect(unread.code).toBe('ORK_VALIDATION');
    const wrongCapture = await refusal(service.registry.activateImported(ADMIN, { graph: graphId, capture: other, fence }));
    expect(wrongCapture.details).toMatchObject({ reason: 'capture-digest' });
    // The ordinary activation still refuses imported history.
    expect((await refusal(service.registry.activate(ADMIN, { graph: graphId }))).code).toBe('ORK_CAPABILITY_UNSUPPORTED');
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'verified', activatedAt: null });
    expect(service.managed.generation(graphId)).toBe(generation);
    expect(service.registry.history(graphId).map((e) => e.event)).not.toContain('activated');
  });

  it('reads GitHub live again: history the capture lacks refuses activation and leaves the graph verified and inactive', async () => {
    const c = await prepare();
    const service = await start(c);
    const { graphId, fence } = await verifiedAndFenced(c, service);
    // Somebody pushed to the GitHub graph branch after verification.
    const other = join(c.base, 'other');
    sh(c.base, 'clone', '-q', '--branch', 'orchestrator', c.g.github, other);
    writeFileSync(join(other, 'pushed-elsewhere.md'), 'x\n');
    sh(other, 'add', '-A');
    sh(other, 'commit', '-q', '-m', 'remote-only');
    sh(other, 'push', '-q', 'origin', 'orchestrator');
    const refused = await refusal(service.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence }));
    expect(refused.code).toBe('ORK_IMPORT_PAUSED');
    expect(refused.details).toMatchObject({ reason: 'remote-not-contained' });
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'verified', activatedAt: null });
    expect(await listed(service, graphId)).toMatchObject({ availability: 'unavailable', reason: 'staging' });
  });

  it('abandon before activation is terminal: the proof the laptop needs, and no activation or resume afterwards', async () => {
    const c = await prepare();
    const service = await start(c);
    const { graphId, importId, fence } = await verifiedAndFenced(c, service);
    const proof = await service.registry.abandonImport(ADMIN, { graph: graphId, reason: 'rehearsal: verification judged unsafe' });
    expect(proof).toMatchObject({ ork: 'handover-abandon', v: 1, serviceId: service.managed.serviceId, graphId, importId, lifecycle: 'needs-recovery', activatedAt: null });
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'needs-recovery', lifecycleReason: ABANDONED, activatedAt: null });
    // Idempotent: the same proof again.
    expect((await service.registry.abandonImport(ADMIN, { graph: graphId })).abandonedAt).toBe(proof.abandonedAt);
    expect((await refusal(service.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence }))).code).toBe('ORK_OBJECT_CONFLICT');
    const resume = await refusal(service.registry.importHistory(ADMIN, { importId, capture: c.capture }));
    expect(resume.details).toMatchObject({ reason: ABANDONED });
    expect(await listed(service, graphId)).toMatchObject({ availability: 'unavailable', reason: 'needs-recovery' });
    await stop(service);
    const again = await start(c);
    expect(again.registry.get(graphId)).toMatchObject({ lifecycle: 'needs-recovery', lifecycleReason: ABANDONED });
  });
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

function runChild(c: Case, point: ActivationKillPoint, graphId: string, fence: FenceRecord): Promise<string> {
  const config: ActivationChildConfig = { ...c.roots, runner: HOST!, git: GIT!, identity: IDENTITY, github: c.g.github, graphId, capture: c.capture, fence, point };
  const file = join(c.base, `child-${point}.json`);
  writeFileSync(file, JSON.stringify(config));
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(__dirname, 'cutoverActivationChild.ts'), file], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ATC_SESSION_ID: '' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code, signal) => done(`${out}${signal === null ? `EXIT ${code}` : `SIGNAL ${signal}`}`));
  });
}

describe.skipIf(!READY)('an imported graph with a private recovery target is checkpointed from activation, never before', () => {
  const RECOVERY_REF = 'refs/heads/ork-recovery';
  const gitIn = (dir: string, ...args: string[]): string => execFileSync(GIT!, ['--git-dir', dir, ...args], { encoding: 'utf8' }).trim();

  it('binds at import, stays unuploaded while verified, and covers the activated head with an export naming the import', async () => {
    const c = await prepare();
    const remotes = join(c.base, 'remotes');
    mkdirSync(remotes, { mode: 0o700 });
    const recoveryRemote = join(remotes, '2001.git');
    execFileSync(GIT!, ['init', '--quiet', '--bare', '--initial-branch=main', recoveryRemote]);
    const gh = github(c).grant('7001', { repositoryId: '2001', owner: 'acme', name: 'plans-recovery', private: true });
    const { service, diagnosis } = await startApiService({
      ...c.roots,
      runner: HOST!,
      git: GIT!,
      identity: IDENTITY,
      github: gh,
      reconcileIntervalMs: 0,
      publication: { transport: { scheme: 'file', root: remotes }, credentials: new FakeCredentials(gh), clock: new ManualClock() },
      checkpoints: { scanMs: 0, barrierWaitMs: 2_000 },
    });
    expect(service, JSON.stringify(diagnosis)).not.toBeNull();
    running.push(service!);
    const pass = async () => {
      await service!.checkpointer.runNow();
      await service!.checkpointer.settled();
    };

    const report = await service!.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture, recoveryRepository: 'acme/plans-recovery', recoveryRef: RECOVERY_REF });
    const { graphId, importId } = report.registration;
    await pass();
    expect(service!.checkpointer.status(graphId)).toMatchObject({ state: 'blocked', reason: 'not-active', target: { repositoryId: '2001', ref: RECOVERY_REF } });
    expect(gitIn(recoveryRemote, 'for-each-ref')).toBe('');

    const fence = await fenceSource({ home: c.laptopHome, checkout: c.g.source, capture: c.capture, authority: { serviceId: service!.managed.serviceId, graphId }, handoverId: importId, git: GIT! });
    const activated = await service!.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence });
    expect(activated.registration).toMatchObject({ lifecycle: 'active', recovery: { repositoryId: '2001', ref: RECOVERY_REF } });

    for (let i = 0; i < 4 && service!.checkpointer.status(graphId).state !== 'covered'; i += 1) await pass();
    const status = service!.checkpointer.status(graphId);
    expect(status).toMatchObject({ state: 'covered', upToDate: true, failures: 0, lastRecoverable: { revision: activated.acceptedHead } });
    expect(gitIn(recoveryRemote, 'rev-parse', RECOVERY_REF)).toBe(status.lastRecoverable!.manifestCommit);
    const exported = JSON.parse(gitIn(recoveryRemote, 'show', `${status.lastRecoverable!.manifestCommit}:export.json`)) as { graph: { graphId: string; registration: Record<string, unknown> } };
    expect(exported.graph.graphId).toBe(graphId);
    expect(exported.graph.registration).toMatchObject({
      importId,
      importMode: 'local-history',
      lifecycle: 'active',
      recovery: { repositoryId: '2001', ref: RECOVERY_REF, installationId: '7001' },
    });
  });
});

describe.skipIf(!READY)('an activation interrupted at its transaction', () => {
  for (const point of ['before-activation', 'after-activation'] as const) {
    it(`SIGKILL ${point}: the restarted service is verified or active, never in between, and nothing is guessed`, async () => {
      const c = await prepare();
      const service = await start(c);
      const { graphId, fence } = await verifiedAndFenced(c, service);
      const staging = service.managed.generation(graphId);
      await stop(service);

      const output = await runChild(c, point, graphId, fence);
      expect(output).toContain(`KILL ${point}`);
      expect(output).toContain('SIGNAL SIGKILL');
      await locksReleased(c);

      const again = await start(c);
      const reg = again.registry.get(graphId)!;
      const events = again.registry.history(graphId).map((e) => e.event);
      const committed = /GENERATION (\S+)/.exec(output)?.[1] ?? null;
      if (point === 'before-activation') {
        expect(committed).toBeNull();
        expect(reg).toMatchObject({ lifecycle: 'verified', activatedAt: null });
        expect(again.managed.generation(graphId)).toBe(staging);
        expect(events).not.toContain('activated');
        expect(await listed(again, graphId)).toMatchObject({ availability: 'unavailable', reason: 'staging' });
        // Nothing happened, so it can be done now, once.
        const report = await again.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence });
        expect(report.registration.lifecycle).toBe('active');
      } else {
        expect(committed).not.toBeNull();
        expect(reg).toMatchObject({ lifecycle: 'active' });
        expect(reg.activatedAt).not.toBeNull();
        expect(again.managed.generation(graphId)).toBe(committed);
        expect(committed).not.toBe(staging);
        expect(events.filter((e) => e === 'activated')).toHaveLength(1);
        expect(await listed(again, graphId)).toMatchObject({ availability: 'available' });
        // Already active: a repeat refuses, and so does abandon — the laptop is never resumed.
        expect((await refusal(again.registry.activateImported(ADMIN, { graph: graphId, capture: c.capture, fence }))).code).toBe('ORK_OBJECT_CONFLICT');
        expect((await refusal(again.registry.abandonImport(ADMIN, { graph: graphId }))).code).toBe('ORK_HANDOVER_ACTIVE');
      }
      // Either way the laptop copy stays fenced: the fence is not the server's to undo.
      expect(readFileSync(join(c.g.worktree, 'manifest.json'), 'utf8')).toBe(fence.fencedManifest);
    }, 120_000);
  }
});
