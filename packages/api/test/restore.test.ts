import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DraftSaver, makeBase, openClientPersistence, openDraftStore, type DraftKey } from '@ork/core/client-persistence';
import { bodyVersion, RemoteClient, type RemoteFetch } from '@ork/core/remote';
import { fenceService, inspectManagedState, migrateInMaintenance, reenrollValidated, SERVICE_MIGRATIONS } from '@ork/core/managed-state';
import {
  activateRestore,
  readSelection,
  restoredRows,
  selectCheckpoint,
  stageRestore,
  type ApiService,
  type IssuedKey,
  type RecoverySource,
  type RestoreActivationReport,
  type Selection,
  type StageReport,
} from '../src/index.js';
import { RECOVERY_REF, PUBLICATION_REF, catchUp, cpFixture, create, remoteRef, sequences, startCheckpointing, type CpFixture, type GraphUnderTest } from './checkpointFixture.js';
import type { RestoreChildConfig, RestoreKillPoint } from './restoreChild.js';
import { ADMIN, GIT, HOST, IDENTITY, READY, admin, makeRoots, peek, start, stop, type Roots } from './recoveryFixture.js';

/**
 * Restore a coherent checkpoint with fresh authority and authentication
 * (ticket `01M44WRRXV`; specification `01M44SZ5ZZ` §11, §9, §6). The
 * ordinary administrator procedure — fence the former service, select and
 * verify the last complete checkpoint in a workspace, stage it into a fresh
 * home (inactive), activate with fresh generations — executed against
 * disposable homes, disposable local bare repositories standing in for the
 * private GitHub recovery repositories (`file` transport), fixture
 * credentials and the real native runner and Git. Planned and catastrophic
 * recovery, client drafts and uncertain saves across the restore, every
 * verification refusal and crashes inside staging and activation.
 *
 * No real GitHub resource, backup, user data, credential, key rotation,
 * service, push or deployment is involved.
 *
 * Set `ORK_RESTORE_EVIDENCE_DIR` to keep one JSON evidence record per
 * scenario: timed steps, the verified selection (the restore's manifests),
 * stage and activation reports, provenance and the observed outcomes.
 */

const RUNTIME = { runner: HOST!, git: GIT!, identity: IDENTITY };
const ORIGIN = 'https://ork.restore.fixture.test';
const EVIDENCE_DIR = process.env.ORK_RESTORE_EVIDENCE_DIR ?? null;
const CHILD = resolve(__dirname, 'restoreChild.ts');
const box = realpathSync(mkdtempSync(join(tmpdir(), 'ork-restore-')));
afterAll(() => rmSync(box, { recursive: true, force: true }));
let n = 0;

function workspace(): string {
  const path = join(box, `ws-${(n += 1)}`);
  mkdirSync(path, { mode: 0o700 });
  return path;
}

const transportOf = (f: CpFixture) => ({ ...RUNTIME, transport: { scheme: 'file' as const, root: f.remoteRoot }, credentials: f.credentials });
const sourceOf = (g: GraphUnderTest, checkpointId?: string): RecoverySource => ({
  repositoryId: g.recoveryRepositoryId,
  installationId: '7001',
  ref: RECOVERY_REF,
  ...(checkpointId === undefined ? {} : { checkpointId }),
});

const git = (cwd: string, args: string[], input?: string): string =>
  execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8', input, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@ork.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@ork.invalid' } }).trim();

const evidence = (scenario: string, record: Record<string, unknown>): void => {
  if (EVIDENCE_DIR === null) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(join(EVIDENCE_DIR, `${scenario}.json`), `${JSON.stringify({ scenario, recordedAt: new Date().toISOString(), ...record }, null, 2)}\n`);
};

/** A timed manual step, as the runbook names it. */
async function step<T>(log: Array<{ step: string; ms: number }>, name: string, work: () => Promise<T> | T): Promise<T> {
  const t0 = performance.now();
  try {
    return await work();
  } finally {
    log.push({ step: name, ms: Math.round(performance.now() - t0) });
  }
}

/** The loopback carrier for a client: to whichever service is current, with a switch that loses the next write reply. */
const wire = { loseNextReply: false };
const carry =
  (target: () => string): RemoteFetch =>
  async (url, init) => {
    if (!url.startsWith(`${ORIGIN}/`)) throw new Error(`the fixture only carries ${ORIGIN}`);
    const response = await fetch(`${target()}${url.slice(ORIGIN.length)}`, init);
    if (init.method === 'POST' && wire.loseNextReply) {
      wire.loseNextReply = false;
      await response.text();
      throw new TypeError('fetch failed: socket hang up (fixture)');
    }
    return response;
  };

/** A client device: a credential reference (rebound after the restore), its durable drafts, and one endpoint profile. */
class Device {
  token: string;
  readonly root: string;
  constructor(
    readonly serviceId: string,
    private readonly endpoint: () => ApiService,
    token: string,
  ) {
    this.token = token;
    this.root = join(box, `device-${(n += 1)}`);
  }
  client(): RemoteClient {
    return new RemoteClient({ origin: ORIGIN, serviceId: this.serviceId, credential: async () => this.token, fetch: carry(() => this.endpoint().http.url) });
  }
  saver(graphId: string, nodeId: string): DraftSaver {
    const key: DraftKey = { serviceId: this.serviceId, graphId, nodeId };
    return new DraftSaver({ store: openDraftStore(openClientPersistence(this.root)), transport: this.client(), key });
  }
  async based(saver: DraftSaver): Promise<void> {
    const read = await this.client().body(saver.key.graphId, saver.key.nodeId);
    saver.recordBase(makeBase(read.generation!, read.result.body, read.result.bodyVersion));
  }
}

const commits = (repo: string): number => Number(git(repo, ['rev-list', '--count', 'refs/heads/orchestrator']));
const head = (repo: string): string => git(repo, ['rev-parse', 'refs/heads/orchestrator']);
const history = (repo: string): string => git(repo, ['rev-list', '--parents', 'refs/heads/orchestrator']);
const tree = (repo: string): string => git(repo, ['rev-parse', 'refs/heads/orchestrator^{tree}']);
const generationOf = (roots: Roots, graphId: string): string =>
  peek(roots, (db) => (db.query('select generation as g from graph_enrollment where graph_id = ?').get(graphId) as { g: string }).g);
const serviceIdOf = (roots: Roots): string => peek(roots, (db) => (db.query('select service_id as s from service_identity').get() as { s: string }).s);
const journalOf = (roots: Roots, graphId: string) =>
  peek(roots, (db) =>
    (db.query("select operation_id, phase, request_digest, terminal_revision, error_code, result from operation_journal where graph_id = ? and phase in ('committed','rejected') order by operation_id").all(graphId) as Array<Record<string, unknown>>),
  );

async function newKey(roots: Roots, name: string, tier: 'read' | 'read-write' = 'read-write'): Promise<IssuedKey> {
  return (await admin(roots, 'keys.issue', { name, tier })) as IssuedKey;
}

async function refusal(work: Promise<unknown>): Promise<{ code?: string; reason?: string; message: string }> {
  try {
    await work;
  } catch (err) {
    return { code: (err as { code?: string }).code, reason: (err as { reason?: string }).reason, message: (err as Error).message };
  }
  throw new Error('expected a refusal');
}

/** Run one restore step in a child that SIGKILLs itself at `point`. */
function crashChild(config: Omit<RestoreChildConfig, 'runner' | 'git' | 'identity'>): { signal: NodeJS.Signals | null; stdout: string } {
  const path = join(box, `child-${(n += 1)}.json`);
  writeFileSync(path, JSON.stringify({ ...config, ...RUNTIME }));
  const result = spawnSync(process.execPath, [CHILD, path], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, ATC_SESSION_ID: '' } });
  return { signal: result.signal, stdout: result.stdout };
}

/** Every permanent lock file under these roots. */
function lockFiles(roots: Roots): string[] {
  const graphs = join(roots.home, 'graphs');
  return [
    join(roots.home, 'service.lock'),
    join(roots.hostState, 'host.lock'),
    ...(existsSync(graphs) ? readdirSync(graphs).map((g) => join(graphs, g, 'graph.lock')) : []),
  ].filter((p) => existsSync(p));
}

