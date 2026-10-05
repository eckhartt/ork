import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHECKPOINT_COALESCE_MS, RECOVERY_NOT_PRIVATE, type CheckpointStep, type RecoveryStatus } from '../src/index.js';
import {
  RECOVERY_REF,
  acceptedOf,
  bare,
  catchUp,
  cpFixture,
  cpRef,
  create,
  exportOf,
  localExport,
  manifestOf,
  parts,
  pass,
  principal,
  remoteRef,
  remoteRefs,
  sequences,
  startCheckpointing,
  sync,
  type CpFixture,
} from './checkpointFixture.js';
import { git } from './publicationFixture.js';
import type { CheckpointChildConfig, CheckpointKillPoint } from './checkpointChild.js';
import { ADMIN, GIT, HOST, IDENTITY, READY, admin, locksReleased, peek, stop } from './recoveryFixture.js';

/**
 * Automatic private recovery checkpoints (ticket `01M44WRQ7V`,
 * specification `01M44SZ5ZZ` §11, §6, §9): durable recovery-needed and
 * covered sequences, a short write-lane barrier around one consistent
 * capture, thirty-second coalescing on a manual clock, uploads to disposable
 * local bare recovery repositories verified before the final manifest and
 * the covered-sequence transaction, restart resumption of the pinned
 * in-flight checkpoint, selected-graph isolation and failure injection at
 * every upload and completion boundary.
 */

const status = (f: CpFixture, graphId: string): RecoveryStatus => f.service.checkpointer.status(graphId);

/** Run passes until `g` is covered; returns its last recoverable checkpoint. */
async function covered(f: CpFixture, g: CpFixture['a']) {
  await catchUp(f, g);
  const s = status(f, g.graphId);
  expect(s, JSON.stringify(s)).toMatchObject({ state: 'covered', upToDate: true });
  return s.lastRecoverable!;
}

describe.skipIf(!READY)('recovery obligations are durable and include every non-secret change, never worker bookkeeping', () => {
  it('graph commits, no-op and rejected receipts, sync, suspension and credential audit each advance the needed sequence', async () => {
    const f = await cpFixture();
    const { a, b } = f;
    // Registration, activation and the two keys (service-wide audit) are already obligations of both graphs.
    expect(sequences(f, a).needed).toBeGreaterThan(0);
    expect(sequences(f, b).needed).toBeGreaterThan(0);
    expect(sequences(f, a).covered).toBe(0);

    let n = sequences(f, a).needed;
    const created = await create(f, a);
    expect(sequences(f, a).needed).toBe((n += 1));
    const nodeId = (created.result as { nodeId: string }).nodeId;
    const bodyVersion = (created.result as { bodyVersion: string }).bodyVersion;

    // A committed no-op (the same body again): its receipt is an obligation; no graph commit.
    const head = acceptedOf(f, a);
    await f.service.graphs.invoke(principal(f), a.graphId, 'setBody', {
      expectGeneration: a.generation,
      operationId: randomUUID(),
      nodeId,
      body: 'first draft',
      expectBodyVersion: bodyVersion,
    });
    expect(acceptedOf(f, a)).toBe(head);
    expect(sequences(f, a).needed).toBe((n += 1));

    // A rejected receipt (stale body version) is an obligation too: its deduplication outcome belongs in the export.
    await expect(
      f.service.graphs.invoke(principal(f), a.graphId, 'setBody', {
        expectGeneration: a.generation,
        operationId: randomUUID(),
        nodeId,
        body: 'other',
        expectBodyVersion: `body-v1:${'0'.repeat(64)}`,
      }),
    ).rejects.toMatchObject({ code: 'ORK_BODY_CONFLICT' });
    expect(sequences(f, a).needed).toBe((n += 1));

    // A claim — any finalized operation, by the shared finalization, not by name.
    await f.service.graphs.invoke(principal(f), a.graphId, 'claim', { expectGeneration: a.generation, operationId: randomUUID(), nodeId, owner: 'builder' });
    expect(sequences(f, a).needed).toBe((n += 1));

    await sync(f, a);
    expect(sequences(f, a).needed).toBe((n += 1));

    await f.service.registry.suspend(a.graphId, 'fixture-suspension', { administrator: ADMIN });
    expect(sequences(f, a).needed).toBe((n += 1));

    // A service-wide non-secret change (a key's audit outcome) advances every registered graph.
    const before = sequences(f, b).needed;
    await admin(f.roots, 'keys.issue', { name: 'third', tier: 'read' });
    expect(sequences(f, a).needed).toBe((n += 1));
    expect(sequences(f, b).needed).toBe(before + 1);
    await stop(f.service);
  });

  it('a completed checkpoint covers exactly what it captured and never schedules another', async () => {
    const f = await cpFixture();
    await create(f, f.a);
    const last = await covered(f, f.a);
    const after = sequences(f, f.a);
    expect(after.covered).toBe(after.needed);
    expect(last.sequence).toBe(after.needed);
    const count = parts(f).length;
    // Hours of wakes, scans and passes later: no bookkeeping change advanced anything.
    f.clock.advance(3_600_000);
    await pass(f);
    await pass(f);
    expect(sequences(f, f.a)).toEqual(after);
    expect(parts(f).length).toBe(count);
    await stop(f.service);
  });
});

