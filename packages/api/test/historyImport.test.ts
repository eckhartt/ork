import { Database } from 'bun:sqlite';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { captureHistory, manifestBytes, parseHistoryManifest, type HistoryManifest } from '@ork/core/history-import';
import { initializeManagedService } from '@ork/core/managed-state';
import { acquireRepoLock } from '@ork/core/supervised';
import { ORK_DUPLICATE_REGISTRATION, startApiService, type AdministratorIdentity, type ApiService, type ImportReport } from '../src/index.js';
import { makeSourceGraph, refsOf, sh, type SourceGraph } from '../../core/test/historyFixture.js';
import { FakeGitHub } from './githubFixture.js';
import type { ImportChildConfig, ImportKillPoint } from './historyImportChild.js';

/**
 * Initial local-history import into inactive server staging (ticket
 * `01M44WRTJQ`, specification `01M44SZ5ZZ` §2, §9, §10; rulings
 * `01M42P681E`, `01M42P65JP`).
 *
 * Real managed homes — protected SQLite metadata and witness, the native
 * supervised runner, Git >= 2.42 — over disposable laptop-shaped source
 * graphs with a local bare "GitHub", and a disposable in-memory GitHub App.
 * No real repository, remote, account, App, credential, live graph or daemon
 * is touched, and nothing is activated.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };
const EVIDENCE = process.env.ORK_IMPORT_EVIDENCE ?? null;

let box: string;
let n = 0;
const running: ApiService[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-history-import-'));
});

afterAll(async () => {
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

interface Case {
  base: string;
  roots: { home: string; hostState: string };
  g: SourceGraph;
  capture: string;
  manifest: HistoryManifest;
}

/** A branch ref of a disposable bare repository right now, or null. */
export const liveRef = (bare: string) => (ref: string): string | null => {
  try {
    return execFileSync(GIT ?? 'git', ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
};

/** A GitHub whose repository 1001 answers live refs from the case's local bare "GitHub". */
const github = (bare?: string): FakeGitHub => {
  const gh = new FakeGitHub()
    .install('7001')
    .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true })
    .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'tools', private: true });
  if (bare !== undefined) gh.serveRefs('1001', liveRef(bare));
  return gh;
};

