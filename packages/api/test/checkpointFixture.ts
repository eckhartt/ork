import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { initializeManagedService } from '@ork/core/managed-state';
import type { ApiService, ApiServiceOptions, CheckpointHooks, CheckpointLogRecord, IssuedKey, PublicationHooks, PublicationLogRecord } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';
import { FakeCredentials, ManualClock, git } from './publicationFixture.js';
import { ADMIN, admin, makeRoots, peek, startReady, switched, type Roots, type Switches } from './recoveryFixture.js';

/**
 * The recovery checkpoint tests' harness (ticket `01M44WRQ7V`): registered,
 * activated format-4 graphs whose registrations configure a private
 * recovery repository and ref, disposable local bare repositories standing
 * in for GitHub (`file` transport under a task-owned root), the fake
 * connector credentials and a manual clock. No real remote, App, token,
 * push, backup, restore or user home.
 */

export const RECOVERY_REF = 'refs/heads/ork-recovery';
export const PUBLICATION_REF = 'refs/heads/ork-graph';
const box = mkdtempSync(join(tmpdir(), 'ork-cp-remotes-'));
afterAll(() => rmSync(box, { recursive: true, force: true }));

export interface GraphUnderTest {
  graphId: string;
  generation: string;
  repositoryId: string;
  recoveryRepositoryId: string;
  /** The bare fixture repository standing in for the private recovery repository. */
  recoveryRemote: string;
  repo: string;
}

export interface CpFixture {
  roots: Roots;
  service: ApiService;
  gh: FakeGitHub;
  credentials: FakeCredentials;
  clock: ManualClock;
  hooks: CheckpointHooks;
  pubHooks: PublicationHooks;
  log: CheckpointLogRecord[];
  pubLog: PublicationLogRecord[];
  switches: Switches;
  remoteRoot: string;
  writer: IssuedKey;
  reader: IssuedKey;
  a: GraphUnderTest;
  b: GraphUnderTest;
}

export function bare(root: string, repositoryId: string): string {
  const path = join(root, `${repositoryId}.git`);
  mkdirSync(path);
  git(path, 'init', '--quiet', '--bare', '--initial-branch=main');
  return path;
}

/** Start (or restart) the service with publication and checkpoints over the fixture remotes; no durable scan timer. */
export async function startCheckpointing(
  f: Pick<CpFixture, 'roots' | 'gh' | 'credentials' | 'clock' | 'hooks' | 'pubHooks' | 'log' | 'pubLog' | 'remoteRoot'>,
  extra: Partial<ApiServiceOptions> = {},
): Promise<ApiService> {
  return startReady(f.roots, f.gh, {
    publication: {
      transport: { scheme: 'file', root: f.remoteRoot },
      credentials: f.credentials,
      clock: f.clock,
      hooks: f.pubHooks,
      log: (r) => f.pubLog.push(r),
    },
    checkpoints: { hooks: f.hooks, log: (r) => f.log.push(r), scanMs: 0, barrierWaitMs: 2_000 },
    ...extra,
  });
}

/**
 * Two graphs (`a`: acme/plans → private acme/plans-recovery; `b`:
 * acme/other → private acme/other-recovery). `bRemote: false` leaves b's
 * recovery repository missing on the fixture transport, so its uploads fail.
 */
export async function cpFixture(options: { bRemote?: boolean } = {}): Promise<CpFixture> {
  const gh = new FakeGitHub()
    .install('7001')
    .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true })
    .grant('7001', { repositoryId: '1002', owner: 'acme', name: 'plans-recovery', private: true })
    .grant('7001', { repositoryId: '1003', owner: 'acme', name: 'other', private: true })
    .grant('7001', { repositoryId: '1004', owner: 'acme', name: 'other-recovery', private: true });
  const roots = makeRoots();
  initializeManagedService(roots);
  const remoteRoot = mkdtempSync(join(box, 'r'));
  const recoveryA = bare(remoteRoot, '1002');
  const recoveryB = options.bRemote === false ? join(remoteRoot, '1004.git') : bare(remoteRoot, '1004');
  bare(remoteRoot, '1001');
  bare(remoteRoot, '1003');
  const clock = new ManualClock();
  const hooks: CheckpointHooks = {};
  const pubHooks: PublicationHooks = {};
  const log: CheckpointLogRecord[] = [];
  const pubLog: PublicationLogRecord[] = [];
  const credentials = new FakeCredentials(gh);
  const { switches, faults, authorityFaults } = switched();
  const base = { roots, gh, credentials, clock, hooks, pubHooks, log, pubLog, remoteRoot };
  const service = await startCheckpointing(base, { faults, authorityFaults });
  const enroll = async (repository: string, recovery: string) => {
    const reg = await service.registry.register(ADMIN, { repository, publicationRef: PUBLICATION_REF, recoveryRepository: recovery, recoveryRef: RECOVERY_REF });
    const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
    return { graphId: reg.registration.graphId, generation: act.generation };
  };
  const ga = await enroll('acme/plans', 'acme/plans-recovery');
  const gb = await enroll('acme/other', 'acme/other-recovery');
  const writer = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const graph = (g: { graphId: string; generation: string }, repositoryId: string, recoveryRepositoryId: string, recoveryRemote: string): GraphUnderTest => ({
    ...g,
    repositoryId,
    recoveryRepositoryId,
    recoveryRemote,
    repo: join(roots.home, 'graphs', g.graphId, 'repo'),
  });
  return {
    ...base,
    service,
    switches,
    writer,
    reader,
    a: graph(ga, '1001', '1002', recoveryA),
    b: graph(gb, '1003', '1004', recoveryB),
  };
}

