import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bodyVersion, parseOperationMarker, type NodeFrontmatter } from '@ork/core';
import { inspectManagedState, reenrollValidated } from '@ork/core/managed-state';
import { archivedVersion, metaKeyVersion, titleVersion, type OperationName } from '@ork/core/remote';
import type { ApiService, GraphRefusal } from '../src/index.js';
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
  start,
  startReady,
  stop,
  traces,
  type Fixture,
} from './recoveryFixture.js';

/**
 * Structural edits under real SIGKILLs (ticket `01M44WR5F2`, specification
 * `01M44SZ5ZZ` §6): the same durable-operation duties as `create` and
 * `setBody`, through the same unchanged restart reconciliation. A structural
 * edit's commit is one node file carrying its marker, so the existing
 * one-file, one-affected-ID proof recovers it; its result descriptor is the
 * same `{ nodeId, bodyVersion }` shape a live finalization writes, so a
 * recovered answer and a live one are identical. Each scenario kills a child
 * service at one named boundary — never on a timer — restarts, and retries
 * the identical request: one effect or a held outcome, never two.
 */

type Expect = 'rejected' | 'recovered' | 'maintenance-then-recovered' | 'finalized';
type Op = 'setTitle' | 'setMeta' | 'archive' | 'noop';

const MATRIX: Array<{ point: KillPoint; operation: Op; expect: Expect }> = [];
for (const operation of ['setTitle', 'setMeta', 'archive'] as const) {
  MATRIX.push(
    { point: 'gate:transitioned', operation, expect: 'rejected' },
    { point: 'before-git-commit', operation, expect: 'rejected' },
    { point: 'after-store-outcome', operation, expect: 'recovered' },
    { point: 'finalize:after-sqlite-commit', operation, expect: 'finalized' },
    { point: 'after-finalization', operation, expect: 'finalized' },
  );
}
// Committed but its finalization not durable, with the witness ahead: controlled re-enrollment, then marker recovery.
MATRIX.push({ point: 'finalize:before-sqlite-commit', operation: 'setMeta', expect: 'maintenance-then-recovered' });
// A structural no-op: no commit, so only a durable receipt makes it an outcome.
MATRIX.push(
  { point: 'after-store-outcome', operation: 'noop', expect: 'rejected' },
  { point: 'after-finalization', operation: 'noop', expect: 'finalized' },
);

async function seedFrontmatter(f: Fixture): Promise<NodeFrontmatter> {
  return (await f.service.graphs.authority(f.graphId).snapshot()).graph.get(f.nodeId)!.fm;
}

function argsFor(f: Fixture, fm: NodeFrontmatter, operation: Op): { name: OperationName; args: Record<string, unknown> } {
  const common = { expectGeneration: f.generation, operationId: randomUUID(), nodeId: f.nodeId };
  switch (operation) {
    case 'setTitle':
      return { name: 'setTitle', args: { ...common, title: 'Retitled under a crash', expectVersion: titleVersion(fm) } };
    case 'setMeta':
      return { name: 'setMeta', args: { ...common, patch: { crashed: 'yes' }, expectVersions: { crashed: metaKeyVersion(fm, 'crashed') } } };
    case 'archive':
      return { name: 'archive', args: { ...common, expectVersion: archivedVersion(fm) } };
    case 'noop':
      return { name: 'setTitle', args: { ...common, title: fm.title, expectVersion: titleVersion(fm) } };
  }
}

/** The identical request again, keeping the whole answer: receipt and result. */
async function retryWhole(service: ApiService, f: Fixture, name: OperationName, args: Record<string, unknown>) {
  try {
    const answer = await service.graphs.invoke(service.keys.authenticate(f.writer.token), f.graphId, name, args);
    return { receipt: answer.receipt, result: answer.result as Record<string, unknown> };
  } catch (err) {
    return { receipt: (err as GraphRefusal).receipt, code: (err as GraphRefusal).code };
  }
}

