import { Database } from 'bun:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect } from 'vitest';
import { bodyVersion, serviceHostPath, type OrkNode, type ServerMutationOutcome } from '@ork/core';
import { initializeManagedService, protectedStateDigest, type TransactionFaults } from '@ork/core/managed-state';
import type { OperationName, Receipt } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  GateControl,
  GraphRefusal,
  startApiService,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
  type AuthorityFaults,
  type IssuedKey,
} from '../src/index.js';
import type { FinalizeFaults } from '../src/journal.js';
import type { ChildConfig, KillPoint } from './recoveryChild.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * The shared harness for the receipt-recovery tests (ticket `01M44WQV74`):
 * disposable managed homes with a registered, activated format-4 graph,
 * observation of Git, SQLite and the witness from outside the service, and a
 * crash child that SIGKILLs itself at one named boundary of one write.
 * Importing it registers the per-file scratch directory and trace hooks.
 *
 * Set `ORK_RECOVERY_TRACE_DIR` to keep one JSON trace per scenario.
 */

export const HOST = serviceHostPath();
export const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
export const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
export { HOST as RUNNER };
export const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
export const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };
const CHILD = resolve(__dirname, 'recoveryChild.ts');
const TRACE_DIR = process.env.ORK_RECOVERY_TRACE_DIR ?? null;

let box: string;
let n = 0;
const running: ApiService[] = [];
export const traces: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-recovery-'));
});

afterAll(async () => {
  for (const s of running) await s.stop().catch(() => {});
  if (TRACE_DIR !== null) {
    mkdirSync(TRACE_DIR, { recursive: true });
    for (const t of traces) writeFileSync(join(TRACE_DIR, `${t.scenario as string}.json`), `${JSON.stringify(t, null, 2)}\n`);
  }
  await rm(box, { recursive: true, force: true });
});

export interface Roots {
  home: string;
  hostState: string;
}

export function makeRoots(): Roots {
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  return roots;
}

/** One-shot and standing switches the in-process tests flip. */
export interface Switches {
  transaction: TransactionFaults;
  outcome: ((id: string, o: ServerMutationOutcome<OrkNode>) => ServerMutationOutcome<OrkNode>) | null;
  beforeLoad: ((revision: string) => void) | null;
  finalize: FinalizeFaults;
}

export function switched(): { switches: Switches; faults: TransactionFaults; authorityFaults: AuthorityFaults } {
  const switches: Switches = { transaction: {}, outcome: null, beforeLoad: null, finalize: {} };
  const faults: TransactionFaults = {
    beforeWitness: () => switches.transaction.beforeWitness?.(),
    witness: {
      beforeRename: () => switches.transaction.witness?.beforeRename?.(),
      afterRename: () => switches.transaction.witness?.afterRename?.(),
    },
    beforeCommit: () => switches.transaction.beforeCommit?.(),
  };
  const authorityFaults: AuthorityFaults = {
    outcome: (id, o) => (switches.outcome === null ? o : switches.outcome(id, o)),
    beforeLoad: (revision) => switches.beforeLoad?.(revision),
    finalize: { beforeAudit: (row) => switches.finalize.beforeAudit?.(row) },
  };
  return { switches, faults, authorityFaults };
}

/** A one-shot throw: the first call throws `err`, later calls pass. */
export function once(make: () => Error): () => void {
  let fired = false;
  return () => {
    if (fired) return;
    fired = true;
    throw make();
  };
}

export const enospc = (): Error => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

export interface Fixture {
  roots: Roots;
  service: ApiService;
  gh: FakeGitHub;
  graphId: string;
  generation: string;
  writer: IssuedKey;
  reader: IssuedKey;
  /** A node created through the service, for body writes. */
  nodeId: string;
  worktree: string;
  control: GateControl;
  switches: Switches;
}

export async function start(roots: Roots, gh: FakeGitHub, extra: Partial<ApiServiceOptions> = {}) {
  const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, github: gh, reconcileIntervalMs: 0, ...extra });
  if (started.service !== null) running.push(started.service);
  return started;
}

export async function startReady(roots: Roots, gh: FakeGitHub, extra: Partial<ApiServiceOptions> = {}): Promise<ApiService> {
  const { service, diagnosis } = await start(roots, gh, extra);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  return service!;
}

export async function stop(service: ApiService): Promise<void> {
  await service.stop();
  running.splice(running.indexOf(service), 1);
}

export const admin = (roots: Roots, command: AdminCommand, args: Record<string, unknown> = {}) =>
  adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);

export async function fixture(): Promise<Fixture> {
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
  const roots = makeRoots();
  initializeManagedService(roots);
  const control = new GateControl();
  const { switches, faults, authorityFaults } = switched();
  const service = await startReady(roots, gh, { gateHooks: control.hooks, faults, authorityFaults });
  const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
  const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const writer = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const graphId = reg.registration.graphId;
  const principal = service.keys.authenticate(writer.token);
  const made = await service.graphs.invoke(principal, graphId, 'create', {
    expectGeneration: act.generation,
    operationId: randomUUID(),
    type: 'feature',
    title: 'Seed plan',
    body: 'first draft',
  });
  const nodeId = (made.result as { nodeId: string }).nodeId;
  return {
    roots,
    service,
    gh,
    graphId,
    generation: act.generation,
    writer,
    reader,
    nodeId,
    worktree: service.managed.graph(graphId).worktree,
    control,
    switches,
  };
}

// ── observation, independent of the service ───────────────────────────