export const principal = (f: Pick<CpFixture, 'service' | 'writer'>) => f.service.keys.authenticate(f.writer.token);

export async function create(f: Pick<CpFixture, 'service' | 'writer'>, g: GraphUnderTest, title = `plan ${randomUUID().slice(0, 8)}`) {
  return f.service.graphs.invoke(principal(f), g.graphId, 'create', {
    expectGeneration: g.generation,
    operationId: randomUUID(),
    type: 'feature',
    title,
    body: 'first draft',
  });
}

export async function sync(f: Pick<CpFixture, 'service' | 'writer'>, g: GraphUnderTest) {
  return f.service.graphs.invoke(principal(f), g.graphId, 'sync', { expectGeneration: g.generation, operationId: randomUUID() });
}

export interface Sequences {
  needed: number;
  covered: number;
}

export function sequences(f: Pick<CpFixture, 'roots'>, g: GraphUnderTest): Sequences {
  return peek(f.roots, (db) => {
    const row = db.query('select needed, covered from recovery_sequence where scope = ?').get(`graph:${g.graphId}`) as { needed: number; covered: number } | null;
    return { needed: Number(row?.needed ?? 0), covered: Number(row?.covered ?? 0) };
  });
}

export interface PartView {
  checkpointId: string;
  graphId: string;
  sequence: number;
  revision: string;
  phase: string;
  reason: string | null;
  manifestCommit: string | null;
  previousManifest: string | null;
}

export function parts(f: Pick<CpFixture, 'roots'>, g?: GraphUnderTest): PartView[] {
  return peek(f.roots, (db) =>
    (db
      .query(`select * from recovery_checkpoint_part ${g === undefined ? '' : 'where graph_id = ?'} order by checkpoint_id, graph_id`)
      .all(...(g === undefined ? [] : [g.graphId])) as Array<Record<string, unknown>>).map((r) => ({
      checkpointId: r.checkpoint_id as string,
      graphId: r.graph_id as string,
      sequence: Number(r.captured_sequence),
      revision: r.revision as string,
      phase: r.phase as string,
      reason: (r.reason as string | null) ?? null,
      manifestCommit: (r.manifest_commit as string | null) ?? null,
      previousManifest: (r.previous_manifest as string | null) ?? null,
    })),
  );
}

export const acceptedOf = (f: Pick<CpFixture, 'roots'>, g: GraphUnderTest): string =>
  peek(f.roots, (db) => (db.query('select accepted_head as h from graph_enrollment where graph_id = ?').get(g.graphId) as { h: string }).h);

/** A remote ref's commit in a bare fixture repository, or null. */
export function remoteRef(path: string, ref: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return git(path, 'rev-parse', '--verify', '--quiet', ref);
  } catch {
    return null;
  }
}

/** Every ref in a bare fixture repository. */
export function remoteRefs(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out = git(path, 'for-each-ref', '--format=%(refname) %(objectname)');
  return Object.fromEntries(out.split('\n').filter((l) => l.length > 0).map((l) => l.split(' ') as [string, string]));
}

/** A file at a commit in a bare fixture repository. */
export const remoteFile = (path: string, commit: string, file: string): string => git(path, 'show', `${commit}:${file}`);

export const exportOf = (path: string, commit: string): Record<string, unknown> => JSON.parse(remoteFile(path, commit, 'export.json')) as Record<string, unknown>;
export const manifestOf = (path: string, commit: string): Record<string, unknown> => JSON.parse(remoteFile(path, commit, 'manifest.json')) as Record<string, unknown>;

/** The local export file of one part. */
export const localExport = (f: Pick<CpFixture, 'roots'>, g: GraphUnderTest, checkpointId: string): string =>
  readFileSync(join(f.roots.home, 'graphs', g.graphId, 'checkpoints', `${checkpointId}.export.json`), 'utf8');

export const cpRef = (checkpointId: string, g: GraphUnderTest, artifact: 'graph' | 'export' | 'manifest'): string =>
  `refs/ork-recovery/checkpoints/${checkpointId}/${g.graphId}/${artifact}`;

/** Run one pass now and let it settle. */
export async function pass(f: Pick<CpFixture, 'service'>) {
  const report = await f.service.checkpointer.runNow();
  await f.service.checkpointer.settled();
  return report;
}

/** Checkpoint every outstanding graph until nothing is outstanding (bounded). */
export async function catchUp(f: Pick<CpFixture, 'service' | 'roots'>, ...graphs: GraphUnderTest[]): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    if (graphs.every((g) => sequences(f, g).covered === sequences(f, g).needed)) return;
    await pass(f);
  }
}