/** Bounded poll until a killed child's runner and Git descendants have released every lock they inherited. */
async function drained(roots: Roots): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (lockFiles(roots).every((lock) => spawnSync('flock', ['-n', lock, 'true']).status === 0)) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('the killed restore child\'s descendants still hold its locks');
}

describe.skipIf(!READY)('planned recovery: everything accepted is restored under fresh authority and authentication', () => {
  it('fence, select, stage (inactive), activate; graph, receipts, claims and registration agree; no credential survives; clients reconcile', async () => {
    const runbook: Array<{ step: string; ms: number }> = [];
    const f = await cpFixture();
    const { a, b } = f;
    const serviceId = serviceIdOf(f.roots);
    let current: ApiService = f.service;
    const device = new Device(serviceId, () => current, f.writer.token);

    // ── the former service's accepted history ──
    const made = await create(f, a, 'Plan to restore');
    const nodeId = (made.result as { nodeId: string }).nodeId;
    const w = f.service.keys.authenticate(f.writer.token);
    const edited = await f.service.graphs.invoke(w, a.graphId, 'setBody', {
      expectGeneration: a.generation,
      operationId: randomUUID(),
      nodeId,
      body: 'second draft',
      expectBodyVersion: bodyVersion('first draft'),
    });
    const noop = await f.service.graphs.invoke(w, a.graphId, 'setBody', {
      expectGeneration: a.generation,
      operationId: randomUUID(),
      nodeId,
      body: 'second draft',
      expectBodyVersion: bodyVersion('second draft'),
    });
    const rejectedId = randomUUID();
    await expect(
      f.service.graphs.invoke(w, a.graphId, 'setBody', { expectGeneration: a.generation, operationId: rejectedId, nodeId, body: 'x', expectBodyVersion: bodyVersion('stale') }),
    ).rejects.toMatchObject({ code: 'ORK_BODY_CONFLICT' });
    const claimed = await f.service.graphs.invoke(w, a.graphId, 'claim', { expectGeneration: a.generation, operationId: randomUUID(), nodeId, owner: 'restore-builder' });
    const claimBefore = await f.service.graphs.invoke(w, a.graphId, 'claimInfo', { nodeId });
    expect(claimed.receipt).toMatchObject({ state: 'committed' });
    // A device's save, accepted and settled before the checkpoint; another whose reply was lost (its receipt is included).
    const draftTarget = (await create(f, a, 'Draft target')).result as { nodeId: string };
    const settled = device.saver(a.graphId, draftTarget.nodeId);
    await device.based(settled);
    settled.edit('saved on the former service', settled.view().revision);
    expect(await settled.submit()).toMatchObject({ outcome: 'accepted' });
    const lostTarget = (await create(f, a, 'Lost reply target')).result as { nodeId: string };
    const uncertain = device.saver(a.graphId, lostTarget.nodeId);
    await device.based(uncertain);
    uncertain.edit('committed, reply lost', uncertain.view().revision);
    wire.loseNextReply = true;
    expect((await uncertain.submit()).outcome).toBe('unknown');
    await create(f, b, 'Other graph plan');
    await f.service.registry.suspend(b.graphId, 'fixture-suspension', { administrator: ADMIN });

    // Planned recovery first captures all available accepted history: every graph covered by a verified checkpoint.
    await step(runbook, 'capture: checkpoint everything accepted', () => catchUp(f, a, b));
    for (const g of [a, b]) expect(sequences(f, g).covered).toBe(sequences(f, g).needed);
    const former = {
      heads: { a: head(a.repo), b: head(b.repo) },
      history: { a: history(a.repo), b: history(b.repo) },
      trees: { a: tree(a.repo), b: tree(b.repo) },
      journal: { a: journalOf(f.roots, a.graphId), b: journalOf(f.roots, b.graphId) },
      generations: { a: generationOf(f.roots, a.graphId), b: generationOf(f.roots, b.graphId) },
      registrations: f.service.registry.list(),
      events: f.service.registry.history(a.graphId).map((e) => e.event),
      hashes: peek(f.roots, (db) => (db.query('select secret_hash as h from credential where secret_hash is not null').all() as Array<{ h: string }>).map((r) => r.h)),
      keys: f.service.keys.list(),
      audit: peek(f.roots, (db) => (db.query('select count(*) as n from audit_event').get() as { n: number }).n),
    };
    await step(runbook, 'stop the former service', () => stop(f.service));

    // ── fence the former service: it never starts again ──
    const fence = await step(runbook, 'fence the former service (planned)', () => fenceService(f.roots, { mode: 'planned', reason: 'planned HTPC replacement (fixture)' }));
    expect(fence).toMatchObject({ serviceId, mode: 'planned', alreadyFenced: false });
    expect(fence.graphs!.map((g) => g.covered)).toEqual([true, true]);
    const formerStart = await start(f.roots, f.gh);
    expect(formerStart.service).toBeNull();
    expect(formerStart.diagnosis).toMatchObject({ state: 'maintenance', reasons: [{ code: 'ORK_SERVICE_FENCED' }] });
    const inspected = inspectManagedState(f.roots);
    expect(inspected.fence).toMatchObject({ serviceId, mode: 'planned' });
    expect(() => reenrollValidated(f.roots, inspected.database!)).toThrow(/fenced/);
    expect(() => migrateInMaintenance(f.roots, { expect: inspected.database! })).toThrow(/fenced/);

    // ── select and verify, in a private workspace ──
    const ws = workspace();
    const selection: Selection = await step(runbook, 'select and verify the last complete checkpoints', () =>
      selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(a), sourceOf(b)], expectServiceId: serviceId }),
    );
    expect(selection.serviceId).toBe(serviceId);
    expect(selection.graphs.map((g) => g.graphId).sort()).toEqual([a.graphId, b.graphId].sort());
    for (const g of selection.graphs) {
      const repo = g.graphId === a.graphId ? a.repo : b.repo;
      expect(g.graph.revision).toBe(head(repo));
      expect(g.manifestCommit).toBe(remoteRef(g.graphId === a.graphId ? a.recoveryRemote : b.recoveryRemote, RECOVERY_REF));
      expect(g.recovery.private).toBe(true);
      expect(g.graph.fsck).toBe('clean');
      expect(g.obsoleteGeneration).toBe(former.generations[g.graphId === a.graphId ? 'a' : 'b']);
    }
    const exportsText = readdirSync(join(ws, 'exports')).map((file) => readFileSync(join(ws, 'exports', file), 'utf8'));
    expect(former.hashes.length).toBeGreaterThan(0);
    for (const hash of former.hashes) expect(exportsText.join('\n')).not.toContain(hash);
    expect(exportsText.join('\n')).not.toContain(f.writer.token.split('.').at(-1)!);

    // ── stage into a fresh home: complete, and inactive ──
    const roots = makeRoots();
    const staged: StageReport = await step(runbook, 'stage into a fresh home (inactive)', () => stageRestore(transportOf(f), { ...roots, workspace: ws }));
    expect(staged).toMatchObject({ serviceId, complete: true });
    expect(staged.graphs.map((g) => g.outcome)).toEqual(['staged', 'staged']);
    expect(serviceIdOf(roots)).toBe(serviceId);
    const inactive = await startCheckpointing({ ...f, roots });
    current = inactive;
    expect(inactive.directory.list().map((g) => [g.graphId, g.availability, g.reason]).sort()).toEqual(
      [
        [a.graphId, 'unavailable', 'needs-recovery'],
        // Suspension is restored too, and reported first.
        [b.graphId, 'unavailable', 'suspended'],
      ].sort(),
    );
    expect(() => inactive.keys.authenticate(f.writer.token)).toThrow();
    expect(inactive.checkpointer.status(a.graphId)).toMatchObject({ state: 'blocked', reason: 'not-active' });
    expect(inactive.publisher.status(a.graphId).state).not.toBe('published');
    const probe = await newKey(roots, 'staged-probe', 'read');
    await expect(new Device(serviceId, () => inactive, probe.token).client().body(a.graphId, nodeId)).rejects.toMatchObject({ code: 'ORK_UNAVAILABLE' });
    await stop(inactive);

    // ── activate: refused without evidence about the former authority, then with its fence ──
    expect(await refusal(activateRestore(RUNTIME, roots))).toMatchObject({ reason: 'former-authority-uncertain' });
    const foreign = { ...fence, serviceId: 'svc-00000000000000000000000000000000' };
    expect(await refusal(activateRestore(RUNTIME, { ...roots, former: { fence: foreign } }))).toMatchObject({ reason: 'former-authority-uncertain' });
    const activated: RestoreActivationReport = await step(runbook, 'activate with fresh generations', () => activateRestore(RUNTIME, { ...roots, former: { fence } }));
    expect(activated).toMatchObject({ serviceId, mode: 'planned', credentials: { usable: 0 }, oauth: { state: 'absent' } });
    expect(activated.loss.map((l) => l.acceptedAfterCheckpoint)).toEqual(['none', 'none']);

    // ── the restored service ──
    const restored = await step(runbook, 'start the restored service', () => startCheckpointing({ ...f, roots }));
    current = restored;
    for (const [g, key] of [
      [a, 'a'],
      [b, 'b'],
    ] as const) {
      const repo = join(roots.home, 'graphs', g.graphId, 'repo');
      // Graph history, content, config, claims: the pinned checkpoint, commit for commit.
      expect(head(repo)).toBe(former.heads[key]);
      expect(history(repo)).toBe(former.history[key]);
      expect(tree(repo)).toBe(former.trees[key]);
      // Receipts and their deduplication tombstones: exactly the former terminal journal.
      expect(journalOf(roots, g.graphId)).toEqual(former.journal[key]);
      // A fresh generation, never the former one or the staged one.
      const generation = generationOf(roots, g.graphId);
      expect(generation).not.toBe(former.generations[key]);
      expect(generation).toBe(activated.graphs.find((x) => x.graphId === g.graphId)!.generation);
    }
    // Registration and identity: the same stable repository IDs, recovery targets and suspension.
    const regs = restored.registry.list();
    for (const before of former.registrations) {
      const after = regs.find((r) => r.graphId === before.graphId)!;
      expect(after).toMatchObject({
        repositoryId: before.repositoryId,
        displayOwner: before.displayOwner,
        displayName: before.displayName,
        importId: before.importId,
        publication: before.publication,
        recovery: before.recovery,
        accessState: before.accessState,
        lifecycle: 'active',
        verificationHealth: 'degraded',
        verificationReason: 'restored-unverified',
      });
    }
    expect(regs.find((r) => r.graphId === b.graphId)).toMatchObject({ accessState: 'suspended', accessReason: 'fixture-suspension' });
    expect(restored.registry.history(a.graphId).map((e) => e.event)).toEqual([...former.events, 'restore-staged', 'restored']);
    // Supported metadata re-enrolled under controlled witness/incarnation replacement.
    const restoredIncarnation = restored.managed.metadata.expected.incarnation;
    expect(restoredIncarnation).not.toBe(inspected.database!.incarnation);
    // No named key hash, no usable credential, no OAuth state.
    // (The one key issued while staged, `staged-probe`, is the administrator's new key, not a restored one.)
    const restoredKeys = restored.keys.list().filter((k) => k.credentialId !== probe.credentialId);
    expect(restoredKeys.map((k) => k.credentialId).sort()).toEqual(former.keys.map((k) => k.credentialId).sort());
    expect(restoredKeys.every((k) => k.revokedAt !== null)).toBe(true);
    expect(peek(roots, (db) => (db.query('select count(*) as n from credential where secret_hash is not null and credential_id <> ?').get(probe.credentialId) as { n: number }).n)).toBe(0);
    expect(() => restored.keys.authenticate(f.writer.token)).toThrow();
    expect(restored.managed.oauth).toBeNull();
    expect(restored.managed.diagnosis().oauth).toMatchObject({ state: 'absent' });
    expect(existsSync(join(roots.home, 'oauth.db'))).toBe(false);
    // The former audit is kept and the restore audited.
    expect(peek(roots, (db) => (db.query("select count(*) as n from audit_event where action = 'service.restore'").get() as { n: number }).n)).toBe(2);
    expect(peek(roots, (db) => (db.query('select count(*) as n from audit_event').get() as { n: number }).n)).toBe(former.audit + 3); // two restore audits and the staged probe key's issuance

    // ── fresh authentication: the old credential refuses; a reissued key works ──
    const oldClient = device.client();
    await expect(oldClient.body(a.graphId, nodeId)).rejects.toMatchObject({ code: 'ORK_UNAUTHENTICATED' });
    const reissued = await step(runbook, 'reissue a named key', () => newKey(roots, 'writer-after-restore'));
    device.token = reissued.token; // rebind the device's credential reference
    const read = await device.client().body(a.graphId, nodeId);
    expect(read.result.body).toBe('second draft');
    expect(read.generation).toBe(generationOf(roots, a.graphId));

    // A stale request cannot write, even though its body version matches the restored content again.
    const before = commits(join(roots.home, 'graphs', a.graphId, 'repo'));
    await expect(
      device.client().write(a.graphId, 'setBody', { operationId: randomUUID(), expectGeneration: former.generations.a, nodeId, body: 'stale writer', expectBodyVersion: bodyVersion('second draft') }),
    ).rejects.toMatchObject({ code: 'ORK_STALE_GENERATION' });
    expect(commits(join(roots.home, 'graphs', a.graphId, 'repo'))).toBe(before);

    // Included receipts answer as they did; the claim survives as graph coordination data.
    const receiptOf = async (id: string) => (await device.client().operationStatus(a.graphId, id)).result.receipt;
    expect(await receiptOf(edited.receipt!.operationId)).toMatchObject({ state: 'committed', revision: edited.receipt!.revision });
    expect(await receiptOf(noop.receipt!.operationId)).toMatchObject({ state: 'committed', changed: false });
    expect(await receiptOf(rejectedId)).toMatchObject({ state: 'rejected', errorCode: 'ORK_BODY_CONFLICT' });
    const claim = await restored.graphs.invoke(restored.keys.authenticate(reissued.token), a.graphId, 'claimInfo', { nodeId });
    expect((claim.result as { claim: unknown }).claim).toEqual((claimBefore.result as { claim: unknown }).claim);
    expect((claim.result as { claim: { owner: string } }).claim.owner).toBe('restore-builder');

    // Client reconciliation: the lost reply's included receipt settles it; the settled draft rebases onto the new generation.
    const uncertainAfter = device.saver(a.graphId, lostTarget.nodeId);
    expect(await uncertainAfter.reconcile()).toMatchObject({ outcome: 'local', reason: 'nothing-to-send' });
    expect(uncertainAfter.view().status).toBe('accepted');
    expect(uncertainAfter.view().record!.base.generation).toBe(generationOf(roots, a.graphId));
    const settledAfter = device.saver(a.graphId, draftTarget.nodeId);
    expect(await settledAfter.reconcile()).toMatchObject({ outcome: 'local', reason: 'nothing-to-send' });
    expect(commits(join(roots.home, 'graphs', a.graphId, 'repo'))).toBe(before);
    // New work under the new authority, its receipt fresh.
    settledAfter.edit('written after the restore', settledAfter.view().revision);
    expect(await settledAfter.submit()).toMatchObject({ outcome: 'accepted', receipt: { state: 'committed', generation: generationOf(roots, a.graphId) } });

    // Publication is a fast-forward from what the former service published; the next checkpoint follows the restored one.
    const published = await restored.publisher.publishNow(a.graphId);
    expect(published).toMatchObject({ kind: 'published' });
    await catchUp({ service: restored, roots }, a);
    const next = restored.checkpointer.status(a.graphId);
    expect(next).toMatchObject({ state: 'covered' });
    expect(next.lastRecoverable!.checkpointId).not.toBe(selection.graphs.find((g) => g.graphId === a.graphId)!.checkpointId);
    expect(git(a.recoveryRemote, ['merge-base', '--is-ancestor', selection.graphs.find((g) => g.graphId === a.graphId)!.manifestCommit, RECOVERY_REF])).toBe('');
    await stop(restored);
    const restoredState = inspectManagedState(roots);
    expect(restoredState).toMatchObject({ classification: 'consistent', fence: null });
    expect(restoredState.database!.incarnation).toBe(restoredIncarnation);

    evidence('planned-restore', {
      runbook,
      selection,
      stage: staged,
      activation: activated,
      fence: { ...fence, alreadyFenced: undefined },
      observed: {
        serviceIdPreserved: true,
        heads: former.heads,
        formerGenerations: former.generations,
        restoredGenerations: Object.fromEntries(activated.graphs.map((g) => [g.graphId, g.generation])),
        formerIncarnation: inspected.database!.incarnation,
        restoredIncarnation: restoredState.database!.incarnation,
        receipts: { a: former.journal.a.length, b: former.journal.b.length },
        oldTokenRefused: 'ORK_UNAUTHENTICATED',
        staleGenerationRefused: 'ORK_STALE_GENERATION',
        formerStartRefused: 'ORK_SERVICE_FENCED',
      },
    });
  }, 300_000);
});