export const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
export const repoOf = (f: { roots: Roots; graphId: string }): string => join(f.roots.home, 'graphs', f.graphId, 'repo');
export const headOf = (f: Fixture): string => git(repoOf(f), 'rev-parse', 'refs/heads/orchestrator');
export const commitCount = (f: Fixture): number => Number(git(repoOf(f), 'rev-list', '--count', 'refs/heads/orchestrator'));
export const dbPath = (roots: Roots): string => join(roots.home, 'service.db');

/** Read the service database with an independent read-only connection (the service is stopped or dead). */
export function peek<T>(roots: Roots, fn: (db: Database) => T): T {
  const db = new Database(dbPath(roots), { readonly: true, safeIntegers: false });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function witnessOf(roots: Roots): { sequence: number; digest: string; committed: boolean; incarnation: string } {
  const w = JSON.parse(readFileSync(join(roots.hostState, 'witness', 'service.witness.json'), 'utf8'));
  return { sequence: w.sequence, digest: w.digest, committed: w.committed, incarnation: w.incarnation };
}

export interface Observation {
  branchHead: string;
  commits: number;
  worktreeStatus: string;
  accepted: string;
  generation: string;
  target: string | null;
  needed: number;
  journal: Record<string, unknown> | null;
  audits: Array<Record<string, unknown>>;
  witness: ReturnType<typeof witnessOf>;
  database: { sequence: number; digest: string };
}

/** Git, SQLite and the witness, read from outside the service. */
export function observe(f: Fixture, operationId: string | null): Observation {
  return {
    branchHead: headOf(f),
    commits: commitCount(f),
    worktreeStatus: git(f.worktree, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching'),
    ...peek(f.roots, (db) => ({
      accepted: (db.query('select accepted_head as h from graph_enrollment where graph_id = ?').get(f.graphId) as { h: string }).h,
      generation: (db.query('select generation as g from graph_enrollment where graph_id = ?').get(f.graphId) as { g: string }).g,
      target: (db.query('select target_revision as t from graph_publication where graph_id = ?').get(f.graphId) as { t: string } | null)?.t ?? null,
      needed: Number((db.query('select needed from recovery_sequence where scope = ?').get(`graph:${f.graphId}`) as { needed: number }).needed),
      journal:
        operationId === null
          ? null
          : ((db.query('select * from operation_journal where graph_id = ? and operation_id = ?').get(f.graphId, operationId) as Record<string, unknown> | null) ?? null),
      audits:
        operationId === null
          ? []
          : (db
              .query("select action, outcome, actor_id, error_code, detail from audit_event where detail like ? order by position")
              .all(`%${operationId}%`) as Array<Record<string, unknown>>),
      database: {
        sequence: Number((db.query('select sequence as s from ork_database').get() as { s: number }).s),
        digest: protectedStateDigest(db, 'service'),
      },
    })),
    witness: witnessOf(f.roots),
  };
}

export const lockFree = (path: string): boolean => spawnSync('flock', ['-n', path, 'true']).status === 0;

/** Bounded poll until a dead service's runners have released every lock they inherited. */
export async function locksReleased(f: { roots: Roots; graphId: string }): Promise<void> {
  const locks = [join(f.roots.home, 'service.lock'), join(f.roots.hostState, 'host.lock'), join(f.roots.home, 'graphs', f.graphId, 'graph.lock')];
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (locks.every(lockFree)) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('the dead service still holds its locks');
}

/** Run one write in a child service that SIGKILLs itself at `point`. The fixture's own service must be stopped. */
export async function crash(f: Fixture, point: KillPoint, operation: OperationName, args: Record<string, unknown>) {
  const config: ChildConfig = {
    ...f.roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    token: f.writer.token,
    graphId: f.graphId,
    operation,
    args,
    point,
  };
  const path = join(box, `child-${(n += 1)}.json`);
  writeFileSync(path, JSON.stringify(config));
  const result = spawnSync(process.execPath, [CHILD, path], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ATC_SESSION_ID: '' } });
  await locksReleased(f);
  return { signal: result.signal, status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function createArgs(f: Fixture, title = 'Crash-tested plan') {
  return { expectGeneration: f.generation, operationId: randomUUID(), type: 'feature', title, body: 'made under a crash' };
}

export function setBodyArgs(f: Fixture, body = 'second draft', expectBody = 'first draft') {
  return { expectGeneration: f.generation, operationId: randomUUID(), nodeId: f.nodeId, body, expectBodyVersion: bodyVersion(expectBody) };
}

/** The receipt for an operation, as a currently authorized reader sees it. */
export function receiptOf(service: ApiService, f: Fixture, operationId: string): Receipt {
  return (service.graphs.receipt(f.graphId, operationId).result as { receipt: Receipt }).receipt;
}

/** Retry an identical request; return its receipt, whether it answered or was refused. */
export async function retry(service: ApiService, f: Fixture, operation: OperationName, args: Record<string, unknown>): Promise<{ receipt: Receipt | undefined; code?: string }> {
  try {
    const answer = await service.graphs.invoke(service.keys.authenticate(f.writer.token), f.graphId, operation, args);
    return { receipt: answer.receipt };
  } catch (err) {
    return { receipt: (err as GraphRefusal).receipt, code: (err as GraphRefusal).code };
  }
}

/** How many nodes of the graph carry this title, in the committed snapshot. */
export async function titled(service: ApiService, f: Fixture, title: string): Promise<number> {
  const snapshot = await service.graphs.authority(f.graphId).snapshot();
  return snapshot.graph.all().filter((node) => node.fm.title === title).length;
}

export const recoveredFor = (service: ApiService, operationId: string) =>
  service.recovery.flatMap((g) => g.operations).find((o) => o.operationId === operationId);