describe.skipIf(!READY)('structural edits killed at every boundary: one effect or a held outcome, never two', () => {
  it.each(MATRIX)('$operation killed at $point → $expect', async ({ point, operation, expect: outcome }) => {
    const f = await fixture();
    const seed = await seedFrontmatter(f);
    const { name, args } = argsFor(f, seed, operation);
    const operationId = args.operationId as string;
    await stop(f.service);
    const before = observe(f, operationId);

    const child = await crash(f, point, name, args);
    expect(child.signal, child.stdout + child.stderr).toBe('SIGKILL');
    expect(child.stdout).toContain(`KILL ${point}`);
    const killed = observe(f, operationId);
    const landed = killed.branchHead !== before.branchHead;
    expect(landed).toBe(outcome === 'recovered' || outcome === 'maintenance-then-recovered' || (outcome === 'finalized' && operation !== 'noop'));
    if (landed) {
      // One commit, one node file, its marker naming this operation and only this node.
      expect(killed.commits).toBe(before.commits + 1);
      const marker = parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', killed.branchHead))!;
      expect(marker).toMatchObject({ operationId, operation: name, affectedIds: [f.nodeId], reservedIds: [], parentRevision: before.branchHead });
      expect(git(repoOf(f), 'diff-tree', '--no-commit-id', '--name-only', '-r', killed.branchHead).split('\n')).toEqual([
        expect.stringMatching(new RegExp(`^nodes/${f.nodeId}.*\\.md$`)),
      ]);
    }

    const trace: Record<string, unknown> = { scenario: `kill-structural-${operation}-${point.replace(/:/g, '-')}`, point, operation, expect: outcome, before, killed };
    if (outcome === 'maintenance-then-recovered') {
      const refused = await start(f.roots, f.gh);
      expect(refused.service).toBeNull();
      expect(refused.diagnosis.state).toBe('maintenance');
      const report = inspectManagedState({ ...f.roots });
      expect(report).toMatchObject({ classification: 'witness-leads', permits: 'reenroll' });
      reenrollValidated({ ...f.roots }, report.database!);
    }
    const service = await startReady(f.roots, f.gh);
    const after = observe(f, operationId);
    const receipt = receiptOf(service, f, operationId);
    Object.assign(trace, { after, receipt, recovery: service.recovery });

    // The descriptor every committed structural edit records, live or recovered: identities and the body version, never a body.
    const descriptor = { nodeId: f.nodeId, bodyVersion: bodyVersion('first draft') };
    if (outcome === 'rejected') {
      expect(receipt).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_INTERRUPTED' });
      expect([after.branchHead, after.commits, after.accepted, after.target]).toEqual([before.branchHead, before.commits, before.accepted, before.target]);
      expect(recoveredFor(service, operationId)).toMatchObject({ outcome: 'rejected' });
      expect(after.audits.at(-1)).toMatchObject({ outcome: 'refused', error_code: 'ORK_INTERRUPTED' });
    } else if (outcome === 'recovered' || outcome === 'maintenance-then-recovered') {
      expect(receipt).toMatchObject({ state: 'committed', changed: true, revision: killed.branchHead, affectedIds: [f.nodeId] });
      expect([after.accepted, after.target, after.branchHead, after.commits]).toEqual([killed.branchHead, killed.branchHead, killed.branchHead, killed.commits]);
      expect(after.journal).toMatchObject({ phase: 'committed', terminal_revision: killed.branchHead });
      expect(JSON.parse(after.journal!.result as string)).toEqual(descriptor);
      expect(JSON.parse(after.audits.at(-1)!.detail as string).recovered).toMatchObject({ proof: 'marker', markerRevision: killed.branchHead });
      expect(recoveredFor(service, operationId)).toMatchObject({ outcome: 'committed', revision: killed.branchHead });
      expect(service.directory.availability(f.graphId)).toEqual({ available: true });
    } else {
      expect(receipt.state).toBe('committed');
      expect(recoveredFor(service, operationId)).toBeUndefined();
      expect(after.journal).toEqual(killed.journal);
      // The live finalization wrote exactly the shape recovery reconstructs.
      expect(JSON.parse(after.journal!.result as string)).toEqual(descriptor);
      if (operation === 'noop') expect(receipt).toMatchObject({ changed: false, affectedIds: [], revision: before.branchHead });
    }

    // The identical request again: the same receipt and result, no second commit.
    const again = await retryWhole(service, f, name, args);
    trace.retry = again;
    expect(again.receipt).toEqual(receipt);
    if (receipt.state === 'committed') expect(again.result).toEqual(descriptor);
    expect(commitCount(f)).toBe(after.commits);
    const node = (await service.graphs.authority(f.graphId).snapshot()).graph.get(f.nodeId)!;
    const applied = receipt.state === 'committed' && operation !== 'noop';
    if (operation === 'setTitle') expect(node.fm.title).toBe(applied ? 'Retitled under a crash' : seed.title);
    if (operation === 'setMeta') expect(node.fm.meta?.crashed).toBe(applied ? 'yes' : undefined);
    if (operation === 'archive') expect(node.fm.archived).toBe(applied ? true : undefined);
    expect(bodyVersion(node.body)).toBe(descriptor.bodyVersion);

    // Reconciled, the graph admits a fresh structural edit against what it now holds.
    const next = await retryWhole(service, f, 'setMeta', {
      expectGeneration: after.generation,
      operationId: randomUUID(),
      nodeId: f.nodeId,
      patch: { next: 1 },
      expectVersions: { next: metaKeyVersion(node.fm, 'next') },
    });
    expect(next.receipt).toMatchObject({ state: 'committed', changed: true });
    traces.push(trace);
    await stop(service);
  }, 120_000);
});