describe.skipIf(!READY)('catastrophic recovery: the last checkpoint is the boundary, and the loss is stated', () => {
  it('post-checkpoint history stays explicit unknown/loss: never replayed under a new ID, never written by a stale generation', async () => {
    const runbook: Array<{ step: string; ms: number }> = [];
    const f = await cpFixture();
    const { a } = f;
    const serviceId = serviceIdOf(f.roots);
    let current: ApiService = f.service;
    const device = new Device(serviceId, () => current, f.writer.token);

    // Before the checkpoint: a save whose reply was lost (its receipt will be included), and a node a later save edits.
    const included = ((await create(f, a, 'Included target')).result as { nodeId: string }).nodeId;
    const before = device.saver(a.graphId, included);
    await device.based(before);
    before.edit('included, reply lost', before.view().revision);
    wire.loseNextReply = true;
    expect((await before.submit()).outcome).toBe('unknown');
    const lostNode = ((await create(f, a, 'Edited after checkpoint')).result as { nodeId: string }).nodeId;
    const after = device.saver(a.graphId, lostNode);
    await device.based(after);
    await step(runbook, 'last successful checkpoint', () => catchUp(f, a));
    const checkpointed = head(a.repo);

    // After the checkpoint: accepted by the former service, never checkpointed — a body save whose reply was lost, and a new node.
    after.edit('accepted after the checkpoint, reply lost', after.view().revision);
    wire.loseNextReply = true;
    expect((await after.submit()).outcome).toBe('unknown');
    const createdLater = ((await create(f, a, 'Created after checkpoint')).result as { nodeId: string }).nodeId;
    const lostOperation = after.view().record!.inFlight!;
    const formerHead = head(a.repo);
    expect(formerHead).not.toBe(checkpointed);
    // The former service published that later history to the graph publication ref before it was lost.
    expect(await f.service.publisher.publishNow(a.graphId)).toMatchObject({ kind: 'published' });
    const publicationRemote = join(f.remoteRoot, `${a.repositoryId}.git`);
    expect(remoteRef(publicationRemote, PUBLICATION_REF)).toBe(formerHead);
    const formerGeneration = generationOf(f.roots, a.graphId);
    await stop(f.service);

    // The host is lost: nothing fences it, nothing records what it accepted last.
    const ws = workspace();
    const selection = await step(runbook, 'select and verify the last complete checkpoint', () => selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(a)] }));
    expect(selection.graphs[0]!.graph.revision).toBe(checkpointed);
    const roots = makeRoots();
    await step(runbook, 'stage into a fresh home (inactive)', () => stageRestore(transportOf(f), { ...roots, workspace: ws }));
    expect(await refusal(activateRestore(RUNTIME, roots))).toMatchObject({ reason: 'former-authority-uncertain' });
    expect(await refusal(activateRestore(RUNTIME, { ...roots, former: { lost: { reason: 'HTPC disk destroyed (fixture)' } } }))).toMatchObject({ reason: 'loss-not-accepted' });
    const activated = await step(runbook, 'activate, accepting the loss after the checkpoint', () =>
      activateRestore(RUNTIME, { ...roots, former: { lost: { reason: 'HTPC disk destroyed (fixture)' } }, acceptLoss: true }),
    );
    expect(activated).toMatchObject({ mode: 'catastrophic', former: { evidence: 'declared-lost' } });
    expect(activated.loss).toEqual([expect.objectContaining({ graphId: a.graphId, acceptedAfterCheckpoint: 'unknown', restoredRevision: checkpointed })]);
    expect(activated.loss[0]!.statement).toMatch(/lost or unknown/);

    const restored = await startCheckpointing({ ...f, roots });
    current = restored;
    const repo = join(roots.home, 'graphs', a.graphId, 'repo');
    expect(head(repo)).toBe(checkpointed);
    const reissued = await newKey(roots, 'writer-after-loss');
    device.token = reissued.token;
    const count = commits(repo);

    // The included uncertain save reconciles by its original receipt.
    const beforeAfter = device.saver(a.graphId, included);
    expect(await beforeAfter.reconcile()).toMatchObject({ outcome: 'local', reason: 'nothing-to-send' });
    expect(beforeAfter.view().status).toBe('accepted');

    // The lost one: no receipt, another generation — held unknown with its text, never resent, never under a new ID.
    const afterAfter = device.saver(a.graphId, lostNode);
    const outcome = await afterAfter.reconcile();
    expect(outcome).toMatchObject({ outcome: 'held' });
    const record = afterAfter.view().record!;
    expect(record.hold).toMatchObject({ reason: 'generation-changed' });
    expect(record.inFlight).toMatchObject({ operationId: lostOperation.operationId, state: 'unknown' });
    expect(record.pending?.text ?? record.recoveries.map((r) => r.text).join('\n')).toContain('accepted after the checkpoint, reply lost');
    await expect(device.client().operationStatus(a.graphId, lostOperation.operationId)).rejects.toMatchObject({ code: 'ORK_OPERATION_NOT_FOUND' });
    expect(commits(repo)).toBe(count);
    // An identical retry of the lost request — the old ID, the old generation — cannot write.
    await expect(device.client().write(a.graphId, 'setBody', lostOperation.args)).rejects.toMatchObject({ code: 'ORK_STALE_GENERATION', outcome: 'unknown' });
    // … and through GraphService itself, the boundary HTTP and MCP share: refused before anything is reserved.
    const viaService = await refusal(restored.graphs.invoke(restored.keys.authenticate(reissued.token), a.graphId, 'setBody', lostOperation.args));
    expect(viaService.code).toBe('ORK_STALE_GENERATION');
    expect(commits(repo)).toBe(count);
    // The retries record nothing: the lost ID is still unknown — never a definite rejection — and says so machine-readably.
    expect(peek(roots, (db) => db.query('select phase from operation_journal where operation_id = ?').get(lostOperation.operationId))).toBeNull();
    const notFound = await device
      .client()
      .operationStatus(a.graphId, lostOperation.operationId)
      .then(
        () => null,
        (err: { code: string; details: Record<string, unknown> }) => err,
      );
    expect(notFound).toMatchObject({
      code: 'ORK_OPERATION_NOT_FOUND',
      details: { outcome: 'unknown', restored: { restoreId: activated.restoreId, checkpointId: selection.graphs[0]!.checkpointId, mode: 'catastrophic', acceptedAfterCheckpoint: 'unknown' } },
    });
    // The draft, reconciled again after those retries, is still held unknown under its original ID with its text.
    const again = device.saver(a.graphId, lostNode);
    expect(await again.reconcile()).toMatchObject({ outcome: 'held' });
    expect(again.view().record!.inFlight).toMatchObject({ operationId: lostOperation.operationId, state: 'unknown' });
    expect(commits(repo)).toBe(count);
    expect(generationOf(roots, a.graphId)).not.toBe(formerGeneration);
    // The node created after the checkpoint is not in the restored graph: an explicit loss, not a silent re-creation.
    await expect(device.client().body(a.graphId, createdLater)).rejects.toMatchObject({ code: 'ORK_NOT_FOUND' });

    // What the former service published after the checkpoint is never overwritten: publication pauses for reconciliation.
    expect(await restored.publisher.publishNow(a.graphId)).toMatchObject({ kind: 'paused' });
    expect(remoteRef(publicationRemote, PUBLICATION_REF)).toBe(formerHead);
    expect(restored.publisher.status(a.graphId)).toMatchObject({ state: 'paused' });
    await stop(restored);

    evidence('catastrophic-restore', {
      runbook,
      selection,
      activation: activated,
      observed: { checkpointed, formerHead, lostOperation: lostOperation.operationId, publicationPaused: true, staleRetry: 'ORK_STALE_GENERATION', receiptAfterLoss: 'ORK_OPERATION_NOT_FOUND' },
    });
  }, 300_000);

  it('a catastrophic fence on a reachable former home states exactly what is lost', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a, 'Checkpointed');
    await catchUp(f, a);
    await create(f, a, 'Accepted later');
    const needed = sequences(f, a).needed;
    const formerHead = head(a.repo);
    await stop(f.service);
    // A planned fence refuses: not everything accepted is checkpointed.
    expect(() => fenceService(f.roots, { mode: 'planned', reason: 'would lose history' })).toThrow(/would lose accepted history/);
    expect(inspectManagedState(f.roots).fence).toBeNull();
    const fence = fenceService(f.roots, { mode: 'catastrophic', reason: 'disk failing (fixture)' });
    expect(fence.graphs!.find((g) => g.graphId === a.graphId)).toMatchObject({ covered: false, recoveryNeededSequence: needed, acceptedHead: formerHead });
    expect(fenceService(f.roots, { mode: 'planned', reason: 'again' })).toMatchObject({ alreadyFenced: true, mode: 'catastrophic' });
    const ws = workspace();
    await selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(a), sourceOf(f.b)] });
    const roots = makeRoots();
    await stageRestore(transportOf(f), { ...roots, workspace: ws });
    // The planned check is the fence's: a catastrophic fence never passes as planned, and its loss must be accepted.
    expect(await refusal(activateRestore(RUNTIME, { ...roots, former: { fence } }))).toMatchObject({ reason: 'loss-not-accepted' });
    const activated = await activateRestore(RUNTIME, { ...roots, former: { fence }, acceptLoss: true });
    const lossA = activated.loss.find((l) => l.graphId === a.graphId)!;
    expect(lossA).toMatchObject({ acceptedAfterCheckpoint: 'lost', former: { acceptedHead: formerHead, neededSequence: needed } });
    expect(lossA.statement).toMatch(/the difference is lost/);
  }, 300_000);
});