describe.skipIf(!READY)('one pass: barrier, capture, verified upload, final manifest, covered sequence', () => {
  it('publishes pinned refs and the export, verifies them, and only then the manifest and the covered sequence', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a, 'checkpointed plan');
    const revision = acceptedOf(f, a);
    const needed = sequences(f, a).needed;
    const seen: Partial<Record<CheckpointStep, Record<string, string>>> = {};
    let coveredAtComplete: number | null = null;
    f.hooks.before = (step, graphId) => {
      if (graphId !== a.graphId) return;
      seen[step] = remoteRefs(a.recoveryRemote);
      if (step === 'complete') coveredAtComplete = sequences(f, a).covered;
    };
    const report = await pass(f);
    const cp = report.captured!;
    expect(report.completed).toContain(a.graphId);
    // Before the artifacts upload nothing is there; after it, the immutable graph and export refs but no manifest or branch.
    expect(seen.artifacts).toEqual({});
    expect(Object.keys(seen.manifest!).sort()).toEqual([cpRef(cp, a, 'export'), cpRef(cp, a, 'graph')].sort());
    expect(seen.manifest![cpRef(cp, a, 'graph')]).toBe(revision);
    // The manifest and branch exist before completion, but the covered sequence moves only in the completion transaction.
    expect(seen.complete![RECOVERY_REF]).toBeDefined();
    expect(coveredAtComplete).toBe(0);
    expect(sequences(f, a)).toEqual({ needed, covered: needed });

    // The final manifest names every ref, object and hash; the export it names is the one captured.
    const manifestCommit = remoteRef(a.recoveryRemote, RECOVERY_REF)!;
    expect(remoteRef(a.recoveryRemote, cpRef(cp, a, 'manifest'))).toBe(manifestCommit);
    const manifest = manifestOf(a.recoveryRemote, manifestCommit);
    const exportCommit = remoteRef(a.recoveryRemote, cpRef(cp, a, 'export'))!;
    expect(manifest).toMatchObject({
      kind: 'ork-recovery-manifest',
      checkpointId: cp,
      graphId: a.graphId,
      capturedSequence: needed,
      graph: { ref: cpRef(cp, a, 'graph'), revision, format: 4 },
      export: { ref: cpRef(cp, a, 'export'), commit: exportCommit, path: 'export.json' },
      recoveryRef: RECOVERY_REF,
      previousManifest: null,
    });
    const exported = git(a.recoveryRemote, 'show', `${exportCommit}:export.json`);
    expect(exported).toBe(localExport(f, a, cp).trimEnd());
    const sha = (manifest.export as { sha256: string }).sha256;
    expect(Bun.CryptoHasher.hash('sha256', `${exported}\n`, 'hex')).toBe(sha);
    // The recovery repository holds the graph's complete history, exactly the server's.
    expect(git(a.recoveryRemote, 'rev-list', cpRef(cp, a, 'graph'))).toBe(git(a.repo, 'rev-list', revision));
    // Locally pinned under the checkpoint, never moved.
    expect(git(a.repo, 'rev-parse', `refs/ork-recovery/checkpoints/${cp}/graph`)).toBe(revision);
    expect(status(f, a.graphId).lastRecoverable).toMatchObject({ checkpointId: cp, revision, sequence: needed, manifestCommit });
    await stop(f.service);
  });

  it('the barrier drains and holds writes: an edit queued during capture lands after it and stays pending for the next pass', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a);
    const before = acceptedOf(f, a);
    let queued: Promise<unknown> | null = null;
    let landedInBarrier = false;
    f.hooks.inBarrier = async (graphIds) => {
      if (!graphIds.includes(a.graphId) || queued !== null) return;
      queued = create(f, a, 'written during the barrier').then(() => {
        landedInBarrier = barrierOpen;
      });
      // Give the write every chance to run: it must wait for the lane.
      await new Promise((r) => setTimeout(r, 200));
    };
    let barrierOpen = true;
    f.hooks.afterCapture = () => {
      barrierOpen = false;
    };
    const report = await pass(f);
    await queued;
    expect(landedInBarrier).toBe(false);
    const part = parts(f, a).find((p) => p.checkpointId === report.captured)!;
    expect(part.revision).toBe(before);
    expect(acceptedOf(f, a)).not.toBe(before);
    // Covered only through the captured sequence; the later edit is pending.
    expect(sequences(f, a).covered).toBe(part.sequence);
    expect(sequences(f, a).needed).toBeGreaterThan(part.sequence);
    expect(status(f, a.graphId).state).toBe('pending');
    await covered(f, a);
    await stop(f.service);
  });

  it('coalesces commits for thirty seconds, while sync catches up at once', async () => {
    const f = await cpFixture();
    const { a } = f;
    await covered(f, a);
    await covered(f, f.b);
    const count = parts(f).length;
    await create(f, a);
    f.clock.advance(10_000);
    await create(f, a);
    f.clock.advance(CHECKPOINT_COALESCE_MS - 10_000 - 1);
    await f.service.checkpointer.settled();
    expect(parts(f).length).toBe(count);
    f.clock.advance(1);
    await f.service.checkpointer.settled();
    expect(parts(f).length).toBe(count + 1);
    expect(status(f, a.graphId).state).toBe('covered');

    // sync: at once, and its answer keeps accepted, published and recoverable apart.
    await create(f, a);
    const answer = await sync(f, a);
    const result = answer.result as { acceptedRevision: string; publication: { publishedRevision: string | null }; recovery: RecoveryStatus };
    expect(result.acceptedRevision).toBe(acceptedOf(f, a));
    expect(result.recovery.upToDate).toBe(false);
    expect(result.recovery.lastRecoverable!.revision).not.toBe(result.acceptedRevision);
    expect(result.publication.publishedRevision).not.toBe(result.acceptedRevision);
    await f.service.checkpointer.settled();
    expect(status(f, a.graphId)).toMatchObject({ state: 'covered', lastRecoverable: { revision: acceptedOf(f, a) } });
    await stop(f.service);
  });
});

