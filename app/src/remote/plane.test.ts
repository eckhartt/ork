import { describe, expect, it } from 'vitest';
import { nodeVersions } from '@ork/core/remote';
import { bodyVersion, type NodeFrontmatter } from '@ork/core/types';
import { RemoteGraphBridge } from './bridge.js';
import { FakeNative, G1, G2, GEN, ManualTimers, SERVICE, rev, settle } from './fakeNative.js';
import { RemotePlane, remoteKey } from './plane.js';

/**
 * The window's migrated graphs (`01M44WRMWZ`): identity is service and graph,
 * so identical node IDs in two graphs never cross; configuration is accepted
 * only for the exact revision on screen; a reply for a closed graph is not
 * applied; an uncertain write stays visible under its ID until its receipt.
 */

const NODE = '01J0000000000000000000000N'; // the same node ID in both graphs

function node(title: string) {
  const fm = { id: NODE, type: 'feature', title, status: 'todo' } as NodeFrontmatter;
  return { fm, body: '', bodyVersion: bodyVersion(''), file: 'nodes/x.md', derived: {}, versions: nodeVersions(fm) };
}

type Answer = (request: Record<string, unknown>) => unknown;

function setup(answer: Answer = () => ({})) {
  let handler = answer;
  const native = new FakeNative((r) => handler(r));
  let n = 0;
  const plane = new RemotePlane(native, new RemoteGraphBridge((r) => native.request(r)), {
    timers: new ManualTimers(),
    newOperationId: () => `op-${String((n += 1)).padStart(16, '0')}`,
  });
  return { native, plane, answer: (next: Answer) => (handler = next) };
}

const ref = (graphId: string) => ({ profileId: 'htpc', serviceId: SERVICE, graphId });

async function openTwo(t: ReturnType<typeof setup>) {
  await t.plane.start();
  const k1 = t.plane.open(ref(G1), '/work/a', 'a');
  const k2 = t.plane.open(ref(G2), null, 'b');
  await settle();
  const id = t.native.opened[0]!.stream;
  t.native.hello(id);
  const subs = new Map(t.native.subscriptions(id).map(([s, g]) => [g, s]));
  t.native.snapshot(id, subs.get(G1)!, G1, 1, rev(1), [node('in graph one')]);
  t.native.snapshot(id, subs.get(G2)!, G2, 1, rev(2), [node('in graph two')]);
  await settle();
  return { k1, k2, id, subs };
}