// ── verification refusals: only a complete verified checkpoint is selected ──

/** Rebuild one checkpoint in a bare fixture remote with an edited export or manifest, moving its refs (tampering/corruption). */
function forge(remote: string, checkpointId: string, graphId: string, edit: { export?: (doc: Record<string, unknown>) => void; manifest?: (doc: Record<string, unknown>) => void }): void {
  const base = `refs/ork-recovery/checkpoints/${checkpointId}/${graphId}`;
  const manifestCommit = git(remote, ['rev-parse', `${base}/manifest`]);
  const parent = git(remote, ['rev-list', '--parents', '-n1', manifestCommit]).split(' ')[1];
  const manifest = JSON.parse(git(remote, ['show', `${manifestCommit}:manifest.json`])) as Record<string, unknown>;
  let exportFacts = manifest.export as Record<string, unknown>;
  if (edit.export !== undefined) {
    const doc = JSON.parse(git(remote, ['show', `${manifestCommit}:export.json`])) as Record<string, unknown>;
    edit.export(doc);
    const text = `${JSON.stringify(doc)}\n`;
    const exportBlob = git(remote, ['hash-object', '-w', '--stdin'], text);
    const exportTree = git(remote, ['mktree'], `100644 blob ${exportBlob}\texport.json\n`);
    const exportCommit = git(remote, ['commit-tree', exportTree, '-m', 'forged export']);
    git(remote, ['update-ref', `${base}/export`, exportCommit]);
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    exportFacts = { ...exportFacts, blob: exportBlob, commit: exportCommit, sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) };
    manifest.export = exportFacts;
  }
  edit.manifest?.(manifest);
  const manifestBlob = git(remote, ['hash-object', '-w', '--stdin'], `${JSON.stringify(manifest)}\n`);
  const manifestTree = git(remote, ['mktree'], `100644 blob ${exportFacts.blob as string}\texport.json\n100644 blob ${manifestBlob}\tmanifest.json\n`);
  const forged = git(remote, ['commit-tree', manifestTree, ...(parent === undefined ? [] : ['-p', parent]), '-m', 'forged manifest']);
  git(remote, ['update-ref', `${base}/manifest`, forged]);
  git(remote, ['update-ref', RECOVERY_REF, forged]);
}

