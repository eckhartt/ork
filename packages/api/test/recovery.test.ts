import { describe, expect, it } from 'vitest';
import { parseOperationMarker } from '@ork/core';
import { inspectManagedState, reenrollValidated } from '@ork/core/managed-state';
import type { OperationName } from '@ork/core/remote';
import type { ApiService } from '../src/index.js';
import type { KillPoint } from './recoveryChild.js';
import {
  READY,
  commitCount,
  crash,
  createArgs,
  fixture,
  git,
  observe,
  receiptOf,
  recoveredFor,
  repoOf,
  retry,
  setBodyArgs,
  start,
  startReady,
  stop,
  titled,
  traces,
} from './recoveryFixture.js';

/**
 * Recover interrupted operations without duplicate or false outcomes (ticket
 * `01M44WQV74`, specification `01M44SZ5ZZ` §6, §9, §11): the real-SIGKILL
 * crash matrix.
 *
 * The service runs in a child process that SIGKILLs itself at one named
 * boundary of one write (`recoveryChild.ts`); the parent compares Git,
 * independently read SQLite and the witness before the write, after the kill
 * and after restart reconciliation. Nothing is ordered by sleeping; waiting
 * for a dead service's runners to release their locks is a bounded poll on
 * the locks themselves.
 */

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