describe('two graphs in one window', () => {
  it('keep their own pictures, even with the same node ID', async () => {
    const t = setup(() => ({ result: { config: { edgeTypes: [], types: {} } }, graphId: G1, generation: GEN, revision: rev(1) }));
    const { k1, k2 } = await openTwo(t);
    expect(k1).toBe(remoteKey(ref(G1)));
    expect(t.plane.entry(k1)!.snapshot!.nodes[0]!.fm.title).toBe('in graph one');
    expect(t.plane.entry(k2)!.snapshot!.nodes[0]!.fm.title).toBe('in graph two');
    expect(t.native.opened).toHaveLength(1); // one connection per profile
  });

  it("a write goes to the graph it was made in, with that graph's versions", async () => {
    const t = setup(() => ({ result: {}, graphId: G1, generation: GEN, revision: rev(1) }));
    const { k2 } = await openTwo(t);
    t.answer((r) =>
      r.op === 'write'
        ? {
            result: { node: node('renamed') },
            receipt: { operationId: (r.args as { operationId: string }).operationId, graphId: G2, generation: GEN, state: 'committed', changed: true, affectedIds: [NODE], revision: rev(3) },
            graphId: G2,
          }
        : {},
    );
    await t.plane.call(k2, 'setTitle', [NODE, 'renamed']);
    const write = t.native.requests.find((r) => r.op === 'write')!;
    expect(write.graphId).toBe(G2);
    expect((write.args as Record<string, unknown>).expectVersion).toBe(node('in graph two').versions.title);
    expect(t.plane.operations()).toMatchObject([{ state: 'committed', key: k2 }]);
  });

  it('configuration is accepted only for exactly the revision on screen', async () => {
    const t = setup();
    let answer = { revision: rev(1), edgeTypes: ['first'] };
    t.answer((r) =>
      r.op === 'read' && r.name === 'info'
        ? { result: { config: { edgeTypes: r.graphId === G1 ? answer.edgeTypes : ['other'], types: {} } }, graphId: r.graphId, generation: GEN, revision: r.graphId === G1 ? answer.revision : rev(2) }
        : {},
    );
    const { k1, id, subs } = await openTwo(t);
    expect(t.plane.entry(k1)!.info?.config.edgeTypes).toEqual(['first']);
    // The graph moves to rev(5), but the info read still answers for rev(1): not applied.
    answer = { revision: rev(1), edgeTypes: ['answer-for-an-older-revision'] };
    t.native.event(id, subs.get(G1)!, G1, 2, rev(1), rev(5), [node('moved')]);
    await settle();
    expect(t.plane.entry(k1)!.revision).toBe(rev(5));
    expect(t.plane.entry(k1)!.info?.config.edgeTypes).toEqual(['first']);
    // The next revision, answered for exactly that revision, is applied.
    answer = { revision: rev(6), edgeTypes: ['current'] };
    t.native.event(id, subs.get(G1)!, G1, 3, rev(5), rev(6), [node('moved again')]);
    await settle();
    expect(t.plane.entry(k1)!.info?.config.edgeTypes).toEqual(['current']);
  });

  it('a reply for a graph closed meanwhile is not applied, and its write stays tracked', async () => {
    const t = setup(() => ({}));
    const { k1 } = await openTwo(t);
    let release!: () => void;
    t.answer((r) =>
      r.op === 'write'
        ? new Promise((resolve) => {
            release = () =>
              resolve({
                result: { node: node('x') },
                receipt: { operationId: (r.args as { operationId: string }).operationId, graphId: G1, generation: GEN, state: 'committed', changed: true, affectedIds: [], revision: rev(9) },
                graphId: G1,
              });
          })
        : {},
    );
    const call = t.plane.call(k1, 'setTitle', [NODE, 'x']);
    await settle();
    t.plane.close(k1);
    t.plane.open(ref(G1), '/work/a', 'a'); // reopened: a new incarnation
    release();
    await expect(call).rejects.toMatchObject({ code: 'ORK_STALE_GENERATION' });
    expect(t.plane.operations()[0]).toMatchObject({ operationId: 'op-0000000000000001', state: 'committed' });
  });

  it('an uncertain write is kept under its ID, and Check asks for its receipt — never resends', async () => {
    const t = setup(() => ({}));
    const { k1 } = await openTwo(t);
    t.answer((r) => {
      if (r.op === 'write') throw { code: 'ORK_UNKNOWN_OUTCOME', message: 'lost', outcome: 'unknown', operationId: (r.args as { operationId: string }).operationId };
      if (r.op === 'status') return { result: { receipt: { operationId: r.operationId, graphId: G1, generation: GEN, state: 'committed', changed: true, affectedIds: [], revision: rev(7) } }, graphId: G1 };
      return {};
    });
    await expect(t.plane.call(k1, 'setStatus', [NODE, 'active'])).rejects.toMatchObject({ outcome: 'unknown' });
    expect(t.plane.operations()).toMatchObject([{ operationId: 'op-0000000000000001', state: 'unknown' }]);
    t.plane.dismissOperation('op-0000000000000001'); // an uncertain one cannot be dismissed
    expect(t.plane.operations()).toHaveLength(1);
    await t.plane.checkOperation('op-0000000000000001');
    expect(t.plane.operations()[0]).toMatchObject({ state: 'committed' });
    expect(t.native.requests.filter((r) => r.op === 'write')).toHaveLength(1);
    expect(t.native.requests.find((r) => r.op === 'status')).toMatchObject({ operationId: 'op-0000000000000001', graphId: G1 });
  });

  it('a closed subscription marks only its graph unavailable, and the last picture stays as it was', async () => {
    const t = setup(() => ({}));
    const { k1, k2, id, subs } = await openTwo(t);
    t.native.frame(id, { type: 'closed', serviceId: SERVICE, epoch: 'e'.repeat(32), connectionId: 'c'.repeat(32), subscriptionId: subs.get(G2), graphId: G2, reason: 'graph-suspended', code: 'ORK_GRAPH_SUSPENDED' });
    expect(t.plane.entry(k2)).toMatchObject({ availability: 'closed', code: 'ORK_GRAPH_SUSPENDED' });
    expect(t.plane.entry(k2)!.snapshot!.nodes).toHaveLength(1);
    expect(t.plane.entry(k1)!.availability).toBe('live');
    t.native.end(id, { code: 'ORK_UNAVAILABLE', message: 'network' });
    expect(t.plane.entry(k1)).toMatchObject({ availability: 'stale', reason: 'network' });
    expect(t.plane.entry(k2)!.availability).toBe('closed'); // still closed, not merely stale
  });

  it('publication facts are kept as three separate facts', async () => {
    const t = setup(() => ({}));
    const { k1 } = await openTwo(t);
    t.answer((r) =>
      r.op === 'write'
        ? {
            result: { acceptedRevision: rev(1), publication: { state: 'retrying', reason: 'github unreachable' }, recovery: { state: 'pending' } },
            receipt: { operationId: (r.args as { operationId: string }).operationId, graphId: G1, generation: GEN, state: 'committed', changed: false, affectedIds: [], revision: rev(1) },
            graphId: G1,
          }
        : {},
    );
    await t.plane.requestPublication(k1);
    expect(t.plane.publication(k1)).toMatchObject({ acceptedRevision: rev(1), publication: { state: 'retrying' }, recovery: { state: 'pending' }, error: null });
  });
});