describe.skipIf(!READY)('selection verifies every object, ref, hash and schema, and refuses whatever it cannot', () => {
  async function checkpointed(): Promise<{ f: CpFixture; checkpointId: string }> {
    const f = await cpFixture();
    await create(f, f.a, 'Checkpointed plan');
    await catchUp(f, f.a);
    const checkpointId = f.service.checkpointer.status(f.a.graphId).lastRecoverable!.checkpointId;
    await stop(f.service);
    return { f, checkpointId };
  }

  it('missing refs, export hashes, incompatible schemas, foreign services and uncommitted checkpoints refuse, touching nothing outside the workspace', async () => {
    const { f, checkpointId } = await checkpointed();
    const { a } = f;
    const reasons: Record<string, unknown> = {};
    const target = makeRoots();
    const attempt = async (name: string, sources: RecoverySource[], extra: { expectServiceId?: string } = {}) => {
      const ws = workspace();
      const r = await refusal(selectCheckpoint(transportOf(f), { workspace: ws, sources, ...extra }));
      reasons[name] = r.reason;
      // The workspace keeps what was fetched; no selection is written and the target is untouched.
      expect(existsSync(join(ws, 'selection.json'))).toBe(false);
      expect(readdirSync(target.home)).toEqual([]);
      return r;
    };
    // A foreign service, and a checkpoint that is not on the recovery branch.
    expect(await attempt('foreign-service', [sourceOf(a)], { expectServiceId: 'svc-00000000000000000000000000000000' })).toMatchObject({ reason: 'service-mismatch' });
    expect(await attempt('not-on-branch', [sourceOf(a, '01K00000000000000000000000')])).toMatchObject({ reason: 'no-checkpoint' });
    // A non-empty workspace is never adopted.
    const used = workspace();
    writeFileSync(join(used, 'left-over'), 'x');
    expect(await refusal(selectCheckpoint(transportOf(f), { workspace: used, sources: [sourceOf(a)] }))).toMatchObject({ reason: 'not-empty' });

    // Tampering, one property at a time, each restored before the next.
    const snapshot = git(a.recoveryRemote, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const reset = () => {
      for (const line of snapshot.split('\n').filter(Boolean)) {
        const [ref, oid] = line.split(' ');
        git(a.recoveryRemote, ['update-ref', ref!, oid!]);
      }
    };
    forge(a.recoveryRemote, checkpointId, a.graphId, { manifest: (m) => ((m.export as Record<string, unknown>).sha256 = '0'.repeat(64)) });
    expect(await attempt('export-sha256', [sourceOf(a)])).toMatchObject({ reason: 'export-hash' });
    reset();
    forge(a.recoveryRemote, checkpointId, a.graphId, { manifest: (m) => ((m.export as Record<string, unknown>).bytes = 1) });
    expect(await attempt('export-bytes', [sourceOf(a)])).toMatchObject({ reason: 'export-hash' });
    reset();
    forge(a.recoveryRemote, checkpointId, a.graphId, { export: (d) => (d.schema = 2) });
    expect(await attempt('export-schema', [sourceOf(a)])).toMatchObject({ reason: 'incompatible-schema' });
    reset();
    forge(a.recoveryRemote, checkpointId, a.graphId, { export: (d) => (d.service as { migrations: string[] }).migrations.push('0099-from-a-newer-build') });
    expect(await attempt('newer-ledger', [sourceOf(a)])).toMatchObject({ reason: 'incompatible-schema' });
    reset();
    forge(a.recoveryRemote, checkpointId, a.graphId, { export: (d) => ((d.credentials as Array<Record<string, unknown>>)[0]!.secretHash = 'f'.repeat(64)) });
    expect(await attempt('export-secret', [sourceOf(a)])).toMatchObject({ reason: 'export-secret' });
    reset();
    forge(a.recoveryRemote, checkpointId, a.graphId, { export: (d) => (d.surprise = true) });
    expect(await attempt('unknown-export-field', [sourceOf(a)])).toMatchObject({ reason: 'unknown-field' });
    reset();
    forge(a.recoveryRemote, checkpointId, a.graphId, { export: (d) => ((d.graph as Record<string, unknown>).surprise = true) });
    expect(await attempt('unknown-graph-field', [sourceOf(a)])).toMatchObject({ reason: 'unknown-field' });
    reset();
    forge(a.recoveryRemote, checkpointId, a.graphId, { manifest: (m) => ((m.graph as Record<string, unknown>).format = 3) });
    expect(await attempt('format', [sourceOf(a)])).toMatchObject({ reason: expect.stringMatching(/^(incompatible-format|identity-mismatch)$/) });
    reset();
    git(a.recoveryRemote, ['update-ref', '-d', `refs/ork-recovery/checkpoints/${checkpointId}/${a.graphId}/export`]);
    expect(await attempt('missing-export-ref', [sourceOf(a)])).toMatchObject({ reason: 'missing-ref' });
    reset();
    git(a.recoveryRemote, ['update-ref', '-d', `refs/ork-recovery/checkpoints/${checkpointId}/${a.graphId}/graph`]);
    expect(await attempt('missing-graph-ref', [sourceOf(a)])).toMatchObject({ reason: 'missing-ref' });
    reset();
    // A recovery branch with no checkpoint at all.
    git(a.recoveryRemote, ['update-ref', '-d', RECOVERY_REF]);
    expect(await attempt('no-branch', [sourceOf(a)])).toMatchObject({ reason: 'no-checkpoint' });
    reset();
    // Untouched, it selects.
    const ws = workspace();
    expect((await selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(a)] })).graphs[0]!.checkpointId).toBe(checkpointId);
    evidence('selection-refusals', { reasons });
  }, 300_000);

  it('a graph that no longer matches its selection at staging stays inactive with every file kept; activation refuses an incomplete stage', async () => {
    const { f, checkpointId } = await checkpointed();
    const { a, b } = f;
    // b has no checkpoint yet in this fixture: check a and b both, after catching b up.
    const service = await startCheckpointing(f);
    await create({ service, writer: f.writer }, b, 'b plan');
    await catchUp({ service, roots: f.roots }, b);
    await stop(service);
    const ws = workspace();
    await selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(a), sourceOf(b)] });
    // Between selection and staging, a's immutable graph ref is moved on the remote (corruption, tampering).
    const ref = `refs/ork-recovery/checkpoints/${checkpointId}/${a.graphId}/graph`;
    const parentOf = git(a.recoveryRemote, ['rev-parse', `${ref}~1`]);
    git(a.recoveryRemote, ['update-ref', ref, parentOf]);
    const roots = makeRoots();
    const staged = await stageRestore(transportOf(f), { ...roots, workspace: ws });
    expect(staged.complete).toBe(false);
    expect(staged.graphs.find((g) => g.graphId === a.graphId)).toMatchObject({ outcome: 'failed', reason: 'ref-mismatch' });
    expect(staged.graphs.find((g) => g.graphId === b.graphId)).toMatchObject({ outcome: 'staged' });
    // Every file kept for inspection; the failed graph is not enrolled and never served.
    expect(existsSync(join(roots.home, 'graphs', a.graphId, 'repo'))).toBe(true);
    expect(peek(roots, (db) => db.query('select lifecycle, lifecycle_reason as reason from graph_registration where graph_id = ?').get(a.graphId))).toMatchObject({
      lifecycle: 'needs-recovery',
      reason: expect.stringMatching(/^restore-failed: .*: ref-mismatch$/),
    });
    const fence = fenceService(f.roots, { mode: 'catastrophic', reason: 'fixture' });
    expect(await refusal(activateRestore(RUNTIME, { ...roots, former: { fence }, acceptLoss: true }))).toMatchObject({ reason: 'not-staged' });
    // Staging never adopts a home it already wrote: the same roots refuse a second attempt.
    expect(await refusal(stageRestore(transportOf(f), { ...roots, workspace: ws }))).toMatchObject({ reason: 'not-empty' });
  }, 300_000);
});