describe.skipIf(!READY)('the export: complete non-secret facts of the selected graph and nothing of any other', () => {
  it('carries identity, configuration, access, provenance, receipts, tombstones and audit; no hash, token, OAuth state or other graph', async () => {
    const f = await cpFixture();
    const { a, b } = f;
    const made = await create(f, a, 'exported plan');
    const opA = made.receipt!.operationId;
    const madeB = await create(f, b, 'unrelated plan in another repository');
    await f.service.registry.suspend(a.graphId, 'fixture-suspension', { administrator: ADMIN });
    const keyHashes = peek(f.roots, (db) => (db.query('select secret_hash as h from credential where secret_hash is not null').all() as Array<{ h: string }>).map((r) => r.h));
    expect(keyHashes.length).toBeGreaterThan(0);

    const last = await covered(f, a);
    const text = git(a.recoveryRemote, 'show', `${last.manifestCommit}:export.json`);
    const doc = JSON.parse(text) as Record<string, any>;
    expect(doc).toMatchObject({
      kind: 'ork-recovery-export',
      schema: 1,
      checkpointId: last.checkpointId,
      service: { serviceId: f.service.managed.serviceId },
      graph: {
        graphId: a.graphId,
        registration: {
          provider: 'github',
          repositoryId: '1001',
          displayOwner: 'acme',
          displayName: 'plans',
          installationId: '7001',
          lifecycle: 'active',
          importMode: 'new-graph',
          publication: { ref: 'refs/heads/ork-graph' },
          recovery: { repositoryId: '1002', ref: RECOVERY_REF },
        },
        // Suspension does not stop the administrator's export, and the export records it.
        access: { state: 'suspended', reason: 'fixture-suspension' },
        enrollment: { format: 4, acceptedHead: last.revision },
      },
    });
    expect(doc.service.migrations).toContain('0007-recovery-checkpoints');
    expect(doc.graph.registration.importId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    // The generation is provenance, never an active value.
    expect(doc.graph.enrollment.obsoleteGeneration).toBe(a.generation);
    expect(doc.graph.enrollment).not.toHaveProperty('generation');
    // Terminal receipts and tombstones of this graph only, with digests and no body.
    const ops = doc.graph.operations as Array<Record<string, unknown>>;
    expect(ops.find((o) => o.operationId === opA)).toMatchObject({ operation: 'create', state: 'committed', changed: true });
    expect(text).not.toContain(madeB.receipt!.operationId);
    expect(text).not.toContain('first draft');
    expect((doc.audit as Array<{ action: string; graphId: string | null }>).some((e) => e.action === 'key.issue')).toBe(true);
    expect((doc.audit as Array<{ graphId: string | null }>).every((e) => e.graphId === null || e.graphId === a.graphId)).toBe(true);
    // Nothing of the other repository: its graph, repository ID, names or recovery target.
    for (const unrelated of [b.graphId, '"1003"', '"1004"', 'other-recovery', 'acme/other', 'unrelated plan']) expect(text).not.toContain(unrelated);
    // No key hash, key secret, connector credential or OAuth/draft/presence state.
    for (const h of keyHashes) expect(text).not.toContain(h);
    expect(text).not.toContain(f.writer.token);
    expect(text).not.toContain(f.reader.token);
    expect(text).not.toContain(f.credentials.secret);
    expect(text).not.toMatch(/secret_?hash|oauth_|refresh_?token|access_?token|draft|presence|ticket/i);
    expect((doc.credentials as Array<Record<string, unknown>>).every((c) => !('secretHash' in c) && !('secret_hash' in c))).toBe(true);
    // b's own recovery repository never receives a's checkpoint, and vice versa.
    await covered(f, b);
    expect(Object.keys(remoteRefs(b.recoveryRemote)).some((r) => r.includes(a.graphId))).toBe(false);
    expect(Object.keys(remoteRefs(a.recoveryRemote)).some((r) => r.includes(b.graphId))).toBe(false);
    await stop(f.service);
  });
});

describe.skipIf(!READY)('partial uploads, blocked targets and restarts retain obligations and the previous checkpoint', () => {
  const STEPS: CheckpointStep[] = ['pin', 'artifacts', 'verify-artifacts', 'manifest', 'verify-manifest', 'complete'];

  for (const step of STEPS) {
    it(`a failure at ${step} keeps the previous checkpoint current and the part in flight; the retry completes the same ID`, async () => {
      const f = await cpFixture();
      const { a } = f;
      const first = await covered(f, a);
      await create(f, a);
      const head = acceptedOf(f, a);
      let fail = true;
      f.hooks.before = (s, graphId) => {
        if (s === step && graphId === a.graphId && fail) {
          fail = false;
          throw new Error(`injected at ${step}`);
        }
      };
      const report = await pass(f);
      expect(report.failed).toEqual([{ graphId: a.graphId, reason: step === 'complete' ? 'complete-failed' : 'internal-error' }]);
      const s = status(f, a.graphId);
      expect(s).toMatchObject({ state: 'retrying', upToDate: false, lastRecoverable: { checkpointId: first.checkpointId } });
      expect(s.inFlight).toMatchObject({ checkpointId: report.captured, revision: head });
      expect(sequences(f, a).covered).toBe(first.sequence);
      // Before the final manifest is pushed the recovery branch still names the previous one. After it (a failure verifying
      // it, or completing), the branch may name a manifest whose artifacts were verified — but the server claims nothing.
      const branch = remoteRef(a.recoveryRemote, RECOVERY_REF);
      if (STEPS.indexOf(step) <= STEPS.indexOf('manifest')) expect(branch).toBe(first.manifestCommit);
      else expect(branch === first.manifestCommit || git(a.recoveryRemote, 'rev-parse', `${branch}^`) === first.manifestCommit).toBe(true);
      // Later edits stay pending for the next pass; the retry resumes the pinned part, not newer content.
      await create(f, a);
      f.clock.advance(5_000);
      await f.service.checkpointer.settled();
      const retried = parts(f, a).find((p) => p.checkpointId === report.captured)!;
      expect(retried).toMatchObject({ phase: 'completed', revision: head, previousManifest: first.manifestCommit });
      expect(git(a.recoveryRemote, 'rev-parse', `${remoteRef(a.recoveryRemote, RECOVERY_REF)}^`)).toBe(first.manifestCommit);
      expect(sequences(f, a).covered).toBe(retried.sequence);
      expect(sequences(f, a).needed).toBeGreaterThan(retried.sequence);
      await covered(f, a);
      await stop(f.service);
    });
  }

  it('a failed completion transaction completes nothing; the next pass verifies again and completes', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a);
    let fail = true;
    f.hooks.completing = () => {
      if (fail) {
        fail = false;
        throw new Error('injected in the completion transaction');
      }
    };
    const report = await pass(f);
    expect(report.completed).toEqual([]);
    expect(status(f, a.graphId)).toMatchObject({ state: 'retrying', inFlight: { checkpointId: report.captured } });
    expect(sequences(f, a).covered).toBe(0);
    f.clock.advance(5_000);
    await f.service.checkpointer.settled();
    expect(status(f, a.graphId).lastRecoverable!.checkpointId).toBe(report.captured);
    await stop(f.service);
  });

  it('restart resumes the pinned in-flight checkpoint rather than capturing newer content under its ID', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a);
    const pinned = acceptedOf(f, a);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atManifest = new Promise<void>((r) => (reached = r));
    f.hooks.before = async (step, graphId) => {
      if (step === 'manifest' && graphId === a.graphId) {
        reached();
        await held;
      }
    };
    const running = f.service.checkpointer.runNow();
    await atManifest;
    const inFlight = status(f, a.graphId).inFlight!;
    expect(inFlight.revision).toBe(pinned);
    // Edits during the upload, then the service stops mid-pass.
    await create(f, a);
    await stop(f.service);
    release();
    await running;
    expect(peek(f.roots, (db) => db.query('select inflight_checkpoint_id as id from graph_checkpoint where graph_id = ?').get(a.graphId))).toEqual({
      id: inFlight.checkpointId,
    });
    expect(sequences(f, a).covered).toBe(0);

    f.hooks.before = undefined;
    const service = await startCheckpointing(f);
    const g = { ...f, service };
    await service.checkpointer.settled();
    const resumed = parts(g, a).find((p) => p.checkpointId === inFlight.checkpointId)!;
    expect(resumed).toMatchObject({ phase: 'completed', revision: pinned, sequence: inFlight.sequence });
    expect(remoteRef(a.recoveryRemote, cpRef(inFlight.checkpointId, a, 'graph'))).toBe(pinned);
    // The newer edit is a separate, later checkpoint.
    expect(sequences(g, a).covered).toBe(inFlight.sequence);
    await catchUp(g, a);
    const latest = service.checkpointer.status(a.graphId).lastRecoverable!;
    expect(latest.checkpointId).not.toBe(inFlight.checkpointId);
    expect(latest.revision).toBe(acceptedOf(g, a));
    await stop(service);
  });

  it('a metadata-only change (suspension) then restart: the startup scan checkpoints it with no wake', async () => {
    const f = await cpFixture();
    const { a } = f;
    await covered(f, a);
    await f.service.registry.suspend(a.graphId, 'fixture-suspension', { administrator: ADMIN });
    const pending = sequences(f, a);
    expect(pending.needed).toBeGreaterThan(pending.covered);
    // Stopped before any pass: no timer or wake survives.
    await stop(f.service);
    const service = await startCheckpointing(f);
    const g = { ...f, service };
    await service.checkpointer.settled();
    expect(sequences(g, a)).toEqual({ needed: pending.needed, covered: pending.needed });
    const last = service.checkpointer.status(a.graphId).lastRecoverable!;
    expect(exportOf(a.recoveryRemote, last.manifestCommit)).toMatchObject({ graph: { access: { state: 'suspended' } } });
    await stop(service);
  });

  it('a lost export file abandons that ID (it can never complete); the obligation stays and a new capture covers it', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a);
    let fail = true;
    f.hooks.before = (step) => {
      if (step === 'artifacts' && fail) {
        fail = false;
        throw new Error('injected');
      }
    };
    const first = await pass(f);
    const file = `${f.roots.home}/graphs/${a.graphId}/checkpoints/${first.captured}.export.json`;
    renameSync(file, `${file}.moved-by-test`);
    f.clock.advance(5_000);
    await f.service.checkpointer.settled();
    expect(parts(f, a).find((p) => p.checkpointId === first.captured)).toMatchObject({ phase: 'abandoned', reason: 'export-lost' });
    const last = await covered(f, a);
    expect(last.checkpointId).not.toBe(first.captured);
    await stop(f.service);
  });

  it('a blocked recovery target retains its obligations without stopping or clearing another graph', async () => {
    const f = await cpFixture({ bRemote: false });
    const { a, b } = f;
    await create(f, a);
    await create(f, b);
    const report = await pass(f);
    expect(report.completed).toEqual([a.graphId]);
    // The fixture transport refuses a missing repository before any child runs.
    expect(report.failed).toEqual([{ graphId: b.graphId, reason: 'checkpoint-refused' }]);
    expect(status(f, a.graphId).state).toBe('covered');
    const sb = status(f, b.graphId);
    expect(sb).toMatchObject({ state: 'retrying', reason: 'checkpoint-refused', failures: 1, upToDate: false });
    expect(sb.inFlight).toBeDefined();
    expect(sb.lastRecoverable).toBeUndefined();
    expect(sequences(f, b).covered).toBe(0);
    // Backoff from five seconds, doubling; a's later work proceeds meanwhile.
    expect(Date.parse(sb.retryAt!) - f.clock.now()).toBe(5_000);
    f.clock.advance(5_000);
    await f.service.checkpointer.settled();
    expect(Date.parse(status(f, b.graphId).retryAt!) - f.clock.now()).toBe(10_000);
    await create(f, a);
    await sync(f, a);
    await f.service.checkpointer.settled();
    expect(status(f, a.graphId).upToDate).toBe(true);
    expect(status(f, b.graphId)).toMatchObject({ state: 'retrying', failures: 2 });
    await stop(f.service);
  });

  it('a graph with an unresolved operation is kept out of the capture; other graphs checkpoint', async () => {
    const f = await cpFixture();
    const { a, b } = f;
    await create(f, a);
    await create(f, b);
    // An outcome held unknown (as a crash leaves it): not admissible to a successful checkpoint.
    f.service.managed.metadata.transact((db) => {
      db.query(
        `insert into operation_journal (graph_id, operation_id, operation, actor_id, credential_id, request_digest, request_generation,
           phase, affected_ids, error_code, reserved_at, finished_at)
         values (?, ?, 'setBody', 'actor', 'cred', 'digest', ?, 'unknown', '[]', 'ORK_RECOVERY_REQUIRED', 't', 't')`,
      ).run(b.graphId, `held-${randomUUID()}`, b.generation);
    });
    const report = await pass(f);
    expect(report.completed).toEqual([a.graphId]);
    expect(report.failed).toEqual([{ graphId: b.graphId, reason: 'unresolved-operations' }]);
    expect(parts(f, b)).toEqual([]);
    expect(status(f, b.graphId)).toMatchObject({ state: 'retrying', reason: 'unresolved-operations' });
    await stop(f.service);
  });

  it('checkpoint history is immutable and never deleted', async () => {
    const f = await cpFixture();
    const last = await covered(f, f.a);
    expect(() =>
      f.service.managed.metadata.transact((db) => db.query('update recovery_checkpoint_part set revision = ? where checkpoint_id = ?').run('0'.repeat(40), last.checkpointId)),
    ).toThrow(/immutable/);
    expect(() =>
      f.service.managed.metadata.transact((db) => db.query("update recovery_checkpoint_part set phase = 'abandoned', reason = 'x' where checkpoint_id = ?").run(last.checkpointId)),
    ).toThrow(/immutable/);
    expect(() => f.service.managed.metadata.transact((db) => db.query('delete from recovery_checkpoint_part').run())).toThrow(/never deleted/);
    await stop(f.service);
  });
});

