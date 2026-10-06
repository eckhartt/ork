import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseOperationMarker } from '@ork/core';
import { inspectManagedState, reenrollValidated } from '@ork/core/managed-state';
import { ABSENT_OBJECT_VERSION, layoutVersionOf } from '@ork/core/remote';
import type { KillPoint } from './recoveryChild.js';
import {
  READY,
  commitCount,
  crash,
  fixture,
  git,
  observe,
  receiptOf,
  recoveredFor,
  repoOf,
  retry,
  start,
  startReady,
  stop,
  type Fixture,
} from './recoveryFixture.js';

/**
 * Lost taxonomy and layout answers across a real SIGKILL and restart (ticket
 * `01M44WR8TY`, specification `01M44SZ5ZZ` §6, §11): the shared
 * receipt-recovery machinery applied to artifact writes.
 *
 * The service runs in a child that SIGKILLs itself at one named boundary of
 * one write (`recoveryChild.ts`). A commit that landed but was not finalized
 * is reconstructed from its marker — receipt, audit, accepted head,
 * publication target and recovery-needed sequence together — with the result
 * descriptor read back from the committed bytes; a write killed before its
 * commit is proven interrupted; a no-op killed before its receipt became
 * durable is never acknowledged and is rejected only on proof. Nothing is
 * replayed and the identical retry never commits again. Disposable homes only.
 */

type Service = Fixture['service'];

async function configVersion(service: Service, f: Fixture): Promise<string> {
  const info = await service.graphs.invoke(service.keys.authenticate(f.reader.token), f.graphId, 'info', {});
  return (info.result as { configVersion: string }).configVersion;
}

async function typesOf(service: Service, f: Fixture): Promise<string[]> {
  const info = await service.graphs.invoke(service.keys.authenticate(f.reader.token), f.graphId, 'info', {});
  return Object.keys((info.result as { config: { types: Record<string, unknown> } }).config.types);
}

async function layoutOf(service: Service, f: Fixture, canvasId: string): Promise<{ layout: unknown; version: string }> {
  const read = await service.graphs.invoke(service.keys.authenticate(f.reader.token), f.graphId, 'readLayout', { canvasId });
  return read.result as { layout: unknown; version: string };
}

const LAYOUT = { nodes: { root: { x: 1, y: 2 } }, viewMode: 'tree' };