async function prepare(): Promise<Case> {
  const base = join(box, `c${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  const g = await makeSourceGraph(join(base, 'source'));
  const capture = join(base, 'capture');
  const { manifest } = await captureHistory({ source: g.source, git: GIT!, out: capture });
  return { base, roots, g, capture, manifest };
}

async function start(c: Case, gh = github(c.g.github)): Promise<ApiService> {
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

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const repoOf = (c: Case, graphId: string): string => join(c.roots.home, 'graphs', graphId, 'repo');

function rows<T>(c: Case, sql: string): T[] {
  const db = new Database(join(c.roots.home, 'service.db'), { readonly: true });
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

/** The staged repository's state: what a failed or interrupted attempt must leave untouched. */
function stagedState(c: Case, graphId: string): string {
  const repo = repoOf(c, graphId);
  if (!existsSync(join(repo, '.git'))) return 'no-repository';
  return execFileSync(GIT!, ['--git-dir', join(repo, '.git'), 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' }).trim();
}

function evidence(name: string, value: unknown): void {
  if (EVIDENCE === null) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, name), `${JSON.stringify(value, null, 2)}\n`);
}

/** Every original-authority fact a failed or successful import must leave as it was. */
function expectSourceUntouched(c: Case, refsBefore: string): void {
  expect(refsOf(c.g.commonDir)).toBe(refsBefore);
  for (const m of c.g.markers) expect(existsSync(m), m).toBe(false);
  acquireRepoLock(c.g.commonDir).release(); // the original writer may resume
  expect(readFileSync(join(c.g.source, 'src', 'app.ts'), 'utf8')).toContain('uncommitted');
  expect(existsSync(c.g.draft)).toBe(true);
}

describe.skipIf(!READY)('inactive staging verifies the complete captured history', () => {
  it('stages, verifies exactly, smoke-tests a discarded derivative and stays inactive', async () => {
    const c = await prepare();
    const refsBefore = refsOf(c.g.commonDir);
    const service = await start(c);
    const report: ImportReport = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture });
    const { graphId, importId } = report.registration;
    expect(report.registration).toMatchObject({ lifecycle: 'verified', importMode: 'local-history', storage: 'enrolled', activatedAt: null, accessState: 'connected' });
    expect(report.inactive.activated).toBe(false);
    expect(report.github).toEqual([{ ref: 'refs/heads/orchestrator', state: 'contained', revision: c.g.pushedHead }]);
    const repo = repoOf(c, graphId);

    // History: captured head and every commit preserved, unrewritten; the candidate is one documented commit on top.
    const v = report.verification;
    expect(v.importedHead).toBe(c.g.head);
    expect(git(repo, 'rev-parse', `${v.candidateHead}^`)).toBe(c.g.head);
    expect(git(repo, 'rev-list', '--parents', '-n1', v.candidateHead).split(' ')).toHaveLength(2);
    expect(git(repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', v.candidateHead)).toBe('manifest.json');
    const sourceCommits = Number(sh(c.g.commonDir, 'rev-list', '--count', 'refs/heads/orchestrator'));
    expect(Number(git(repo, 'rev-list', '--count', v.candidateHead))).toBe(sourceCommits + 1);
    expect(Number(git(repo, 'rev-list', '--count', c.g.head))).toBe(sourceCommits);
    expect(git(repo, 'rev-list', c.g.pushedHead)).toBe(sh(c.g.commonDir, 'rev-list', c.g.pushedHead));
    expect(JSON.parse(git(repo, 'cat-file', 'blob', `${v.candidateHead}:manifest.json`))).toEqual({
      format: 4,
      requires: ['server-authority'],
      authority: { serviceId: service.managed.serviceId, graphId },
    });
    expect(v.objects).toMatchObject({ commits: c.manifest.history.commits, objects: c.manifest.history.objects, fsck: 'clean' });

    // Refs: only the captured graph refs, under the import, and the candidate data branch.
    expect(v.refs).toEqual({
      'refs/heads/orchestrator': v.candidateHead,
      [`refs/ork/import/${importId}/heads/orchestrator`]: c.g.head,
      [`refs/ork/import/${importId}/ork-recovery/fixture/orchestrator`]: c.manifest.refs.find((r) => r.role === 'provenance')!.target,
    });
    expect(() => git(repo, 'cat-file', '-e', c.g.codeCommit)).toThrow();

    // No executable source Git state reached staging.
    const config = git(repo, 'config', '--local', '--no-includes', '--list').split('\n').map((l) => l.split('=')[0]);
    for (const key of config) expect(['core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates']).toContain(key);
    for (const file of ['info/attributes', 'objects/info/alternates', 'info/grafts', 'config.worktree']) expect(existsSync(join(repo, '.git', file)), file).toBe(false);
    expect(existsSync(join(repo, '.git', 'hooks')) ? readdirSync(join(repo, '.git', 'hooks')) : []).toEqual([]);

    // Content: claims, layout, prompts and the binary asset exactly as committed.
    const claimedFile = c.manifest.content.nodes.find((x) => x.id === c.g.nodes.claimed)!.file;
    const claimed = git(repo, 'cat-file', 'blob', `${v.candidateHead}:${claimedFile}`);
    expect(claimed).toContain(`claimed: ${c.g.claimOwner}`);
    expect(claimed).toContain(c.g.claimToken);
    expect(execFileSync(GIT!, ['cat-file', 'blob', `${v.candidateHead}:assets/logo.png`], { cwd: repo })).toEqual(c.g.asset);
    expect(v).toMatchObject({ nodes: 4, claims: 1, problems: [] });

    // Smoke: a derivative was read and edited, then discarded; the candidate never saw it.
    expect(report.smoke).toMatchObject({ discarded: true, readNodes: 4 });
    expect(report.smoke.editCommits).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(c.roots.home, 'graphs', report.smoke.derivativeId))).toBe(false);
    expect(git(repo, 'rev-parse', 'refs/heads/orchestrator')).toBe(v.candidateHead);
    expect(git(repo, 'log', '--all', '--format=%s')).not.toContain('Smoke test node');

    // Inactive: not served, not activated by the ordinary command, not published.
    const key = service.keys.issue(ADMIN, { name: 'editor', tier: 'read-write' });
    const list = await http(service, '/v1/graphs', key.token);
    expect(list.json.result.graphs).toEqual([{ graphId, displayName: 'acme/plans', availability: 'unavailable', reason: 'staging' }]);
    const read = await http(service, `/v1/graphs/${graphId}/operations/resolve`, key.token, 'POST', JSON.stringify({ ref: c.g.nodes.root }));
    expect(read.status).toBeGreaterThanOrEqual(400);
    const act = await refusal(service.registry.activate(ADMIN, { graph: graphId }));
    expect(act.code).toBe('ORK_CAPABILITY_UNSUPPORTED');
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'verified', activatedAt: null });

    // Durable: binding, phases, audit and events survive restart; the candidate still checks.
    expect(rows(c, 'select import_id, phase, imported_head, candidate_head from graph_import')).toEqual([
      { import_id: importId, phase: 'verified', imported_head: c.g.head, candidate_head: v.candidateHead },
    ]);
    expect(service.registry.history(graphId).map((e) => e.event)).toEqual(['reserved', 'import-bound', 'storage-started', 'store-enrolled', 'import-verified']);
    await stop(service);
    const again = await start(c);
    expect(again.managed.diagnosis().state).toBe('ready');
    expect(again.registry.get(graphId)).toMatchObject({ lifecycle: 'verified', importMode: 'local-history' });

    expectSourceUntouched(c, refsBefore);
    evidence('captured-manifest.json', c.manifest);
    evidence('import-report.json', report);
  });
});

describe.skipIf(!READY)('one graph per repository: no duplicate, reconnect or retry becomes an alternate-copy import', () => {
  it('refuses a second import, a new-graph registration, a reused import ID and a reconnect import', async () => {
    const c = await prepare();
    const service = await start(c);
    const report = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture });
    const { graphId, importId } = report.registration;
    const before = stagedState(c, graphId);
    const second = join(c.base, 'capture-2');
    await captureHistory({ source: c.g.source, git: GIT!, out: second });

    expect((await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: second }))).code).toBe(ORK_DUPLICATE_REGISTRATION);
    expect((await refusal(service.registry.importHistory(ADMIN, { repository: '1001', capture: second }))).code).toBe(ORK_DUPLICATE_REGISTRATION);
    expect((await refusal(service.registry.register(ADMIN, { repository: 'acme/plans' }))).code).toBe(ORK_DUPLICATE_REGISTRATION);
    expect((await refusal(service.registry.importHistory(ADMIN, { importId, capture: second }))).code).toBe('ORK_OBJECT_CONFLICT');
    expect((await refusal(service.registry.register(ADMIN, { importId }))).code).toBe('ORK_OBJECT_CONFLICT');

    // A new-graph reservation never becomes a history import.
    const tools = await service.registry.register(ADMIN, { repository: 'acme/tools' });
    expect((await refusal(service.registry.importHistory(ADMIN, { importId: tools.registration.importId, capture: c.capture }))).code).toBe('ORK_OBJECT_CONFLICT');

    // Disconnect and reconnect restore access to the same graph and touch no storage.
    await service.registry.disconnect(ADMIN, { graph: graphId });
    expect((await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: second }))).code).toBe(ORK_DUPLICATE_REGISTRATION);
    await service.registry.reconnect(ADMIN, { graph: graphId, repository: 'acme/plans' });
    expect(service.registry.get(graphId)).toMatchObject({ lifecycle: 'verified', accessState: 'connected', importId });
    expect(stagedState(c, graphId)).toBe(before);
    expect(rows(c, 'select count(*) as n from graph_registration where repository_id = \'1001\'')).toEqual([{ n: 1 }]);
  });
});

describe.skipIf(!READY)('missing artifacts, mismatch and loader problems block verification; the original authority stays available', () => {
  async function tampered(c: Case, name: string, change: (m: HistoryManifest) => void): Promise<string> {
    const dir = join(c.base, name);
    mkdirSync(dir, { mode: 0o700 });
    const m = parseHistoryManifest(readFileSync(join(c.capture, 'manifest.json'), 'utf8'));
    change(m);
    writeFileSync(join(dir, 'manifest.json'), manifestBytes(m));
    writeFileSync(join(dir, 'history.bundle'), readFileSync(join(c.capture, 'history.bundle')));
    return dir;
  }

  it.each([
    ['history', (m: HistoryManifest) => (m.history.objects += 1)],
    ['nodes', (m: HistoryManifest) => (m.content.nodes.find((x) => x.claim !== null)!.claim!.owner = 'someone-else')],
    ['loader', (m: HistoryManifest) => m.content.problems.push({ file: 'nodes/x.md', message: 'expected at capture' })],
    ['artifacts', (m: HistoryManifest) => (m.content.artifacts.find((a) => a.kind === 'asset' && a.size > 0)!.size += 1)],
  ])('a %s mismatch refuses ORK_IMPORT_MISMATCH and leaves the graph inactive', async (reason, change) => {
    const c = await prepare();
    const refsBefore = refsOf(c.g.commonDir);
    const service = await start(c);
    const dir = await tampered(c, `bad-${reason}`, change);
    const refused = await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: dir }));
    expect(refused.code).toBe('ORK_IMPORT_MISMATCH');
    expect(refused.details).toMatchObject({ reason });
    const [registration] = service.registry.list();
    expect(registration).toMatchObject({ lifecycle: 'needs-recovery', importMode: 'local-history', activatedAt: null });
    expect(registration!.lifecycleReason).toBe(`verification: ${reason}`);
    expect((await refusal(service.registry.activate(ADMIN, { graph: registration!.graphId }))).code).toBe('ORK_OBJECT_CONFLICT');
    expect(existsSync(join(repoOf(c, registration!.graphId), '.git'))).toBe(true); // preserved for inspection
    expectSourceUntouched(c, refsBefore);
  });

  it('a capture missing its bundle reserves nothing; a corrupt bundle blocks, and the same capture then resumes', async () => {
    const c = await prepare();
    const service = await start(c);
    const missing = join(c.base, 'no-bundle');
    mkdirSync(missing, { mode: 0o700 });
    writeFileSync(join(missing, 'manifest.json'), readFileSync(join(c.capture, 'manifest.json')));
    expect((await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: missing }))).code).toBe('ORK_IMPORT_MISMATCH');
    expect(service.registry.list()).toEqual([]);

    const good = readFileSync(join(c.capture, 'history.bundle'));
    const bad = Buffer.from(good);
    bad[bad.length - 30] ^= 0xff;
    writeFileSync(join(c.capture, 'history.bundle'), bad);
    const refused = await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture }));
    expect(refused.details).toMatchObject({ reason: 'bundle-hash' });
    const [reg] = service.registry.list();
    expect(reg).toMatchObject({ lifecycle: 'needs-recovery', storage: 'started' });
    writeFileSync(join(c.capture, 'history.bundle'), good);
    const resumed = await service.registry.importHistory(ADMIN, { importId: reg!.importId, capture: c.capture });
    expect(resumed.registration).toMatchObject({ graphId: reg!.graphId, lifecycle: 'verified' });
  });
});

const lockFree = (path: string): boolean => !existsSync(path) || spawnSync('flock', ['-n', path, 'true']).status === 0;

/** Bounded poll until a killed service's runners — and the Git children they supervise — have released every inherited lock. */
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

function runChild(c: Case, point: ImportKillPoint, extra: Partial<ImportChildConfig>): Promise<string> {
  const config: ImportChildConfig = { ...c.roots, runner: HOST!, git: GIT!, identity: IDENTITY, capture: c.capture, github: c.g.github, point, ...extra };
  const file = join(c.base, `child-${point}.json`);
  writeFileSync(file, JSON.stringify(config));
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(__dirname, 'historyImportChild.ts'), file], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ATC_SESSION_ID: '' },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code, signal) => done(`${out}${signal === null ? `EXIT ${code}` : `SIGNAL ${signal}`}`));
  });
}

describe.skipIf(!READY)('an interrupted copy keeps staging and resumes only after same-manifest revalidation', () => {
  const POINTS: ImportKillPoint[] = [
    'after-bundle-copy',
    'after-unbundle',
    'after-first-ref',
    'before-conversion-commit',
    'after-conversion-commit',
    'after-enrollment',
    'during-smoke',
  ];
  const traces: Record<string, unknown> = {};

  afterAll(() => evidence('interruption-traces.json', traces));

  it.each(POINTS)('SIGKILL %s', async (point) => {
    const c = await prepare();
    const refsBefore = refsOf(c.g.commonDir);
    const output = await runChild(c, point, { repository: 'acme/plans' });
    expect(output, output).toContain(`KILL ${point}`);
    expect(output).toContain('SIGNAL SIGKILL');
    await locksReleased(c);

    // Restart: the reservation, its binding and the staged files are all there; nothing is active or served.
    const service = await start(c);
    const [reg] = service.registry.list();
    expect(reg).toMatchObject({ importMode: 'local-history', activatedAt: null });
    expect(['staging', 'needs-recovery']).toContain(reg!.lifecycle);
    const [bound] = rows<{ phase: string; manifest_digest: string }>(c, 'select phase, manifest_digest from graph_import');
    const root = join(c.roots.home, 'graphs', reg!.graphId);
    expect(existsSync(join(root, 'imports', `${reg!.importId}.bundle`))).toBe(true);
    const staged = stagedState(c, reg!.graphId);
    const orphans = service.managed.diagnosis().orphans;

    // A different capture — even of the same source — never resumes this import.
    const other = join(c.base, 'capture-other');
    await captureHistory({ source: c.g.source, git: GIT!, out: other });
    const wrong = await refusal(service.registry.importHistory(ADMIN, { importId: reg!.importId, capture: other }));
    expect(wrong.code).toBe('ORK_IMPORT_MISMATCH');
    expect(wrong.details).toMatchObject({ reason: 'manifest-mismatch' });
    expect(stagedState(c, reg!.graphId)).toBe(staged);
    // Nor does a new request for the repository.
    expect((await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture }))).code).toBe(ORK_DUPLICATE_REGISTRATION);

    // The same capture resumes, revalidated from what was left, to the same verified candidate.
    const resumed = await service.registry.importHistory(ADMIN, { importId: reg!.importId, capture: c.capture });
    expect(resumed.registration).toMatchObject({ graphId: reg!.graphId, lifecycle: 'verified', activatedAt: null });
    expect(resumed.verification.importedHead).toBe(c.g.head);
    expect(git(repoOf(c, reg!.graphId), 'rev-parse', `${resumed.verification.candidateHead}^`)).toBe(c.g.head);
    expectSourceUntouched(c, refsBefore);
    traces[point] = {
      child: output.trim().split('\n'),
      afterRestart: { lifecycle: reg!.lifecycle, storage: reg!.storage, phase: bound?.phase ?? null, stagedRefs: staged.split('\n'), orphans },
      wrongCapture: wrong.details,
      resumed: { lifecycle: resumed.registration.lifecycle, candidate: resumed.verification.candidateHead, smoke: resumed.smoke.derivativeId },
    };
  }, 120_000);
});

/** Push one commit to the bare "GitHub" from another clone, without the source fetching it. */
function pushElsewhere(c: Case, name: string): string {
  const other = join(c.base, `elsewhere-${name}`);
  git(c.base, 'clone', '-q', '--branch', 'orchestrator', c.g.github, other);
  writeFileSync(join(other, 'prompts', `${name}.md`), 'pushed from another machine after the laptop last fetched\n');
  git(other, 'add', '-A');
  git(other, '-c', 'user.name=other', '-c', 'user.email=other@ork.invalid', 'commit', '-q', '-m', `remote-only ${name}`);
  git(other, 'push', '-q', 'origin', 'orchestrator');
  return git(other, 'rev-parse', 'HEAD');
}

/** Run Git in the hostile source with every program its configuration names neutralized (fixture reconciliation only). */
const tame = (cwd: string, ...args: string[]): string =>
  git(cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', '-c', 'filter.evil.clean=cat', '-c', 'filter.evil.smudge=cat',
    '-c', 'user.name=fixture', '-c', 'user.email=fixture@ork.invalid', ...args);

describe.skipIf(!READY)('GitHub is checked live at import, never as the source last fetched it', () => {
  it('a stale tracking ref: GitHub moved after the last fetch, capture accepts, import refuses before reserving anything', async () => {
    const c = await prepare();
    const remote = pushElsewhere(c, 'stale');
    // The source never fetched: capture sees only the stale tracking ref and records local-ahead.
    const capture = join(c.base, 'capture-stale');
    const { manifest } = await captureHistory({ source: c.g.source, git: GIT!, out: capture });
    expect(manifest.github).toMatchObject({ head: c.g.pushedHead, relation: 'local-ahead' });
    expect(manifest.history.dataBranchCommits).not.toContain(remote);
    const refsBefore = refsOf(c.g.commonDir);
    const service = await start(c);
    const refused = await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture }));
    expect(refused.code).toBe('ORK_IMPORT_PAUSED');
    expect(refused.details).toMatchObject({ reason: 'remote-not-contained', ref: 'refs/heads/orchestrator', remote });
    expect(service.registry.list()).toEqual([]);
    expect(readdirSync(join(c.roots.home, 'graphs'))).toEqual([]);
    expect(service.keys.audit().some((a: { action: string; outcome: string }) => a.action === 'graph.import-history' && a.outcome === 'refused')).toBe(true);
    expectSourceUntouched(c, refsBefore);

    // The remedy is ordinary: reconcile GitHub's commit into the local branch, capture again, import.
    tame(c.g.source, 'fetch', '-q', 'origin');
    tame(c.g.worktree, 'merge', '-q', '--no-edit', 'refs/remotes/origin/orchestrator');
    const again = join(c.base, 'capture-reconciled');
    const reconciled = await captureHistory({ source: c.g.source, git: GIT!, out: again });
    expect(reconciled.manifest.history.dataBranchCommits).toContain(remote);
    const report = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: again });
    expect(report.registration.lifecycle).toBe('verified');
    expect(report.github).toEqual([{ ref: 'refs/heads/orchestrator', state: 'contained', revision: remote }]);
    for (const m of c.g.markers) expect(existsSync(m), m).toBe(false);
    evidence('stale-tracking.json', { capturedTracking: manifest.github, liveRemote: remote, refused, afterReconcile: report.github });
  });

  it('GitHub moving during staging blocks verification, keeps staging, and the same capture resumes once GitHub is contained again', async () => {
    const c = await prepare();
    const real = liveRef(c.g.github);
    let moved = false;
    const gh = github().serveRefs('1001', (ref) => (moved ? 'e'.repeat(40) : real(ref)));
    const service = await start(c, gh);
    const smoke = service.managed.openDisposableGraph.bind(service.managed);
    // GitHub moves after the pre-reservation check, while staging is underway.
    service.managed.openDisposableGraph = async (id: string) => {
      moved = true;
      return smoke(id);
    };
    const refused = await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture }));
    expect(refused.code).toBe('ORK_IMPORT_PAUSED');
    expect(refused.details).toMatchObject({ reason: 'remote-not-contained', remote: 'e'.repeat(40) });
    const [reg] = service.registry.list();
    expect(reg).toMatchObject({ lifecycle: 'needs-recovery', lifecycleReason: 'verification: remote-not-contained', storage: 'enrolled', activatedAt: null });
    const staged = stagedState(c, reg!.graphId);
    expect(staged).toContain('refs/heads/orchestrator');

    // Still moved: a resume refuses before touching storage, and staging is unchanged.
    const blocked = await refusal(service.registry.importHistory(ADMIN, { importId: reg!.importId, capture: c.capture }));
    expect(blocked.details).toMatchObject({ reason: 'remote-not-contained' });
    expect(service.registry.get(reg!.graphId)!.lifecycleReason).toBe('remote-check: remote-not-contained');
    expect(stagedState(c, reg!.graphId)).toBe(staged);

    service.managed.openDisposableGraph = smoke;
    moved = false;
    const resumed = await service.registry.importHistory(ADMIN, { importId: reg!.importId, capture: c.capture });
    expect(resumed.registration).toMatchObject({ graphId: reg!.graphId, lifecycle: 'verified' });
    expect(stagedState(c, reg!.graphId)).toBe(staged);
  });

  it('an unreadable live ref refuses (never treated as absent); an absent one, and an absent publication ref, are recorded', async () => {
    const c = await prepare();
    const gh = github(c.g.github);
    gh.refsDegraded = 'timeout';
    const service = await start(c, gh);
    const refused = await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture }));
    expect(refused.code).toBe('ORK_UNAVAILABLE');
    expect(refused.details).toMatchObject({ reason: 'remote-unverified', provider: 'timeout' });
    expect(service.registry.list()).toEqual([]);

    gh.refsDegraded = null;
    const report = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture, publicationRef: 'refs/heads/ork-graph' });
    expect(report.github).toEqual([
      { ref: 'refs/heads/orchestrator', state: 'contained', revision: c.g.pushedHead },
      { ref: 'refs/heads/ork-graph', state: 'absent', revision: null },
    ]);
    // Refused attempt: one read. Successful import: both refs before reserving, both again before recording verified.
    expect(gh.calls.filter((x) => x.kind === 'graphRef').map((x) => x.arg)).toEqual([
      '1001 refs/heads/orchestrator',
      '1001 refs/heads/orchestrator',
      '1001 refs/heads/ork-graph',
      '1001 refs/heads/orchestrator',
      '1001 refs/heads/ork-graph',
    ]);
  });

  it('a GitHub without the data branch at all is absent, and the import proceeds', async () => {
    const c = await prepare();
    const service = await start(c, github().serveRefs('1001', () => null));
    const report = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture });
    expect(report.github).toEqual([{ ref: 'refs/heads/orchestrator', state: 'absent', revision: null }]);
    expect(report.registration.lifecycle).toBe('verified');
  });
});

describe.skipIf(!READY)('a private recovery target binds only when the import is reserved', () => {
  const RECOVERY = { recoveryRepository: 'acme/ork-recovery', recoveryRef: 'refs/heads/ork-recovery' };
  const withRecovery = (c: Case): FakeGitHub =>
    github(c.g.github)
      .grant('7001', { repositoryId: '2001', owner: 'acme', name: 'ork-recovery', private: true })
      .grant('7001', { repositoryId: '2002', owner: 'acme', name: 'public-site', private: false })
      .install('7009', { contents: 'read' })
      .grant('7009', { repositoryId: '2003', owner: 'acme', name: 'read-only-recovery', private: true });
  const bound = (c: Case) =>
    rows(c, 'select graph_id as graphId, recovery_repository_id as repositoryId, recovery_ref as ref, recovery_installation_id as installationId from graph_registration');

  it('checks the target live before reserving anything, binds it with the reservation, and never rebinds it', async () => {
    const c = await prepare();
    const service = await start(c, withRecovery(c));
    for (const [args, code] of [
      [{ recoveryRepository: 'acme/ork-recovery' }, 'ORK_VALIDATION'],
      [{ recoveryRef: 'refs/heads/ork-recovery' }, 'ORK_VALIDATION'],
      [{ recoveryRepository: 'acme/ork-recovery', recoveryRef: 'ork-recovery' }, 'ORK_VALIDATION'],
      [{ recoveryRepository: 'git@github.com:acme/ork-recovery', recoveryRef: 'refs/heads/ork-recovery' }, 'ORK_VALIDATION'],
      [{ recoveryRepository: 'acme/public-site', recoveryRef: 'refs/heads/ork-recovery' }, 'ORK_VALIDATION'],
      [{ recoveryRepository: 'acme/read-only-recovery', recoveryRef: 'refs/heads/ork-recovery' }, 'ORK_SCOPE_DENIED'],
      [{ recoveryRepository: 'acme/not-granted', recoveryRef: 'refs/heads/ork-recovery' }, 'ORK_SCOPE_DENIED'],
      [{ publicationRef: 'refs/heads/ork-graph', recoveryRepository: 'acme/plans', recoveryRef: 'refs/heads/ork-graph' }, 'ORK_VALIDATION'],
    ] as const) {
      const refused = await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture, ...args }));
      expect(refused.code, JSON.stringify(args)).toBe(code);
    }
    expect(service.registry.list()).toEqual([]);
    expect(rows(c, 'select count(*) as n from graph_import')).toEqual([{ n: 0 }]);

    const report = await service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture, publicationRef: 'refs/heads/ork-graph', ...RECOVERY });
    const { graphId, importId } = report.registration;
    expect(report.registration).toMatchObject({
      lifecycle: 'verified',
      activatedAt: null,
      publication: { ref: 'refs/heads/ork-graph' },
      recovery: { repositoryId: '2001', ref: 'refs/heads/ork-recovery' },
    });
    expect(bound(c)).toEqual([{ graphId, repositoryId: '2001', ref: 'refs/heads/ork-recovery', installationId: '7001' }]);
    expect(service.checkpointer.status(graphId)).toMatchObject({ state: 'blocked', reason: 'not-active', target: { repositoryId: '2001', ref: 'refs/heads/ork-recovery' } });

    // Nothing rebinds it: a resume naming a target refuses before anything, and a second import is a duplicate.
    const rebind = await refusal(service.registry.importHistory(ADMIN, { importId, capture: c.capture, recoveryRepository: 'acme/plans', recoveryRef: 'refs/heads/other' }));
    expect(rebind).toMatchObject({ code: 'ORK_VALIDATION', message: expect.stringContaining('recovery target is not changed') });
    expect((await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture, ...RECOVERY }))).code).toBe(ORK_DUPLICATE_REGISTRATION);
    expect(bound(c)).toEqual([{ graphId, repositoryId: '2001', ref: 'refs/heads/ork-recovery', installationId: '7001' }]);

    // Durable across a restart.
    await stop(service);
    const again = await start(c, withRecovery(c));
    expect(again.registry.get(graphId)).toMatchObject({ lifecycle: 'verified', recovery: { repositoryId: '2001', ref: 'refs/heads/ork-recovery' } });
  });

  it('an interrupted import resumes with the target it reserved; an import naming none keeps none', async () => {
    const c = await prepare();
    const real = liveRef(c.g.github);
    let moved = false;
    const gh = withRecovery(c).serveRefs('1001', (ref) => (moved ? 'e'.repeat(40) : real(ref)));
    const service = await start(c, gh);
    const smoke = service.managed.openDisposableGraph.bind(service.managed);
    service.managed.openDisposableGraph = async (id: string) => {
      moved = true;
      return smoke(id);
    };
    expect((await refusal(service.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: c.capture, ...RECOVERY }))).code).toBe('ORK_IMPORT_PAUSED');
    const [reg] = service.registry.list();
    expect(reg).toMatchObject({ lifecycle: 'needs-recovery', recovery: { repositoryId: '2001', ref: 'refs/heads/ork-recovery' } });

    service.managed.openDisposableGraph = smoke;
    moved = false;
    expect((await refusal(service.registry.importHistory(ADMIN, { importId: reg!.importId, capture: c.capture, ...RECOVERY }))).code).toBe('ORK_VALIDATION');
    const resumed = await service.registry.importHistory(ADMIN, { importId: reg!.importId, capture: c.capture });
    expect(resumed.registration).toMatchObject({ graphId: reg!.graphId, lifecycle: 'verified', recovery: { repositoryId: '2001', ref: 'refs/heads/ork-recovery' } });

    // Unchanged for an import that names no target.
    const plain = await prepare();
    const other = await start(plain);
    const report = await other.registry.importHistory(ADMIN, { repository: 'acme/plans', capture: plain.capture });
    expect(report.registration.recovery).toBeNull();
    expect(other.checkpointer.status(report.registration.graphId)).toMatchObject({ state: 'not-configured', target: null });
  });
});