// ── crashes inside the procedure ───────────────────────────────────────

describe.skipIf(!READY)('a crash inside staging or activation never leaves a half-made authority', () => {
  async function prepared(): Promise<{ f: CpFixture; ws: string; fence: ReturnType<typeof fenceService> }> {
    const f = await cpFixture();
    await create(f, f.a, 'Crash-tested restore');
    await create(f, f.b, 'Second graph');
    await catchUp(f, f.a, f.b);
    await stop(f.service);
    const fence = fenceService(f.roots, { mode: 'planned', reason: 'crash matrix (fixture)' });
    const ws = workspace();
    await selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(f.a), sourceOf(f.b)] });
    return { f, ws, fence };
  }

  it('killed while enrolling the first graph: the partial home is inactive and never adopted; a fresh stage succeeds', async () => {
    const { f, ws, fence } = await prepared();
    const partial = makeRoots();
    const crashed = crashChild({ step: 'stage', ...partial, workspace: ws, remoteRoot: f.remoteRoot, point: 'stage-enroll-before-commit' });
    expect(crashed.signal).toBe('SIGKILL');
    expect(crashed.stdout).toContain('KILL stage-enroll-before-commit');
    await drained(partial);
    // The partial home: its metadata waits on an unconfirmed witness — maintenance, nothing admitted, nothing served.
    const started = await start(partial, f.gh);
    expect(started.service).toBeNull();
    expect(started.diagnosis.state).toBe('maintenance');
    expect(await refusal(activateRestore(RUNTIME, { ...partial, former: { fence } }))).toMatchObject({ reason: 'not-admitted' });
    expect(await refusal(stageRestore(transportOf(f), { ...partial, workspace: ws }))).toMatchObject({ reason: 'not-empty' });
    // Kept for inspection; the procedure runs again into fresh roots.
    expect(existsSync(join(partial.home, 'service.db'))).toBe(true);
    const roots = makeRoots();
    expect(await stageRestore(transportOf(f), { ...roots, workspace: ws })).toMatchObject({ complete: true });
    expect(await activateRestore(RUNTIME, { ...roots, former: { fence } })).toMatchObject({ mode: 'planned' });
  }, 300_000);

  for (const point of ['activate-before-witness', 'activate-before-commit'] as RestoreKillPoint[]) {
    it(`killed at ${point}: no graph is active; the restore activates afterwards with fresh generations`, async () => {
      const { f, ws, fence } = await prepared();
      const roots = makeRoots();
      await stageRestore(transportOf(f), { ...roots, workspace: ws });
      const generations = () => [f.a, f.b].map((g) => generationOf(roots, g.graphId));
      const stagedGenerations = generations();
      const crashed = crashChild({ step: 'activate', ...roots, remoteRoot: f.remoteRoot, former: { fence }, point });
      expect(crashed.signal).toBe('SIGKILL');
      await drained(roots);
      // Nothing activated: every registration still staged, every generation the staged one.
      expect(peek(roots, (db) => (db.query("select count(*) as n from graph_registration where lifecycle = 'active'").get() as { n: number }).n)).toBe(0);
      expect(generations()).toEqual(stagedGenerations);
      let report = inspectManagedState(roots);
      if (point === 'activate-before-commit') {
        // The witness leads by the one unacknowledged activation: maintenance until it is re-enrolled to the vouched state.
        expect(report.classification).toBe('witness-leads');
        expect((await start(roots, f.gh)).service).toBeNull();
        report = reenrollValidated(roots, report.database!);
      }
      expect(report.classification).toBe('consistent');
      const activated = await activateRestore(RUNTIME, { ...roots, former: { fence } });
      expect(activated.graphs.map((g) => g.generation)).not.toEqual(stagedGenerations);
      for (const g of activated.graphs) expect(g.generation).not.toBe(g.obsoleteGeneration);
      const restored = await startCheckpointing({ ...f, roots });
      expect(restored.directory.list().every((g) => g.availability === 'available' || g.reason === 'suspended')).toBe(true);
      await stop(restored);
    }, 300_000);
  }
});