describe.skipIf(!READY)('remote history is never overwritten', () => {
  it('a recovery branch someone else moved blocks that graph (retained), and is never forced', async () => {
    const f = await cpFixture();
    const { a } = f;
    const first = await covered(f, a);
    // Someone writes the private recovery branch outside the server.
    const work = mkdtempSync(join(tmpdir(), 'ork-cp-ext-'));
    git(work, 'init', '--quiet', '--initial-branch=x');
    git(work, '-c', 'user.name=outsider', '-c', 'user.email=outsider@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'outside');
    const outside = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', '--quiet', '--force', a.recoveryRemote, `HEAD:${RECOVERY_REF}`);
    rmSync(work, { recursive: true, force: true });
    await create(f, a);
    const report = await pass(f);
    expect(report.failed).toEqual([{ graphId: a.graphId, reason: 'recovery-ref-divergent' }]);
    expect(remoteRef(a.recoveryRemote, RECOVERY_REF)).toBe(outside);
    expect(status(f, a.graphId)).toMatchObject({ state: 'retrying', lastRecoverable: { checkpointId: first.checkpointId } });
    expect(sequences(f, a).covered).toBe(first.sequence);
    await stop(f.service);
  });

  it('an existing different immutable checkpoint ref is a conflict, never moved', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a);
    let fail = true;
    f.hooks.before = (step) => {
      if (step === 'artifacts' && fail) {
        fail = false;
        throw new Error('injected');
      }
    };
    const first = await pass(f);
    const cp = first.captured!;
    // Plant a different object under the part's immutable export ref.
    const empty = git(a.recoveryRemote, 'hash-object', '-t', 'tree', '-w', '/dev/null');
    const planted = git(a.recoveryRemote, '-c', 'user.name=outsider', '-c', 'user.email=outsider@example.invalid', 'commit-tree', '-m', 'planted', empty);
    git(a.recoveryRemote, 'update-ref', cpRef(cp, a, 'export'), planted);
    f.clock.advance(5_000);
    await f.service.checkpointer.settled();
    expect(status(f, a.graphId)).toMatchObject({ state: 'retrying', reason: 'remote-checkpoint-conflict', inFlight: { checkpointId: cp } });
    expect(remoteRef(a.recoveryRemote, cpRef(cp, a, 'export'))).toBe(planted);
    expect(remoteRef(a.recoveryRemote, RECOVERY_REF)).toBeNull();
    await stop(f.service);
  });
});

