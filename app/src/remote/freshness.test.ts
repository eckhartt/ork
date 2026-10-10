import { describe, expect, it } from 'vitest';
import { bodyVersion, type ApplicationState, type NodeFrontmatter } from '@ork/core/types';
import { nodeVersions } from '@ork/core/remote';
import { DirectWindow } from '../data/directWindow.js';
import { selectedRepo } from '../repos/repos.js';
import { RemoteGraphBridge } from './bridge.js';
import { CONN, EPOCH, FakeNative, G1, G2, GEN, ManualTimers, SERVICE, rev, settle } from './fakeNative.js';
import { PUBLICATION_POLL_MS, RemotePlane, remoteKey } from './plane.js';
import { STREAM_RECOVERY_TIMEOUT_MS } from './stream.js';

// Regression for 01M4FJ4P88: a connected socket and a successful publication
// poll did not mean the window's graph was current. All state here is synthetic.
const ref = (graphId: string) => ({ profileId: 'htpc', serviceId: SERVICE, graphId });
const key = (graphId: string) => remoteKey(ref(graphId));

function node(n: number, body = '', title = `Node ${n}`) {
  const fm: NodeFrontmatter = { id: `01J${String(n).padStart(23, '0')}`, type: 'feature', title, status: 'todo' };
  return { fm, body, bodyVersion: bodyVersion(body), versions: nodeVersions(fm), file: `nodes/${n}.md`, derived: { blocked: false, blockers: [], superseded: false } };
}

function status(graphId: string, revision = rev(1), generation = GEN) {
  return { graphId, revision, generation, result: { acceptedRevision: revision, publication: { state: 'published', publishedRevision: revision }, recovery: { state: 'covered' } } };
}
type Status = ReturnType<typeof status>;

