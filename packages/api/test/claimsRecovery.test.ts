import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseOperationMarker } from '@ork/core';
import type { OperationName } from '@ork/core/remote';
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
  startReady,
  stop,
  type Fixture,
} from './recoveryFixture.js';

/**
 * Lost claim and close-out answers across a real SIGKILL and restart (ticket
 * `01M44WR77D`, specification `01M44SZ5ZZ` §6): the shared receipt-recovery
 * machinery, applied to the new operations.
 *
 * The service runs in a child that SIGKILLs itself at one named boundary of
 * one write (`recoveryChild.ts`). After restart the receipt is reconstructed
 * from the commit marker, the claim's token is read back from the committed
 * node — it is graph data, not a credential the service had to remember —
 * and the identical request answers with it. Nothing is replayed, and a
 * fresh ID never acquires a second claim. Disposable homes only.
 */

const SUMMARY = '## What changed\n- A crash-tested fixture close-out that says what changed.';

async function claimed(f: Fixture, owner = 'holder'): Promise<{ token: string }> {
  const answer = await f.service.graphs.invoke(f.service.keys.authenticate(f.writer.token), f.graphId, 'claim', {
    expectGeneration: f.generation,
    operationId: randomUUID(),
    nodeId: f.nodeId,
    owner,
  });
  return { token: (answer.result as { token: string }).token };
}

const claimOf = async (service: Fixture['service'], f: Fixture) =>
  (await service.graphs.invoke(service.keys.authenticate(f.reader.token), f.graphId, 'claimInfo', { nodeId: f.nodeId })).result as {
    claim: { owner: string; token: string | null } | null;
  };

describe.skipIf(!READY)('lost claim and close-out answers across a real SIGKILL', () => {
  it('a claim committed but not finalized is recovered from its marker, with its original token', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), nodeId: f.nodeId, owner: 'worker' };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'after-store-outcome', 'claim', args);
    expect(child.signal, child.stdout + child.stderr).toBe('SIGKILL');
    const killed = observe(f, args.operationId);
    expect(killed.commits).toBe(before.commits + 1);
    expect(killed.accepted).toBe(before.accepted);
    expect(parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', killed.branchHead))).toMatchObject({
      operationId: args.operationId,
      operation: 'claim',
      affectedIds: [f.nodeId],
    });

    const service = await startReady(f.roots, f.gh);
    expect(recoveredFor(service, args.operationId)).toMatchObject({ outcome: 'committed', revision: killed.branchHead });
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'committed', changed: true, revision: killed.branchHead });
    // The token the client never saw: inspection and the identical retry both answer with it.
    const info = await claimOf(service, f);
    expect(info.claim?.owner).toBe('worker');
    const token = info.claim!.token!;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const after = observe(f, args.operationId);
    expect(JSON.parse(after.journal!.result as string)).toMatchObject({ nodeId: f.nodeId, owner: 'worker', token });
    const again = await service.graphs.invoke(service.keys.authenticate(f.writer.token), f.graphId, 'claim', args);
    expect(again.result).toMatchObject({ owner: 'worker', token });
    expect(again.receipt).toEqual(receiptOf(service, f, args.operationId));
    // A fresh ID is a second acquisition: it conflicts with the recovered claim and writes nothing.
    const fresh = await retry(service, f, 'claim', { ...args, operationId: randomUUID() });
    expect(fresh.code).toBe('ORK_CLAIM_CONFLICT');
    expect(commitCount(f)).toBe(killed.commits);
  });

  it('a claim killed before its commit is rejected as interrupted, and the node stays unclaimed', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), nodeId: f.nodeId, owner: 'worker' };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'before-git-commit', 'claim', args);
    expect(child.signal).toBe('SIGKILL');
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_INTERRUPTED' });
    expect((await claimOf(service, f)).claim).toBeNull();
    expect(commitCount(f)).toBe(before.commits);
    // The identical retry answers the same rejection rather than acquiring.
    expect((await retry(service, f, 'claim', args)).receipt).toMatchObject({ state: 'rejected', errorCode: 'ORK_INTERRUPTED' });
    expect(commitCount(f)).toBe(before.commits);
  });

  it.each<[KillPoint, string]>([
    ['after-store-outcome', 'recovered'],
    ['finalize:after-sqlite-commit', 'finalized'],
  ])('a release killed at %s keeps one outcome: the claim is gone exactly once', async (point) => {
    const f = await fixture();
    const { token } = await claimed(f);
    const args = { expectGeneration: f.generation, operationId: randomUUID(), nodeId: f.nodeId, token };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, point, 'release', args);
    expect(child.signal).toBe('SIGKILL');
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'committed', changed: true });
    expect((await claimOf(service, f)).claim).toBeNull();
    const again = await retry(service, f, 'release' as OperationName, args);
    expect(again.receipt).toEqual(receiptOf(service, f, args.operationId));
    expect(commitCount(f)).toBe(before.commits + 1);
  });

  it('a close-out committed but not finalized is recovered under its reserved ID; the retry is the same record', async () => {
    const f = await fixture();
    const args = { expectGeneration: f.generation, operationId: randomUUID(), parentId: f.nodeId, markdown: SUMMARY };
    await stop(f.service);
    const before = observe(f, args.operationId);
    const child = await crash(f, 'after-store-outcome', 'closeout', args);
    expect(child.signal).toBe('SIGKILL');
    const killed = observe(f, args.operationId);
    const reserved = killed.journal!.reserved_node_id as string;
    expect(reserved).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', killed.branchHead))).toMatchObject({
      operation: 'closeout',
      affectedIds: [reserved],
      reservedIds: [reserved],
    });
    const service = await startReady(f.roots, f.gh);
    expect(recoveredFor(service, args.operationId)).toMatchObject({ outcome: 'committed' });
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'committed', affectedIds: [reserved] });
    const again = await service.graphs.invoke(service.keys.authenticate(f.writer.token), f.graphId, 'closeout', args);
    expect(again.result).toMatchObject({ nodeId: reserved, type: 'session', status: 'closed', parentId: f.nodeId });
    const snapshot = await service.graphs.authority(f.graphId).snapshot();
    expect(snapshot.graph.all().filter((node) => node.fm.type === 'session')).toHaveLength(1);
    expect(commitCount(f)).toBe(before.commits + 1);
  });
});