describe.skipIf(!READY)('no-op receipts and process death', () => {
  it('a no-op receipt then restart: checkpointed with no graph commit, its receipt in the export', async () => {
    const f = await cpFixture();
    const { a } = f;
    const made = await create(f, a);
    await covered(f, a);
    const head = acceptedOf(f, a);
    const noop = await f.service.graphs.invoke(principal(f), a.graphId, 'setBody', {
      expectGeneration: a.generation,
      operationId: randomUUID(),
      nodeId: (made.result as { nodeId: string }).nodeId,
      body: 'first draft',
      expectBodyVersion: (made.result as { bodyVersion: string }).bodyVersion,
    });
    expect(noop.receipt).toMatchObject({ state: 'committed', changed: false });
    expect(acceptedOf(f, a)).toBe(head);
    await stop(f.service);
    const service = await startCheckpointing(f);
    const g = { ...f, service };
    await service.checkpointer.settled();
    const last = service.checkpointer.status(a.graphId).lastRecoverable!;
    expect(last.revision).toBe(head);
    const ops = exportOf(a.recoveryRemote, last.manifestCommit).graph as { operations: Array<{ operationId: string; changed: boolean }> };
    expect(ops.operations.find((o) => o.operationId === noop.receipt!.operationId)).toMatchObject({ changed: false });
    expect(sequences(g, a).covered).toBe(sequences(g, a).needed);
    await stop(service);
  });

  const CHILD = resolve(__dirname, 'checkpointChild.ts');
  const POINTS: CheckpointKillPoint[] = ['in-barrier', 'after-capture', 'pin', 'artifacts', 'verify-artifacts', 'manifest', 'verify-manifest', 'complete', 'completing'];
  for (const point of POINTS) {
    it(`SIGKILL at ${point}: restart keeps the previous checkpoint until it resumes (or recaptures) and completes`, async () => {
      const f = await cpFixture();
      const { a, b } = f;
      const first = await covered(f, a);
      await covered(f, b);
      await create(f, a);
      const head = acceptedOf(f, a);
      await stop(f.service);
      const dir = mkdtempSync(join(tmpdir(), 'ork-cp-child-'));
      const path = join(dir, 'config.json');
      const config: CheckpointChildConfig = { ...f.roots, runner: HOST!, git: GIT!, identity: IDENTITY, remoteRoot: f.remoteRoot, point };
      writeFileSync(path, JSON.stringify(config));
      const result = spawnSync(process.execPath, [CHILD, path], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ATC_SESSION_ID: '' } });
      rmSync(dir, { recursive: true, force: true });
      expect(result.stdout, result.stderr).toContain(`KILL ${point}`);
      expect(result.signal).toBe('SIGKILL');
      await locksReleased({ roots: f.roots, graphId: a.graphId });
      await locksReleased({ roots: f.roots, graphId: b.graphId });
      // Dead mid-pass: the previous checkpoint is still the recoverable one; nothing claims more.
      const inflight = peek(f.roots, (db) => db.query('select inflight_checkpoint_id as id, inflight_revision as rev from graph_checkpoint where graph_id = ?').get(a.graphId)) as {
        id: string | null;
        rev: string | null;
      };
      expect(peek(f.roots, (db) => (db.query('select last_checkpoint_id as id from graph_checkpoint where graph_id = ?').get(a.graphId) as { id: string }).id)).toBe(
        first.checkpointId,
      );
      expect(sequences(f, a).covered).toBe(first.sequence);
      if (point === 'in-barrier') expect(inflight.id).toBeNull();
      else expect(inflight).toMatchObject({ rev: head });

      const service = await startCheckpointing(f);
      const g = { ...f, service };
      await service.checkpointer.settled();
      await catchUp(g, a);
      const last = service.checkpointer.status(a.graphId);
      expect(last).toMatchObject({ state: 'covered', upToDate: true, lastRecoverable: { revision: head } });
      // A captured part resumes under its own ID with its pinned revision: never recaptured.
      if (inflight.id !== null) expect(last.lastRecoverable!.checkpointId).toBe(inflight.id);
      expect(parts(g, a).filter((p) => p.phase === 'abandoned')).toEqual([]);
      expect(git(a.recoveryRemote, 'rev-parse', `${remoteRef(a.recoveryRemote, RECOVERY_REF)}^`)).toBe(first.manifestCommit);
      await stop(service);
    });
  }
});

