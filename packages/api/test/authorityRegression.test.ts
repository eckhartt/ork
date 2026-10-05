import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bodyVersion, requestDigest, validateArgs } from '@ork/core/remote';
import { GraphAuthority, GraphRefusal } from '../src/index.js';
import { READY, commitCount, fixture, headOf, once, retry, setBodyArgs, startReady, stop } from './recoveryFixture.js';

/**
 * Two GraphAuthority branches the HTTP-edits review (`1a5dfd4`) found
 * untested and assigned here: queue saturation at a small `queueLimit`, and a
 * committed snapshot that cannot be (re)loaded. Real managed store, real
 * metadata; the queue is filled by a hold at the authorization gate and the
 * load failure is a one-shot throw at the lane's load boundary — no sleeps.
 */

describe.skipIf(!READY)('a saturated write queue refuses before any reservation', () => {
  it('at queueLimit 1, a second write while one is queued is ORK_LIMIT with no journal row; the queue frees again', async () => {
    const f = await fixture();
    const { managed, authorizer, gate } = f.service;
    const authority = new GraphAuthority({ graphId: f.graphId, managed, authorizer, gate, queueLimit: 1 });
    const principal = f.service.keys.authenticate(f.writer.token);
    const write = (args: Record<string, unknown>) => {
      const valid = validateArgs('setBody', args);
      return authority.write({ principal, operation: 'setBody', args: valid, digest: requestDigest(f.graphId, 'setBody', args) });
    };
    const count = commitCount(f);
    const first = setBodyArgs(f, 'queued first');
    const held = f.control.hold('commit', 'entered', first.operationId);
    const running = write(first);
    await held.reached;

    const second = setBodyArgs(f, 'one too many');
    let refused: unknown;
    try {
      await write(second);
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(GraphRefusal);
    expect([(refused as GraphRefusal).code, (refused as GraphRefusal).details, (refused as GraphRefusal).receipt]).toEqual([
      'ORK_LIMIT',
      { limit: 'admission' },
      undefined,
    ]);
    const row = managed.metadata.read((db) => db.query('select 1 from operation_journal where operation_id = ?').get(second.operationId));
    expect(row).toBeNull();

    held.release();
    expect((await running).receipt).toMatchObject({ state: 'committed', changed: true });
    // The slot is free again: the next write is admitted and commits once.
    const third = await write(setBodyArgs(f, 'admitted again', 'queued first'));
    expect(third.receipt).toMatchObject({ state: 'committed' });
    expect(commitCount(f)).toBe(count + 2);
    await stop(f.service);
  }, 60_000);
});

describe.skipIf(!READY)('a committed snapshot that cannot be reloaded', () => {
  it('keeps answering reads from the last committed snapshot, whole, and closes writes until restart', async () => {
    const f = await fixture();
    const before = headOf(f);
    const principal = f.service.keys.authenticate(f.reader.token);
    const body = async (service = f.service) =>
      (await service.graphs.invoke(principal, f.graphId, 'body', { nodeId: f.nodeId })) as { revision?: string; result: any };
    expect((await body()).revision).toBe(before);

    // The commit lands and is finalized; only the reload after it fails.
    f.switches.outcome = (_id, o) => {
      if (o.outcome === 'committed') f.switches.beforeLoad = once(() => new Error('fixture: the snapshot reload fails'));
      return o;
    };
    const args = setBodyArgs(f);
    const answer = await retry(f.service, f, 'setBody', args);
    f.switches.outcome = null;
    const landed = headOf(f);
    expect(answer.receipt).toMatchObject({ state: 'committed', changed: true, revision: landed });

    // Reads: the previous committed revision, whole — its body and bodyVersion together.
    const read = await body();
    expect(read.revision).toBe(before);
    expect(read.result).toMatchObject({ body: 'first draft', bodyVersion: bodyVersion('first draft') });
    // Writes: closed, before any reservation.
    const next = setBodyArgs(f, 'blocked', 'second draft');
    const tried = await retry(f.service, f, 'setBody', next);
    expect([tried.code, tried.receipt]).toEqual(['ORK_RECOVERY_REQUIRED', undefined]);
    expect(f.service.managed.metadata.read((db) => db.query('select 1 from operation_journal where operation_id = ?').get(next.operationId))).toBeNull();

    await stop(f.service);
    const service = await startReady(f.roots, f.gh);
    expect(service.recovery).toEqual([]);
    const fresh = await body(service);
    expect([fresh.revision, fresh.result.body]).toEqual([landed, 'second draft']);
    expect((await retry(service, f, 'setBody', { ...next, operationId: randomUUID() })).receipt).toMatchObject({ state: 'committed' });
    await stop(service);
  }, 60_000);

  it('a first load that fails rejects the write that needed it, never unknown; the next read loads and nothing stays closed', async () => {
    const f = await fixture();
    await stop(f.service);
    let fail = true;
    const service = await startReady(f.roots, f.gh, {
      authorityFaults: {
        beforeLoad: () => {
          if (fail) {
            fail = false;
            throw new Error('fixture: the first snapshot load fails');
          }
        },
      },
    });
    const g = { ...f, service };
    const args = setBodyArgs(g);
    const tried = await retry(service, g, 'setBody', args);
    expect(tried.receipt).toMatchObject({ state: 'rejected', changed: false });
    const reader = service.keys.authenticate(f.reader.token);
    const read = (await service.graphs.invoke(reader, f.graphId, 'body', { nodeId: f.nodeId })) as { revision?: string };
    expect(read.revision).toBe(headOf(g));
    // Nothing closed: the identical request keeps its rejection, a new one commits.
    expect((await retry(service, g, 'setBody', args)).receipt?.state).toBe('rejected');
    expect((await retry(service, g, 'setBody', setBodyArgs(g))).receipt).toMatchObject({ state: 'committed' });
    await stop(service);
  }, 60_000);
});
