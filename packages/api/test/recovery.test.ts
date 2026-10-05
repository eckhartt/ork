import { Database } from 'bun:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bodyVersion, formatOperationMarker, parseOperationMarker, serviceHostPath, type OrkNode, type ServerMutationOutcome } from '@ork/core';
import {
  inspectManagedState,
  initializeManagedService,
  protectedStateDigest,
  reenrollValidated,
  restoreVerified,
  ORK_RECOVERY_REQUIRED,
  type TransactionFaults,
} from '@ork/core/managed-state';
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
import type { RecoveryFaults } from '../src/recovery.js';
import type { ChildConfig, KillPoint } from './recoveryChild.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Recover interrupted operations without duplicate or false outcomes (ticket
 * `01M44WQV74`, specification `01M44SZ5ZZ` §6, §9, §11).
 *
 * Everything is real: managed homes with protected SQLite metadata and its
 * witness, the native supervised runner, Git >= 2.42, a registered and
 * activated disposable format-4 graph (the GitHub App is the in-memory
 * `FakeGitHub`), named keys over the private socket. The crash matrix runs
 * the service in a child process that SIGKILLs itself at one named boundary
 * of one write (`recoveryChild.ts`); the parent then compares Git, SQLite
 * (read independently) and the witness before the write, after the kill and
 * after restart reconciliation. Faults in this process are explicit one-shot
 * switches; nothing is ordered by sleeping. Waiting for a dead service's
 * runners to release their locks is a bounded poll on the locks themselves.
 *
 * Set `ORK_RECOVERY_TRACE_DIR` to keep one JSON trace per scenario.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };
const CHILD = resolve(__dirname, 'recoveryChild.ts');
const TRACE_DIR = process.env.ORK_RECOVERY_TRACE_DIR ?? null;

let box: string;
let n = 0;
const running: ApiService[] = [];
const traces: Array<Record<string, unknown>> = [];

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

/** One-shot and standing switches the in-process tests flip. */
interface Switches {
  transaction: TransactionFaults;
  outcome: ((id: string, o: ServerMutationOutcome<OrkNode>) => ServerMutationOutcome<OrkNode>) | null;
  beforeLoad: ((revision: string) => void) | null;
  finalize: FinalizeFaults;
}

function switched(): { switches: Switches; faults: TransactionFaults; authorityFaults: AuthorityFaults } {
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
function once(make: () => Error): () => void {
  let fired = false;
  return () => {
    if (fired) return;
    fired = true;
    throw make();
  };
}

const enospc = (): Error => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

interface Fixture {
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

async function start(roots: Roots, gh: FakeGitHub, extra: Partial<ApiServiceOptions> = {}) {
  const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY, github: gh, reconcileIntervalMs: 0, ...extra });
  if (started.service !== null) running.push(started.service);
  return started;
}

async function startReady(roots: Roots, gh: FakeGitHub, extra: Partial<ApiServiceOptions> = {}): Promise<ApiService> {
  const { service, diagnosis } = await start(roots, gh, extra);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  return service!;
}

async function stop(service: ApiService): Promise<void> {
  await service.stop();
  running.splice(running.indexOf(service), 1);
}

const admin = (roots: Roots, command: AdminCommand, args: Record<string, unknown> = {}) =>
  adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args);