describe.skipIf(!READY)('review fixes: recovery installation, privacy at upload, leased refs', () => {
  it('M1: a recovery repository under another App installation is resolved, stored and uploaded through its own installation', async () => {
    const f = await cpFixture();
    // A private backup organisation with its own installation; the graph's installation cannot reach it.
    f.gh.install('7002').grant('7002', { repositoryId: '1006', owner: 'backup-org', name: 'vault', private: true });
    f.gh.grant('7001', { repositoryId: '1005', owner: 'acme', name: 'third', private: true });
    // A strict provider: an installation token reaches only that installation's repositories (no search elsewhere).
    // Asked through the graph's installation, the vault is not granted — what an unstored recovery installation would get.
    const asked: string[] = [];
    const lenient = f.credentials.access.bind(f.credentials);
    f.credentials.access = async (repositoryId, installationId) => {
      asked.push(`${repositoryId}@${installationId}`);
      const evidence = await f.gh.check(repositoryId, installationId);
      if (evidence.kind === 'granted' && evidence.grant.installationId !== installationId) return { kind: 'not-granted', reason: 'not-selected' };
      return lenient(repositoryId, installationId);
    };
    expect((await f.credentials.access('1006', '7001')).kind).toBe('not-granted');
    bare(f.remoteRoot, '1005');
    const vault = bare(f.remoteRoot, '1006');
    const reg = await f.service.registry.register(ADMIN, { repository: 'acme/third', recoveryRepository: 'backup-org/vault', recoveryRef: RECOVERY_REF });
    const act = await f.service.registry.activate(ADMIN, { graph: reg.registration.graphId });
    const stored = peek(f.roots, (db) =>
      db.query('select installation_id as g, recovery_installation_id as r from graph_registration where graph_id = ?').get(reg.registration.graphId),
    );
    expect(stored).toEqual({ g: '7001', r: '7002' });
    const c = { graphId: reg.registration.graphId, generation: act.generation, repositoryId: '1005', recoveryRepositoryId: '1006', recoveryRemote: vault, repo: '' };
    await create(f, c);
    await catchUp(f, c);
    const s = status(f, c.graphId);
    expect(s, JSON.stringify(s)).toMatchObject({ state: 'covered', upToDate: true });
    expect(remoteRef(vault, RECOVERY_REF)).toBe(s.lastRecoverable!.manifestCommit);
    expect(asked.filter((a) => a.startsWith('1006@'))).toEqual(expect.arrayContaining(['1006@7002']));
    expect(asked.filter((a) => a === '1006@7001')).toHaveLength(1);
    expect(exportOf(vault, s.lastRecoverable!.manifestCommit)).toMatchObject({
      graph: { registration: { installationId: '7001', recovery: { repositoryId: '1006', installationId: '7002' } } },
    });
    // Losing that installation's grant blocks the target with its obligations kept; the graph's own installation is not asked instead.
    f.gh.revoke('7002', '1006');
    await create(f, c);
    const report = await pass(f);
    expect(report.failed).toEqual([{ graphId: c.graphId, reason: 'recovery-access-not-granted' }]);
    expect(sequences(f, c).covered).toBeLessThan(sequences(f, c).needed);
    await stop(f.service);
  });

  it('M2: a recovery repository made public receives nothing; the block is durable and visible, and lifts only when private again', async () => {
    const f = await cpFixture();
    const { a } = f;
    const first = await covered(f, a);
    const before = remoteRefs(a.recoveryRemote);
    // The provider now answers public (made public, or transferred somewhere public) for the same stable repository.
    f.gh.grant('7001', { repositoryId: '1002', owner: 'acme', name: 'plans-recovery', private: false });
    await create(f, a);
    const report = await pass(f);
    expect(report.failed).toEqual([{ graphId: a.graphId, reason: RECOVERY_NOT_PRIVATE }]);
    expect(remoteRefs(a.recoveryRemote)).toEqual(before);
    expect(status(f, a.graphId)).toMatchObject({ state: 'blocked', reason: RECOVERY_NOT_PRIVATE, upToDate: false, lastRecoverable: { checkpointId: first.checkpointId } });
    // Durable across restart: still blocked, still nothing uploaded.
    await stop(f.service);
    const service = await startCheckpointing(f);
    const g = { ...f, service };
    await service.checkpointer.settled();
    expect(service.checkpointer.status(a.graphId)).toMatchObject({ state: 'blocked', reason: RECOVERY_NOT_PRIVATE });
    expect(peek(f.roots, (db) => db.query('select failure_reason as r from graph_checkpoint where graph_id = ?').get(a.graphId))).toEqual({ r: RECOVERY_NOT_PRIVATE });
    expect(remoteRefs(a.recoveryRemote)).toEqual(before);
    // Private again: the retained obligation completes at its next retry.
    f.gh.grant('7001', { repositoryId: '1002', owner: 'acme', name: 'plans-recovery', private: true });
    f.clock.advance(300_000);
    await service.checkpointer.settled();
    await catchUp(g, a);
    expect(service.checkpointer.status(a.graphId)).toMatchObject({ state: 'covered', upToDate: true });
    await stop(service);
  });

  it('M3: a racer creating an immutable checkpoint ref at an ancestor between inspect and push is refused, the remote unchanged', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a);
    await create(f, a);
    const revision = acceptedOf(f, a);
    const ancestor = git(a.repo, 'rev-parse', `${revision}^`);
    let raced: string | null = null;
    f.hooks.beforePush = (graphId, refs) => {
      const graphRef = refs.find((r) => r.endsWith('/graph'));
      if (graphId !== a.graphId || graphRef === undefined || raced !== null) return;
      // A plain push would fast-forward this to the pinned revision and verification would then pass.
      git(a.repo, 'push', '--quiet', a.recoveryRemote, `${ancestor}:${graphRef}`);
      raced = graphRef;
    };
    const report = await pass(f);
    expect(report.failed).toEqual([{ graphId: a.graphId, reason: 'remote-rejected' }]);
    expect(remoteRef(a.recoveryRemote, raced!)).toBe(ancestor);
    // Atomic: the export ref beside it was not created either, and no manifest or branch exists.
    expect(Object.keys(remoteRefs(a.recoveryRemote)).sort()).toEqual([raced!]);
    expect(status(f, a.graphId)).toMatchObject({ state: 'retrying', inFlight: { checkpointId: report.captured } });
    // The retry sees a different object under the immutable ref: a conflict, never moved.
    f.clock.advance(5_000);
    await f.service.checkpointer.settled();
    expect(status(f, a.graphId)).toMatchObject({ reason: 'remote-checkpoint-conflict', inFlight: { checkpointId: report.captured } });
    expect(remoteRef(a.recoveryRemote, raced!)).toBe(ancestor);
    expect(sequences(f, a).covered).toBe(0);
    await stop(f.service);
  });

  it('M3: a racer moving the recovery branch to an older manifest between inspect and push is refused (compare-and-swap)', async () => {
    const f = await cpFixture();
    const { a } = f;
    const m1 = await covered(f, a);
    await create(f, a);
    const m2 = await covered(f, a);
    await create(f, a);
    let raced = false;
    f.hooks.beforePush = (graphId, refs) => {
      if (graphId !== a.graphId || !refs.includes(RECOVERY_REF) || raced) return;
      // Back to the first manifest — an ancestor of the new one, so a plain push would fast-forward over it.
      git(a.recoveryRemote, 'update-ref', RECOVERY_REF, m1.manifestCommit);
      raced = true;
    };
    const report = await pass(f);
    expect(raced).toBe(true);
    expect(report.failed).toEqual([{ graphId: a.graphId, reason: 'remote-rejected' }]);
    expect(remoteRef(a.recoveryRemote, RECOVERY_REF)).toBe(m1.manifestCommit);
    // Atomic: the new immutable manifest ref was not created beside the refused branch update.
    expect(remoteRef(a.recoveryRemote, cpRef(report.captured!, a, 'manifest'))).toBeNull();
    expect(status(f, a.graphId)).toMatchObject({ state: 'retrying', lastRecoverable: { checkpointId: m2.checkpointId } });
    f.clock.advance(5_000);
    await f.service.checkpointer.settled();
    expect(status(f, a.graphId)).toMatchObject({ reason: 'recovery-ref-divergent' });
    expect(remoteRef(a.recoveryRemote, RECOVERY_REF)).toBe(m1.manifestCommit);
    await stop(f.service);
  });

  it('M4: a commit leaves no private index behind, whatever its outcome', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a);
    let fail = true;
    f.hooks.before = (step) => {
      if (step === 'artifacts' && fail) {
        fail = false;
        throw new Error('injected after both commits');
      }
    };
    const report = await pass(f);
    const dir = join(f.roots.home, 'graphs', a.graphId, 'checkpoints');
    const files = () => (Bun.spawnSync(['ls', dir]).stdout.toString().split('\n').filter((n) => n.length > 0)).sort();
    expect(files()).toEqual([`${report.captured}.export.json`, `${report.captured}.manifest.json`]);
    f.clock.advance(5_000);
    await f.service.checkpointer.settled();
    expect(files()).toEqual([`${report.captured}.export.json`, `${report.captured}.manifest.json`]);
    await stop(f.service);
  });
});