async function setup(graphIds = [G1], onRecovery?: () => void) {
  const heads = new Map(graphIds.map((g) => [g, status(g)]));
  let read = (graphId: string): unknown => heads.get(graphId);
  const native = new FakeNative((r) => {
    if (r.op === 'profiles') return { profiles: [{ profileId: 'htpc', serviceId: SERVICE }] };
    if (r.name === 'publicationStatus') return read(r.graphId as string);
    if (r.name === 'info') return { ...heads.get(r.graphId as string), result: { config: { edgeTypes: [], types: {} } } };
    if (r.op === 'write') throw { code: 'ORK_UNKNOWN_OUTCOME', message: 'reply lost', outcome: 'unknown' };
    return {};
  });
  const timers = new ManualTimers();
  const recoveries: Array<[string, string]> = [];
  const plane = new RemotePlane(native, new RemoteGraphBridge((r) => native.request(r)), { timers, newOperationId: () => 'op-0000000000000001', onRecovery: (p, why) => { recoveries.push([p, why]); onRecovery?.(); } });
  const loaded: string[] = [];
  const reconciled: string[] = [];
  const window = new DirectWindow({
    plane,
    readStateStrict: async () => ({ open: graphIds.map((g) => ({ kind: 'registration', id: key(g), checkout: '', displayName: g, availability: 'available' })), selected: { kind: 'registration', id: key(graphIds[0]!) }, preferences: {}, globalSeedCompleted: false }) as ApplicationState,
    readView: async () => {}, saveOpenList: () => {},
    loadDrafts: async (k) => { loaded.push(k); },
    reconcileDrafts: async (k) => { reconciled.push(k); },
  });
  await plane.start();
  await window.restore();
  await settle();
  const id = native.opened[0]!.stream;
  native.hello(id);
  const subs = new Map(native.subscriptions(id).map(([s, g]) => [g, s]));
  for (const g of graphIds) native.snapshot(id, subs.get(g)!, g, 1, rev(1), [node(1)]);
  await settle();
  return {
    native, timers, plane, window, heads, id, subs, loaded, reconciled, recoveries,
    readWith: (fn: typeof read) => { read = fn; },
    poll: async () => { timers.runDelay(PUBLICATION_POLL_MS); await settle(); },
    reconnect: async () => {
      timers.runDelay(250);
      await settle();
      const fresh = native.opened.at(-1)!.stream;
      native.hello(fresh);
      return fresh;
    },
  };
}

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('freshness of the graph, independently of publication', () => {
  it('leaves a quiet stream connected when repeated status reads confirm the same revision', async () => {
    const t = await setup();
    for (let i = 0; i < 20; i += 1) await t.poll();
    expect(t.native.opened).toHaveLength(1);
    expect(t.native.closed).toEqual([]);
    expect(t.plane.entry(key(G1))!.availability).toBe('live');
    expect(t.recoveries).toEqual([]);
    t.plane.dispose();
  });

  it('keeps the cached graph stale while offline, then recovers without resending operations', async () => {
    const t = await setup();
    t.heads.set(G1, status(G1, rev(2)));
    await t.poll();
    t.native.failOpen = { code: 'ORK_UNAVAILABLE', message: 'offline' };
    t.timers.runDelay(250);
    await settle();
    expect(t.plane.entry(key(G1))).toMatchObject({ availability: 'stale', revision: rev(1) });
    expect(t.timers.delays.at(-1)).toBe(1000);
    t.timers.runDelay(1000);
    await settle();
    const id = t.native.opened.at(-1)!.stream;
    t.native.hello(id);
    t.native.snapshot(id, t.native.subscriptions(id)[0]![0], G1, 2, rev(2), [node(1), node(2)]);
    expect(t.plane.entry(key(G1))).toMatchObject({ availability: 'live', revision: rev(2) });
    expect(t.native.requests.some((r) => r.op === 'write')).toBe(false);
    t.plane.dispose();
  });

  it('detects a silently missed create/edit, marks the cached picture stale and takes a fresh connection', async () => {
    const t = await setup();
    let changes = 0;
    t.plane.subscribe(() => { changes += 1; });
    t.heads.set(G1, status(G1, rev(2))); // committed, but its event never arrives
    await t.poll();
    expect(t.plane.entry(key(G1))).toMatchObject({ availability: 'stale', revision: rev(1) });
    expect(t.plane.entry(key(G1))!.snapshot!.nodes).toHaveLength(1);
    expect(t.native.closed).toEqual([t.id]);
    expect(changes).toBeGreaterThan(0); // status is observable by the React store
    const fresh = await t.reconnect();
    expect(fresh).not.toBe(t.id);
    expect(t.plane.entry(key(G1))!.availability).toBe('stale'); // hello is not a snapshot
    t.native.event(t.id, t.subs.get(G1)!, G1, 2, rev(1), rev(99), [node(99)]);
    expect(t.plane.entry(key(G1))!.revision).toBe(rev(1));
    t.native.snapshot(fresh, t.native.subscriptions(fresh)[0]![0], G1, 2, rev(2), [node(1, 'edited', 'Renamed'), node(2)]);
    await settle();
    expect(t.plane.entry(key(G1))).toMatchObject({ availability: 'live', revision: rev(2) });
    expect(t.plane.entry(key(G1))!.snapshot!.nodes.map((n) => n.fm.title)).toEqual(['Renamed', 'Node 2']);
    expect(t.native.requests.some((r) => r.op === 'write')).toBe(false);
    t.plane.dispose();
  });

  it('never mistakes publication/recovery lag for a stale graph', async () => {
    const t = await setup();
    t.heads.set(G1, { ...status(G1), result: { acceptedRevision: rev(1), publication: { state: 'retrying', publishedRevision: rev(0) }, recovery: { state: 'pending' } } });
    await t.poll();
    expect(t.plane.entry(key(G1))!.availability).toBe('live');
    expect(t.native.closed).toEqual([]);
    t.plane.dispose();
  });

  it('ignores a status reply when a newer event applied during the read', async () => {
    const t = await setup();
    const pending = defer<Status>();
    t.readWith(() => pending.promise);
    await t.poll();
    t.native.event(t.id, t.subs.get(G1)!, G1, 2, rev(1), rev(3));
    t.readWith(() => status(G1, rev(3)));
    pending.resolve(status(G1, rev(2)));
    await settle();
    expect(t.plane.entry(key(G1))).toMatchObject({ availability: 'live', revision: rev(3) });
    expect(t.native.closed).toEqual([]);
    t.plane.dispose();
  });

  it.each(['reopen', 'reconnect', 'profile change'] as const)('ignores replies from before %s, even at the same graph revision', async (how) => {
    const t = await setup();
    const pending = defer<Status>();
    t.readWith(() => pending.promise);
    await t.poll();
    let id = t.id;
    if (how !== 'reconnect') {
      t.plane.close(key(G1));
      t.plane.open({ ...ref(G1), profileId: how === 'profile change' ? 'replacement' : 'htpc' }, null, 'reopened');
      if (how === 'profile change') {
        await settle();
        id = t.native.opened.at(-1)!.stream;
        t.native.hello(id);
      }
    } else {
      t.plane.reconnect();
      await settle();
      id = t.native.opened.at(-1)!.stream;
      t.native.hello(id);
    }
    t.readWith(() => status(G1));
    t.native.snapshot(id, t.native.subscriptions(id).at(-1)![0], G1, 1, rev(1));
    pending.resolve(status(G1, rev(2)));
    await settle();
    expect(t.plane.entry(key(G1))).toMatchObject({ availability: 'live', revision: rev(1) });
    expect(t.native.closed).toHaveLength(how === 'reconnect' ? 1 : 0);
    t.plane.dispose();
  });

  it('recovers when the authority generation changed even if the revision did not', async () => {
    const t = await setup();
    t.heads.set(G1, status(G1, rev(1), 'new-generation'));
    await t.poll();
    expect(t.plane.entry(key(G1))!.availability).toBe('stale');
    const id = await t.reconnect();
    t.native.snapshot(id, t.native.subscriptions(id)[0]![0], G1, 1, rev(1), [], 'new-generation');
    expect(t.plane.entry(key(G1))).toMatchObject({ availability: 'live', generation: 'new-generation' });
    t.plane.dispose();
  });

  it.each(['other graph', 'missing generation', 'incoherent accepted head', 'failed read'])('does not infer freshness from %s', async (what) => {
    const t = await setup();
    t.readWith(() => {
      if (what === 'failed read') throw new Error('offline');
      const s = status(what === 'other graph' ? G2 : G1, rev(2));
      if (what === 'missing generation') return { ...s, generation: undefined };
      if (what === 'incoherent accepted head') return { ...s, result: { ...s.result, acceptedRevision: rev(3) } };
      return s;
    });
    await t.poll();
    expect(t.native.closed).toEqual([]);
    t.plane.dispose();
  });

  it('keeps a scheduled check when its queued read was already requested manually', async () => {
    const t = await setup();
    const pending = defer<Status>();
    t.readWith(() => pending.promise);
    void t.plane.refreshPublication(key(G1));
    void t.plane.refreshPublication(key(G1));
    await t.poll();
    t.readWith(() => status(G1, rev(2)));
    pending.resolve(status(G1));
    await settle();
    expect(t.native.closed).toEqual([t.id]);
    t.plane.dispose();
  });

  it('checks unselected graphs, coalesces one recovery per profile, reconciles drafts, and preserves uncertain operations', async () => {
    const t = await setup([G1, G2]);
    t.window.select(key(G2));
    await expect(t.plane.call(key(G1), 'setTitle', [node(1).fm.id, 'local edit'])).rejects.toMatchObject({ outcome: 'unknown' });
    const before = t.plane.operations();
    for (const g of [G1, G2]) t.heads.set(g, status(g, rev(2)));
    await t.poll();
    expect(t.native.closed).toEqual([t.id]);
    expect(selectedRepo(t.window.repos)!.registration).toBe(key(G2));
    const id = await t.reconnect();
    for (const [sub, graph] of t.native.subscriptions(id)) t.native.snapshot(id, sub, graph, 2, rev(2), [node(1)]);
    await settle();
    t.window.select(key(G1));
    expect(t.plane.entry(key(G1))!.revision).toBe(rev(2));
    expect(t.plane.operations()).toEqual(before);
    expect(t.native.requests.filter((r) => r.op === 'write')).toHaveLength(1);
    expect(t.loaded).toEqual([key(G1), key(G2)]);
    expect(t.reconciled.filter((k) => k === key(G1))).toHaveLength(2);
    t.plane.dispose();
  });

  it('does not automatically reopen a subscription closed for authorization', async () => {
    const t = await setup([G1, G2]);
    t.native.frame(t.id, { type: 'closed', serviceId: SERVICE, epoch: EPOCH, connectionId: CONN, subscriptionId: t.subs.get(G2), graphId: G2, reason: 'access-revoked', code: 'ORK_UNAUTHENTICATED' });
    t.heads.set(G1, status(G1, rev(2)));
    await t.poll();
    const id = await t.reconnect();
    expect(t.native.subscriptions(id).map(([, g]) => g)).toEqual([G1]);
    expect(t.plane.entry(key(G2))).toMatchObject({ availability: 'closed', code: 'ORK_UNAUTHENTICATED' });
    t.plane.dispose();
  });

  it('cannot loop on event-triggered status reads or pile up reconnects without a fresh snapshot', async () => {
    const t = await setup();
    t.heads.set(G1, status(G1, rev(50)));
    // These ordinary reads are not freshness probes, including the read caused
    // by every snapshot/event. Only the scheduled poll can abandon a stream.
    for (let i = 0; i < 10; i += 1) await t.plane.refreshPublication(key(G1));
    expect(t.native.closed).toEqual([]);
    await t.poll();
    const id = await t.reconnect();
    for (let i = 0; i < 10; i += 1) await t.poll();
    expect(t.native.opened).toHaveLength(2);
    expect(t.native.closed).toEqual([t.id]);
    t.native.snapshot(id, t.native.subscriptions(id)[0]![0], G1, 1, rev(1));
    await settle();
    expect(t.native.closed).toEqual([t.id]);
    await t.poll();
    expect(t.native.closed).toEqual([t.id, id]);
    t.plane.dispose();
  });

  it('ignores a pending freshness reply after disposal', async () => {
    const t = await setup();
    const pending = defer<Status>();
    t.readWith(() => pending.promise);
    await t.poll();
    t.plane.dispose();
    pending.resolve(status(G1, rev(2)));
    await settle();
    expect(t.timers.pending).toBe(0);
    expect(t.native.closed).toEqual([t.id]);
  });

  it('recovers even if diagnostics fail', async () => {
    const t = await setup([G1], () => { throw new Error('diagnostic sink failed'); });
    t.heads.set(G1, status(G1, rev(2)));
    await t.poll();
    expect(t.native.closed).toEqual([t.id]);
    const id = await t.reconnect();
    expect(() => t.timers.runDelay(STREAM_RECOVERY_TIMEOUT_MS)).not.toThrow();
    expect(t.native.closed).toEqual([t.id, id]);
    t.plane.dispose();
  });

  it('bounds a recovery whose hello arrives but snapshots never do, then resets the deadline once all graphs recover', async () => {
    const t = await setup([G1, G2]);
    t.heads.set(G1, status(G1, rev(2)));
    await t.poll();
    let id = await t.reconnect();
    for (const delay of [1000, 2000, 5000]) {
      t.timers.runDelay(STREAM_RECOVERY_TIMEOUT_MS);
      expect(t.native.closed.at(-1)).toBe(id);
      expect(t.timers.delays.at(-1)).toBe(delay); // hello alone never resets the ladder
      t.timers.runDelay(delay);
      await settle();
      id = t.native.opened.at(-1)!.stream;
      t.native.hello(id);
    }
    const subs = t.native.subscriptions(id);
    t.native.snapshot(id, subs[0]![0], G1, 2, rev(2));
    t.native.snapshot(id, subs[1]![0], G2, 1, rev(1));
    const count = t.native.closed.length;
    t.timers.runDelay(STREAM_RECOVERY_TIMEOUT_MS);
    expect(t.native.closed).toHaveLength(count);
    expect(t.recoveries).toEqual([
      ['htpc', 'accepted-revision-mismatch'],
      ...Array.from({ length: 3 }, () => ['htpc', 'snapshot-timeout']),
    ]);
    t.plane.dispose();
  });

  it('recovers a realistic 1,550-node, >8 MB snapshot through JSON framing and continues with subsequent events', async () => {
    const t = await setup();
    const nodes = Array.from({ length: 1550 }, (_, i) => node(i + 1, 'Synthetic graph body. '.repeat(270)));
    expect(JSON.stringify(nodes).length).toBeGreaterThan(8_000_000);
    t.native.event(t.id, t.subs.get(G1)!, G1, 2, rev(1), rev(2), nodes);
    t.heads.set(G1, status(G1, rev(3)));
    await settle();
    await t.poll();
    const id = await t.reconnect();
    const sub = t.native.subscriptions(id)[0]![0];
    const changed = [...nodes];
    changed[500] = node(501, 'external body edit', 'External rename');
    changed.push(node(1551));
    t.native.snapshot(id, sub, G1, 3, rev(3), changed);
    t.heads.set(G1, status(G1, rev(4)));
    t.native.event(id, sub, G1, 4, rev(3), rev(4), [...changed, node(1552)]);
    await settle();
    const entry = t.plane.entry(key(G1))!;
    expect(entry).toMatchObject({ availability: 'live', revision: rev(4) });
    expect(entry.snapshot!.nodes).toHaveLength(1552);
    expect(entry.snapshot!.nodes[500]).toMatchObject({ body: 'external body edit', fm: { title: 'External rename' } });
    t.plane.dispose();
  });
});