describe.skipIf(!READY)('graphs restored from checkpoints taken at different times form one coherent service', () => {
  it('keys rotated, revoked and issued between the checkpoints merge newest-wins with revocation monotonic; true contradictions still refuse', async () => {
    const f = await cpFixture();
    const { a, b } = f;
    await create(f, a, 'a plan');
    await create(f, b, 'b plan');
    await catchUp(f, a, b);
    const older = f.service.checkpointer.status(a.graphId).lastRecoverable!;
    // a's recovery target becomes unreachable: it keeps its older checkpoint while b's continue (§11).
    renameSync(a.recoveryRemote, `${a.recoveryRemote}.away`);
    const writerBefore = f.service.keys.list().find((k) => k.name === 'writer')!;
    const readerBefore = f.service.keys.list().find((k) => k.name === 'reader')!;
    const rotated = (await admin(f.roots, 'keys.rotate', { key: 'writer' })) as IssuedKey & { revoked: { credentialId: string } };
    await admin(f.roots, 'keys.revoke', { key: 'reader' });
    const later = await newKey(f.roots, 'issued-later', 'read');
    f.clock.advance(60_000);
    await catchUp(f, b);
    expect(sequences(f, b).covered).toBe(sequences(f, b).needed);
    expect(f.service.checkpointer.status(a.graphId).lastRecoverable!.checkpointId).toBe(older.checkpointId);
    renameSync(`${a.recoveryRemote}.away`, a.recoveryRemote);
    await stop(f.service);
    const fence = fenceService(f.roots, { mode: 'catastrophic', reason: 'staggered checkpoints (fixture)' });

    const ws = workspace();
    const selection = await selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(a), sourceOf(b)] });
    const at = (g: GraphUnderTest) => selection.graphs.find((x) => x.graphId === g.graphId)!;
    expect(at(a).checkpointId).toBe(older.checkpointId);
    expect(at(a).checkpointCreatedAt < at(b).checkpointCreatedAt).toBe(true);
    const roots = makeRoots();
    const staged = await stageRestore(transportOf(f), { ...roots, workspace: ws });
    expect(staged.complete).toBe(true);
    const creds = peek(roots, (db) => db.query('select credential_id, revoked_at, revoked_reason, secret_hash, replaces from credential order by credential_id').all() as Array<Record<string, string | null>>);
    const by = (id: string) => creds.find((c) => c.credential_id === id)!;
    // The newest view of each credential, revocation never undone, every one hashless.
    expect(by(writerBefore.credentialId)).toMatchObject({ revoked_reason: expect.stringMatching(/rotat/) });
    expect(by(rotated.credentialId)).toMatchObject({ replaces: writerBefore.credentialId, revoked_reason: 'restore' });
    expect(by(readerBefore.credentialId)).toMatchObject({ revoked_reason: 'revoked' });
    expect(by(later.credentialId)).toMatchObject({ revoked_reason: 'restore' });
    expect(creds.every((c) => c.secret_hash === null && c.revoked_at !== null)).toBe(true);
    // Audit from both exports, each row once at its original position.
    const positions = peek(roots, (db) => (db.query('select position from audit_event order by position').all() as Array<{ position: number }>).map((r) => r.position));
    expect(new Set(positions).size).toBe(positions.length);
    expect(peek(roots, (db) => (db.query("select count(*) as n from audit_event where action = 'key.rotate'").get() as { n: number }).n)).toBe(1);
    const activated = await activateRestore(RUNTIME, { ...roots, former: { fence }, acceptLoss: true });
    expect(activated.loss.find((l) => l.graphId === a.graphId)).toMatchObject({ acceptedAfterCheckpoint: 'lost' });
    expect(activated.loss.find((l) => l.graphId === b.graphId)).toMatchObject({ acceptedAfterCheckpoint: 'none' });

    // A true contradiction — something that cannot change — still refuses, whatever the order.
    const { exports } = readSelection(ws);
    const clone = (): Map<string, Record<string, unknown>> => new Map([...exports].map(([k, v]) => [k, JSON.parse(JSON.stringify(v)) as Record<string, unknown>]));
    const audit = clone();
    const shared = (audit.get(a.graphId)!.audit as Array<Record<string, unknown>>).find((r) => r.graphId === null)!;
    shared.action = 'tampered';
    expect(() => restoredRows(selection, audit, 'R')).toThrow(expect.objectContaining({ reason: 'export-conflict' }));
    const tier = clone();
    (tier.get(b.graphId)!.credentials as Array<Record<string, unknown>>).find((c) => c.credentialId === writerBefore.credentialId)!.tier = 'read';
    expect(() => restoredRows(selection, tier, 'R')).toThrow(expect.objectContaining({ reason: 'export-conflict' }));
    const born = clone();
    (born.get(b.graphId)!.principals as Array<Record<string, unknown>>)[0]!.createdAt = '2000-01-01T00:00:00.000Z';
    expect(() => restoredRows(selection, born, 'R')).toThrow(expect.objectContaining({ reason: 'export-conflict' }));
  }, 300_000);
});

// ── the built CLI across a restore ───────────────────────────────────

const OPENSSL = spawnSync('openssl', ['version']).status === 0;
const ORK = join(__dirname, '../../cli/dist/main.js');