describe.skipIf(!READY)('review delta: the runner boundary enforces fast-forward; registration refuses colliding targets', () => {
  it('L1: the capability itself refuses a recovery branch update that matches its lease but rewinds to an unrelated commit', async () => {
    const f = await cpFixture();
    const { a } = f;
    await create(f, a);
    const last = await covered(f, a);
    const branch = remoteRef(a.recoveryRemote, RECOVERY_REF)!;
    expect(branch).toBe(last.manifestCommit);
    const graph = f.service.managed.graph(a.graphId);
    const target = { transport: { scheme: 'file' as const, root: f.remoteRoot }, repository: `${a.recoveryRepositoryId}.git` };
    const credential = { username: 'x-access-token', secret: 'fixture-delta-token' };
    // The graph's accepted head: present locally, unrelated to the manifest history. The lease matches the branch exactly.
    const unrelated = acceptedOf(f, a);
    await expect(
      graph.checkpoint({ kind: 'push', target, credential, updates: [{ revision: unrelated, ref: RECOVERY_REF, expect: branch }] }),
    ).rejects.toMatchObject({ code: 'ORK_GIT_REFUSED' });
    // Rewinding to an older manifest (an ancestor, not a descendant) is refused the same way.
    await create(f, a);
    const next = await covered(f, a);
    await expect(
      graph.checkpoint({ kind: 'push', target, credential, updates: [{ revision: last.manifestCommit, ref: RECOVERY_REF, expect: next.manifestCommit }] }),
    ).rejects.toMatchObject({ code: 'ORK_GIT_REFUSED' });
    expect(remoteRef(a.recoveryRemote, RECOVERY_REF)).toBe(next.manifestCommit);
    // An object the graph does not have cannot prove ancestry either.
    await expect(
      graph.checkpoint({ kind: 'push', target, credential, updates: [{ revision: next.manifestCommit, ref: RECOVERY_REF, expect: 'f'.repeat(40) }] }),
    ).rejects.toMatchObject({ code: 'ORK_GIT_REFUSED' });
    expect(remoteRef(a.recoveryRemote, RECOVERY_REF)).toBe(next.manifestCommit);
    await stop(f.service);
  });

  it('L2: registration refuses a recovery target that is the graph repository\'s own publication ref; another ref there is allowed', async () => {
    const f = await cpFixture();
    f.gh.grant('7001', { repositoryId: '1007', owner: 'acme', name: 'solo', private: true });
    f.gh.grant('7001', { repositoryId: '1008', owner: 'acme', name: 'solo-two', private: true });
    const graphs = peek(f.roots, (db) => (db.query('select count(*) as n from graph_registration').get() as { n: number }).n);
    await expect(
      f.service.registry.register(ADMIN, { repository: 'acme/solo', publicationRef: 'refs/heads/ork-graph', recoveryRepository: 'acme/solo', recoveryRef: 'refs/heads/ork-graph' }),
    ).rejects.toMatchObject({ code: 'ORK_VALIDATION' });
    expect(peek(f.roots, (db) => (db.query('select count(*) as n from graph_registration').get() as { n: number }).n)).toBe(graphs);
    // The same private repository under a distinct recovery ref does not collide.
    const ok = await f.service.registry.register(ADMIN, {
      repository: 'acme/solo-two',
      publicationRef: 'refs/heads/ork-graph',
      recoveryRepository: 'acme/solo-two',
      recoveryRef: RECOVERY_REF,
    });
    expect(ok.registration.recovery).toEqual({ repositoryId: '1008', ref: RECOVERY_REF });
    await stop(f.service);
  });
});