describe.skipIf(!READY)('lost taxonomy and layout answers across a real SIGKILL', () => {
  it('a type addition committed but not finalized is recovered from its marker, with every obligation', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), names: ['widget'], expectConfigVersion: await configVersion(f.service, f) };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'after-store-outcome', 'addTypes', args);
    expect(child.signal, child.stdout + child.stderr).toBe('SIGKILL');
    const killed = observe(f, args.operationId);
    expect(killed.commits).toBe(before.commits + 1);
    expect(killed.accepted).toBe(before.accepted);
    expect(killed.journal?.phase).toBe('committing');
    expect(parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', killed.branchHead))).toMatchObject({
      operationId: args.operationId,
      operation: 'addTypes',
      affectedIds: [],
      reservedIds: [],
    });

    const service = await startReady(f.roots, f.gh);
    expect(recoveredFor(service, args.operationId), JSON.stringify(recoveredFor(service, args.operationId))).toMatchObject({ outcome: 'committed', revision: killed.branchHead });
    const after = observe(f, args.operationId);
    // Receipt, accepted head, publication target and recovery-needed sequence, reconstructed together.
    expect(receiptOf(service, f, args.operationId)).toEqual({
      operationId: args.operationId,
      graphId: f.graphId,
      generation: f.generation,
      state: 'committed',
      changed: true,
      affectedIds: [],
      revision: killed.branchHead,
    });
    expect(after.accepted).toBe(killed.branchHead);
    expect(after.target).toBe(killed.branchHead);
    expect(after.needed).toBeGreaterThan(killed.needed);
    expect(after.audits.at(-1)).toMatchObject({ action: 'graph.addTypes', outcome: 'succeeded' });
    expect(JSON.parse(after.audits.at(-1)!.detail as string).recovered).toMatchObject({ proof: 'marker', markerRevision: killed.branchHead });
    // The descriptor read back from the committed bytes is what a live answer records.
    const current = await configVersion(service, f);
    expect(JSON.parse(after.journal!.result as string)).toEqual({ added: ['widget'], configVersion: current });
    expect(await typesOf(service, f)).toContain('widget');
    // The identical retry answers it; nothing commits again.
    const again = await service.graphs.invoke(service.keys.authenticate(f.writer.token), f.graphId, 'addTypes', args);
    expect(again.receipt).toEqual(receiptOf(service, f, args.operationId));
    expect(again.result).toEqual({ added: ['widget'], configVersion: current });
    expect(commitCount(f)).toBe(killed.commits);
    // A fresh ID against the old configuration version conflicts; against the current one it is a no-op.
    expect((await retry(service, f, 'addTypes', { ...args, operationId: randomUUID() })).code).toBe('ORK_OBJECT_CONFLICT');
    const noop = await retry(service, f, 'addTypes', { ...args, operationId: randomUUID(), expectConfigVersion: current });
    expect(noop.receipt).toMatchObject({ state: 'committed', changed: false, revision: killed.branchHead });
    expect(commitCount(f)).toBe(killed.commits);
  });

  it('a layout write committed but not finalized is recovered with its canvas and version', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), canvasId: 'main', layout: LAYOUT, expectVersion: ABSENT_OBJECT_VERSION };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'after-store-outcome', 'writeLayout', args);
    expect(child.signal).toBe('SIGKILL');
    const killed = observe(f, args.operationId);
    expect(killed.commits).toBe(before.commits + 1);
    expect(git(repoOf(f), 'show', '--name-only', '--format=%s', killed.branchHead).split('\n')).toEqual(['layout: main', '', 'layout/main.json']);

    const service = await startReady(f.roots, f.gh);
    expect(recoveredFor(service, args.operationId)).toMatchObject({ outcome: 'committed', revision: killed.branchHead });
    const version = layoutVersionOf(`${JSON.stringify(LAYOUT, null, 2)}\n`);
    expect(JSON.parse(observe(f, args.operationId).journal!.result as string)).toEqual({ canvasId: 'main', version });
    expect(await layoutOf(service, f, 'main')).toEqual({ canvasId: 'main', layout: LAYOUT, version });
    const again = await retry(service, f, 'writeLayout', args);
    expect(again.receipt).toEqual(receiptOf(service, f, args.operationId));
    expect(commitCount(f)).toBe(killed.commits);
  });

  it.each<[KillPoint, string]>([
    ['before-git-commit', 'writeLayout'],
    ['gate:transitioned', 'addTypes'],
  ])('killed at %s, a %s is rejected as interrupted with nothing written', async (point, operation) => {
    const f = await fixture();
    const version = await configVersion(f.service, f);
    const args =
      operation === 'writeLayout'
        ? { expectGeneration: f.generation, operationId: randomUUID(), canvasId: 'main', layout: LAYOUT, expectVersion: ABSENT_OBJECT_VERSION }
        : { expectGeneration: f.generation, operationId: randomUUID(), names: ['widget'], expectConfigVersion: version };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, point, operation as 'writeLayout' | 'addTypes', args);
    expect(child.signal).toBe('SIGKILL');
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_INTERRUPTED' });
    expect(commitCount(f)).toBe(before.commits);
    expect(existsSync(join(f.worktree, 'layout', 'main.json'))).toBe(false);
    expect(await typesOf(service, f)).not.toContain('widget');
    // The identical retry answers the same rejection rather than writing.
    expect((await retry(service, f, operation as 'writeLayout', args)).receipt).toMatchObject({ state: 'rejected', errorCode: 'ORK_INTERRUPTED' });
    expect(commitCount(f)).toBe(before.commits);
  });

  it('an adopt no-op killed before its receipt was durable is never acknowledged: start fails closed, then it is rejected only on proof', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), expectConfigVersion: await configVersion(f.service, f) };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'finalize:before-sqlite-commit', 'adoptSeedTypes', args);
    expect(child.signal).toBe('SIGKILL');
    expect(child.stdout).not.toMatch(/ANSWER/);
    const killed = observe(f, args.operationId);
    expect(killed.commits).toBe(before.commits);
    expect(killed.journal?.phase).toBe('committing');
    // The witness leads the database: start refuses into maintenance and repairs nothing.
    const refused = await start(f.roots, f.gh);
    expect(refused.service).toBeNull();
    expect(refused.diagnosis.state).toBe('maintenance');
    const report = inspectManagedState({ ...f.roots });
    expect(report).toMatchObject({ classification: 'witness-leads', permits: 'reenroll' });
    reenrollValidated({ ...f.roots }, report.database!);
    const service = await startReady(f.roots, f.gh);
    // No commit carries its marker and the base, branch and clean tree are unchanged: interrupted, provably.
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_INTERRUPTED' });
    expect(commitCount(f)).toBe(before.commits);
    expect((await retry(service, f, 'adoptSeedTypes', args)).receipt).toMatchObject({ state: 'rejected', errorCode: 'ORK_INTERRUPTED' });
  });

  it('an adopt no-op killed after its committing transition is rejected as interrupted on restart, never answered', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), expectConfigVersion: await configVersion(f.service, f) };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'after-store-outcome', 'adoptSeedTypes', args);
    expect(child.signal).toBe('SIGKILL');
    expect(child.stdout).not.toMatch(/ANSWER/);
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_INTERRUPTED' });
    expect(commitCount(f)).toBe(before.commits);
  });

  it('an adopt no-op whose receipt became durable survives the kill as a committed no-op with its obligations', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), expectConfigVersion: await configVersion(f.service, f) };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'finalize:after-sqlite-commit', 'adoptSeedTypes', args);
    expect(child.signal).toBe('SIGKILL');
    const killed = observe(f, args.operationId);
    expect(killed.commits).toBe(before.commits);
    expect(killed.needed).toBeGreaterThan(before.needed);
    expect(killed.target).toBe(before.target);
    const service = await startReady(f.roots, f.gh);
    const receipt = receiptOf(service, f, args.operationId);
    expect(receipt).toMatchObject({ state: 'committed', changed: false, revision: before.branchHead, affectedIds: [] });
    const again = await retry(service, f, 'adoptSeedTypes', args);
    expect(again.receipt).toEqual(receipt);
    expect(commitCount(f)).toBe(before.commits);
  });

  it('a layout write finalized just before the kill keeps its receipt, publication target and checkpoint duty', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), canvasId: 'side', layout: LAYOUT, expectVersion: ABSENT_OBJECT_VERSION };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'finalize:after-sqlite-commit', 'writeLayout', args);
    expect(child.signal).toBe('SIGKILL');
    const killed = observe(f, args.operationId);
    expect(killed.commits).toBe(before.commits + 1);
    expect(killed.accepted).toBe(killed.branchHead);
    expect(killed.target).toBe(killed.branchHead);
    expect(killed.needed).toBeGreaterThan(before.needed);
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'committed', changed: true, revision: killed.branchHead });
    expect((await layoutOf(service, f, 'side')).layout).toEqual(LAYOUT);
    expect((await retry(service, f, 'writeLayout', args)).receipt).toEqual(receiptOf(service, f, args.operationId));
    expect(commitCount(f)).toBe(killed.commits);
  });
});