describe.skipIf(!READY || !OPENSSL)('the built CLI never turns a lost operation into a rejection', () => {
  it('op status and op retry of a write lost after the checkpoint stay unknown; nothing is written or reserved', async () => {
    const f = await cpFixture();
    const { a } = f;
    const serviceId = serviceIdOf(f.roots);
    let current: ApiService = f.service;
    // A TLS front for whichever service is current, trusted the ordinary way; it can lose the next write's reply.
    const dir = join(box, `cli-${(n += 1)}`);
    mkdirSync(join(dir, 'bin'), { recursive: true, mode: 0o700 });
    const cert = join(dir, 'cert.pem');
    spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1']);
    const front = { loseNextWrite: false };
    const proxy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') },
      async fetch(req) {
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.delete('host');
        const answer = await fetch(`${current.http.url}${url.pathname}${url.search}`, { method: req.method, headers, body: req.method === 'POST' ? await req.text() : undefined });
        if (req.method === 'POST' && url.pathname.endsWith('/operations/setBody') && front.loseNextWrite) {
          front.loseNextWrite = false;
          await answer.text();
          return new Response('<html>502 bad gateway</html>', { status: 502 });
        }
        return answer;
      },
    });
    try {
      const keyFile = join(dir, 'key');
      writeFileSync(keyFile, f.writer.token, { mode: 0o600 });
      writeFileSync(join(dir, 'bin', 'secret-tool'), `#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "lookup service ork account restore-cli" ] && cat '${keyFile}' && exit 0\nexit 1\n`, { mode: 0o755 });
      const home = join(dir, 'home');
      mkdirSync(home, { mode: 0o700 });
      mkdirSync(join(dir, 'nowhere'));
      // Asynchronous: the TLS front runs in this process, so a blocking spawn would starve it.
      const ork = (...args: string[]): Promise<{ code: number; json: Record<string, any> }> =>
        new Promise((done) => {
          execFile(
            process.execPath,
            [ORK, ...args, '--json'],
            {
              cwd: join(dir, 'nowhere'),
              timeout: 60_000,
              env: { ...process.env, ORK_HOME: home, ORK_SOCKET: join(dir, 'no-daemon.sock'), ORK_REPO: '', PATH: `${join(dir, 'bin')}:${process.env.PATH}`, NODE_EXTRA_CA_CERTS: cert },
            },
            (err, stdout, stderr) => {
              let json: Record<string, any>;
              try {
                json = JSON.parse(stdout) as Record<string, any>;
              } catch {
                json = { raw: stdout, stderr };
              }
              done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, json });
            },
          );
        });
      expect((await ork('remote', 'profile', 'add', 'htpc', '--origin', `https://localhost:${proxy.port}`, '--service-id', serviceId, '--credential', 'restore-cli')).code).toBe(0);
      const g = ['--graph', `htpc:${a.graphId}`];
      const nodeId = ((await create(f, a, 'CLI target')).result as { nodeId: string }).nodeId;
      await catchUp(f, a);
      // After the checkpoint: the CLI's write commits on the former service, and its reply is lost.
      const read = await ork(...g, 'body', nodeId);
      expect(read.code, JSON.stringify(read.json)).toBe(0);
      front.loseNextWrite = true;
      const lost = await ork(...g, 'body', nodeId, '--text', 'accepted after the checkpoint', '--expect-body-version', read.json.bodyVersion);
      expect(lost.code).toBe(3);
      const id = lost.json.error.operationId as string;
      expect(peek(f.roots, (db) => (db.query('select phase from operation_journal where operation_id = ?').get(id) as { phase: string }).phase)).toBe('committed');
      await stop(f.service);

      const ws = workspace();
      await selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(a)] });
      const roots = makeRoots();
      await stageRestore(transportOf(f), { ...roots, workspace: ws });
      await activateRestore(RUNTIME, { ...roots, former: { lost: { reason: 'CLI fixture' } }, acceptLoss: true });
      current = await startCheckpointing({ ...f, roots });
      writeFileSync(keyFile, (await newKey(roots, 'cli-after-restore')).token); // rebind the credential reference
      const repo = join(roots.home, 'graphs', a.graphId, 'repo');
      const count = commits(repo);

      const status = await ork('remote', 'op', 'status', id);
      expect(status.code).toBe(3);
      expect(status.json).toMatchObject({ operationId: id, receipt: null, outcome: 'unknown', restored: { mode: 'catastrophic', acceptedAfterCheckpoint: 'unknown' } });
      const retried = await ork('remote', 'op', 'retry', id);
      expect(retried.code).toBe(3);
      expect(retried.json.error).toMatchObject({ code: 'ORK_STALE_GENERATION', outcome: 'unknown' });
      // Still unknown after the retry: on the device, on the service, and nothing written or reserved.
      const after = await ork('remote', 'op', 'status', id);
      expect(after.code).toBe(3);
      expect(after.json).toMatchObject({ outcome: 'unknown', receipt: null });
      expect(peek(roots, (db) => db.query('select phase from operation_journal where operation_id = ?').get(id))).toBeNull();
      expect(commits(repo)).toBe(count);
      // A second retry is still possible and still harmless: the record kept its request.
      expect((await ork('remote', 'op', 'retry', id)).code).toBe(3);
      expect(commits(repo)).toBe(count);
      await stop(current);
    } finally {
      proxy.stop(true);
    }
  }, 300_000);
});

// ── the administrator's commands, as their own process ────────────────

const ORK_API = join(__dirname, '../dist/main.js');

function orkApi(...args: string[]): { code: number; json: Record<string, unknown> } {
  const result = spawnSync(process.execPath, [ORK_API, ...args, '--json'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: box }, timeout: 120_000 });
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    json = { raw: result.stdout, stderr: result.stderr };
  }
  return { code: result.status ?? 1, json };
}

describe.skipIf(!READY)('ork-api maintenance fence and restore', () => {
  it('fence refuses a planned recovery that would lose history; activate needs the fence and the accepted loss; records are owner-only', async () => {
    const f = await cpFixture();
    await create(f, f.a, 'Checkpointed');
    await catchUp(f, f.a, f.b);
    await create(f, f.a, 'Accepted later');
    await stop(f.service);
    const formerRoots = ['--home', f.roots.home, '--host-state', f.roots.hostState];

    const planned = orkApi('maintenance', 'fence', ...formerRoots, '--mode', 'planned', '--reason', 'cli fixture');
    expect(planned).toMatchObject({ code: 1, json: { error: { code: 'ORK_RECOVERY_REQUIRED' } } });
    const fenceFile = join(box, `fence-${(n += 1)}.json`);
    const fenced = orkApi('maintenance', 'fence', ...formerRoots, '--mode', 'catastrophic', '--reason', 'cli fixture', '--out', fenceFile);
    expect(fenced).toMatchObject({ code: 0, json: { mode: 'catastrophic', alreadyFenced: false } });
    expect(statSync(fenceFile).mode & 0o777).toBe(0o600);
    expect(orkApi('maintenance', 'inspect', ...formerRoots)).toMatchObject({ code: 0, json: { fence: { mode: 'catastrophic' } } });
    expect(orkApi('maintenance', 'migrate', ...formerRoots, '--expect-incarnation', 'x', '--expect-sequence', '1', '--expect-digest', 'x')).toMatchObject({ code: 1, json: { error: { code: 'ORK_SERVICE_FENCED' } } });

    const ws = workspace();
    await selectCheckpoint(transportOf(f), { workspace: ws, sources: [sourceOf(f.a), sourceOf(f.b)] });
    const roots = makeRoots();
    await stageRestore(transportOf(f), { ...roots, workspace: ws });
    const config = join(box, `config-${(n += 1)}.json`);
    writeFileSync(
      config,
      JSON.stringify({ version: 1, home: roots.home, hostState: roots.hostState, git: GIT, identity: IDENTITY, http: { hostname: '127.0.0.1', port: 0 }, health: { hostname: '127.0.0.1', port: 0 } }),
      { mode: 0o600 },
    );
    // Retrieval is GitHub's, through the configured App and publication host: this configuration names neither.
    expect(orkApi('maintenance', 'restore', 'select', '--config', config, '--workspace', workspace(), '--source', `1002:7001:${RECOVERY_REF}`)).toMatchObject({
      code: 1,
      json: { error: { code: 'ORK_CONFIG' } },
    });
    expect(orkApi('maintenance', 'restore', 'activate', '--config', config)).toMatchObject({ code: 1, json: { error: { code: 'ORK_VALIDATION' } } });
    expect(orkApi('maintenance', 'restore', 'activate', '--config', config, '--fence', fenceFile)).toMatchObject({ code: 1, json: { error: { code: 'ORK_RESTORE_REFUSED' } } });
    const reportFile = join(box, `activation-${(n += 1)}.json`);
    const activated = orkApi('maintenance', 'restore', 'activate', '--config', config, '--fence', fenceFile, '--accept-loss', '--report', reportFile);
    expect(activated).toMatchObject({ code: 0, json: { mode: 'catastrophic', credentials: { usable: 0 } } });
    expect((activated.json.loss as Array<{ graphId: string; acceptedAfterCheckpoint: string }>).find((l) => l.graphId === f.a.graphId)).toMatchObject({ acceptedAfterCheckpoint: 'lost' });
    expect(statSync(reportFile).mode & 0o777).toBe(0o600);
    // Activated once: a second activation finds nothing staged.
    expect(orkApi('maintenance', 'restore', 'activate', '--config', config, '--fence', fenceFile, '--accept-loss')).toMatchObject({ code: 1, json: { error: { code: 'ORK_RESTORE_REFUSED' } } });
  }, 300_000);
});

describe('restore metadata is decided from the verified exports alone', () => {
  it('this build knows its own export schema and migration ledger', () => {
    expect(SERVICE_MIGRATIONS.map((m) => m.name).at(-1)).toBe('0008-abandoned-import-release');
  });
});