async function fixture(): Promise<Fixture> {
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

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const repoOf = (f: { roots: Roots; graphId: string }): string => join(f.roots.home, 'graphs', f.graphId, 'repo');
const headOf = (f: Fixture): string => git(repoOf(f), 'rev-parse', 'refs/heads/orchestrator');
const commitCount = (f: Fixture): number => Number(git(repoOf(f), 'rev-list', '--count', 'refs/heads/orchestrator'));
const dbPath = (roots: Roots): string => join(roots.home, 'service.db');

/** Read the service database with an independent read-only connection (the service is stopped or dead). */
function peek<T>(roots: Roots, fn: (db: Database) => T): T {
  const db = new Database(dbPath(roots), { readonly: true, safeIntegers: false });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function witnessOf(roots: Roots): { sequence: number; digest: string; committed: boolean; incarnation: string } {
  const w = JSON.parse(readFileSync(join(roots.hostState, 'witness', 'service.witness.json'), 'utf8'));
  return { sequence: w.sequence, digest: w.digest, committed: w.committed, incarnation: w.incarnation };
}

interface Observation {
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
function observe(f: Fixture, operationId: string | null): Observation {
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

const lockFree = (path: string): boolean => spawnSync('flock', ['-n', path, 'true']).status === 0;

/** Bounded poll until a dead service's runners have released every lock they inherited. */
async function locksReleased(f: { roots: Roots; graphId: string }): Promise<void> {
  const locks = [join(f.roots.home, 'service.lock'), join(f.roots.hostState, 'host.lock'), join(f.roots.home, 'graphs', f.graphId, 'graph.lock')];
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (locks.every(lockFree)) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('the dead service still holds its locks');
}

/** Run one write in a child service that SIGKILLs itself at `point`. The fixture's own service must be stopped. */
async function crash(f: Fixture, point: KillPoint, operation: OperationName, args: Record<string, unknown>) {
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

function createArgs(f: Fixture, title = 'Crash-tested plan') {
  return { expectGeneration: f.generation, operationId: randomUUID(), type: 'feature', title, body: 'made under a crash' };
}

function setBodyArgs(f: Fixture, body = 'second draft', expectBody = 'first draft') {
  return { expectGeneration: f.generation, operationId: randomUUID(), nodeId: f.nodeId, body, expectBodyVersion: bodyVersion(expectBody) };
}

/** The receipt for an operation, as a currently authorized reader sees it. */
function receiptOf(service: ApiService, f: Fixture, operationId: string): Receipt {
  return (service.graphs.receipt(f.graphId, operationId).result as { receipt: Receipt }).receipt;
}

/** Retry an identical request; return its receipt, whether it answered or was refused. */
async function retry(service: ApiService, f: Fixture, operation: OperationName, args: Record<string, unknown>): Promise<{ receipt: Receipt | undefined; code?: string }> {
  try {
    const answer = await service.graphs.invoke(service.keys.authenticate(f.writer.token), f.graphId, operation, args);
    return { receipt: answer.receipt };
  } catch (err) {
    return { receipt: (err as GraphRefusal).receipt, code: (err as GraphRefusal).code };
  }
}

/** How many nodes of the graph carry this title, in the committed snapshot. */
async function titled(service: ApiService, f: Fixture, title: string): Promise<number> {
  const snapshot = await service.graphs.authority(f.graphId).snapshot();
  return snapshot.graph.all().filter((node) => node.fm.title === title).length;
}

const recoveredFor = (service: ApiService, operationId: string) =>
  service.recovery.flatMap((g) => g.operations).find((o) => o.operationId === operationId);

// ── the crash matrix ──────────────────────────────────────────────────

type Expect = 'rejected' | 'recovered' | 'maintenance-then-recovered' | 'maintenance-then-rejected' | 'finalized';

const MATRIX: Array<{ point: KillPoint; operation: 'create' | 'setBody' | 'noop'; expect: Expect }> = [];
for (const operation of ['create', 'setBody'] as const) {
  MATRIX.push(
    { point: 'gate:queued', operation, expect: 'rejected' },
    { point: 'gate:checked', operation, expect: 'rejected' },
    { point: 'gate:transitioned', operation, expect: 'rejected' },
    { point: 'before-git-commit', operation, expect: 'rejected' },
    { point: 'after-store-outcome', operation, expect: 'recovered' },
    { point: 'finalize:before-sqlite-commit', operation, expect: 'maintenance-then-recovered' },
    { point: 'finalize:after-sqlite-commit', operation, expect: 'finalized' },
    { point: 'after-finalization', operation, expect: 'finalized' },
  );
}
// A no-op body write: no commit, and a receipt that must be durable to count. Killed before that receipt is
// durable, it is rejected only once the unchanged base and clean tree are proven; after it, the receipt stands.
MATRIX.push(
  { point: 'after-store-outcome', operation: 'noop', expect: 'rejected' },
  { point: 'finalize:before-sqlite-commit', operation: 'noop', expect: 'maintenance-then-rejected' },
  { point: 'after-finalization', operation: 'noop', expect: 'finalized' },
);

describe.skipIf(!READY)('real SIGKILLs at every boundary of a write: one effect or a held outcome, never two', () => {
  it.each(MATRIX)('$operation killed at $point → $expect', async ({ point, operation, expect: outcome }) => {
    const f = await fixture();
    const name: OperationName = operation === 'noop' ? 'setBody' : operation;
    const args = operation === 'create' ? createArgs(f) : operation === 'setBody' ? setBodyArgs(f) : setBodyArgs(f, 'first draft');
    const operationId = args.operationId;
    await stop(f.service);
    const before = observe(f, operationId);

    const child = await crash(f, point, name, args);
    expect(child.signal, child.stdout + child.stderr).toBe('SIGKILL');
    expect(child.stdout).toContain(`KILL ${point}`);
    const killed = observe(f, operationId);
    const landed = killed.branchHead !== before.branchHead;

    // Between the kill and the restart, nothing moved the accepted head except a finalization that committed.
    if (outcome === 'rejected' || outcome === 'recovered' || outcome.startsWith('maintenance')) expect(killed.accepted).toBe(before.accepted);
    expect(landed).toBe(outcome === 'recovered' || outcome === 'maintenance-then-recovered' || (outcome === 'finalized' && operation !== 'noop'));
    if (landed) {
      expect(killed.commits).toBe(before.commits + 1);
      expect(parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', killed.branchHead))!.operationId).toBe(operationId);
    }

    const trace: Record<string, unknown> = { scenario: `kill-${operation}-${point.replace(/:/g, '-')}`, point, operation, expect: outcome, child: child.stdout.trim().split('\n'), before, killed };
    let service: ApiService;
    if (outcome.startsWith('maintenance')) {
      // Witness leads the database: start refuses into maintenance and repairs nothing.
      const refused = await start(f.roots, f.gh);
      expect(refused.service).toBeNull();
      expect(refused.diagnosis.state).toBe('maintenance');
      const untouched = observe(f, operationId);
      expect([untouched.journal, untouched.database, untouched.witness, untouched.accepted]).toEqual([killed.journal, killed.database, killed.witness, killed.accepted]);
      // Controlled recovery establishes the expected state: the state just before the unacknowledged transaction, named exactly.
      const layout = { ...f.roots };
      const report = inspectManagedState(layout);
      expect(report).toMatchObject({ classification: 'witness-leads', permits: 'reenroll' });
      expect(() => reenrollValidated(layout, { ...report.database!, digest: '0'.repeat(64) })).toThrow();
      reenrollValidated(layout, report.database!);
      trace.maintenance = { refused: refused.diagnosis.reasons, report: { classification: report.classification, permits: report.permits } };
    }
    service = await startReady(f.roots, f.gh);
    const after = observe(f, operationId);
    trace.after = after;
    trace.recovery = service.recovery;
    const receipt = receiptOf(service, f, operationId);
    trace.receipt = receipt;

    if (outcome === 'rejected' || outcome === 'maintenance-then-rejected') {
      expect(receipt).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_INTERRUPTED' });
      expect([after.branchHead, after.commits, after.accepted, after.target]).toEqual([before.branchHead, before.commits, before.accepted, before.target]);
      expect(recoveredFor(service, operationId)).toMatchObject({ outcome: 'rejected' });
      expect(after.audits.at(-1)).toMatchObject({ outcome: 'refused', error_code: 'ORK_INTERRUPTED' });
      expect(JSON.parse(after.audits.at(-1)!.detail as string).recovered).toBeDefined();
    } else if (outcome === 'recovered' || outcome === 'maintenance-then-recovered') {
      expect(receipt).toMatchObject({ state: 'committed', changed: true, revision: killed.branchHead });
      // One protected transaction reconstructed receipt, audit, accepted head, publication target and recovery-needed.
      expect([after.accepted, after.target, after.branchHead, after.commits]).toEqual([killed.branchHead, killed.branchHead, killed.branchHead, killed.commits]);
      expect(after.needed).toBe(killed.needed + 1);
      expect(after.journal).toMatchObject({ phase: 'committed', terminal_revision: killed.branchHead });
      expect(JSON.parse(after.journal!.result as string)).toMatchObject({ nodeId: operation === 'create' ? after.journal!.reserved_node_id : f.nodeId });
      expect(after.audits.at(-1)).toMatchObject({ outcome: 'succeeded' });
      expect(JSON.parse(after.audits.at(-1)!.detail as string).recovered).toMatchObject({ proof: 'marker', markerRevision: killed.branchHead });
      expect(recoveredFor(service, operationId)).toMatchObject({ outcome: 'committed', revision: killed.branchHead });
      expect(service.directory.availability(f.graphId)).toEqual({ available: true });
    } else {
      // Finalized before the kill: nothing to reconcile, and the receipt is the one that was written.
      expect(receipt.state).toBe('committed');
      expect(recoveredFor(service, operationId)).toBeUndefined();
      expect(after.journal).toEqual(killed.journal);
    }

    // The identical request again: the same outcome, no second node, no second commit.
    const again = await retry(service, f, name, args);
    trace.retry = again;
    expect(again.receipt).toEqual(receipt);
    expect(commitCount(f)).toBe(after.commits);
    if (operation === 'create') expect(await titled(service, f, 'Crash-tested plan')).toBe(receipt.state === 'committed' ? 1 : 0);
    // And the graph admits new writes once reconciled.
    const next = await retry(service, f, 'setBody', {
      ...setBodyArgs(f, 'after recovery', operation === 'setBody' && receipt.state === 'committed' ? 'second draft' : 'first draft'),
      expectGeneration: after.generation,
    });
    expect(next.receipt).toMatchObject({ state: 'committed', changed: true });
    traces.push(trace);
    await stop(service);
  }, 120_000);
});
