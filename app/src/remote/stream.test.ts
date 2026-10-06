import { describe, expect, it } from 'vitest';
import type { StreamGraphState } from '@ork/core/remote';
import { CONN, EPOCH, FakeNative, G1, G2, ManualTimers, rev, settle } from './fakeNative.js';
import { ProfileStream, STREAM_RETRY_LADDER, type StreamStatus } from './stream.js';

/**
 * The reader's half of the stream (`01M44WRMWZ`; specification `01M44SZ5ZZ`
 * §7): one connection at a time, the shared consumer rules on every frame,
 * nothing applied from an abandoned connection, gaps and resets resubscribe
 * for a full snapshot, and lost access stops rather than retries.
 */

function setup() {
  const native = new FakeNative();
  const timers = new ManualTimers();
  const states: Array<[string, StreamGraphState]> = [];
  const stale: Array<[string, string]> = [];
  const closed: Array<[string, string, string | null]> = [];
  const statuses: StreamStatus[] = [];
  const stream = new ProfileStream(
    'htpc',
    native,
    {
      onState: (g, s) => states.push([g, { ...s }]),
      onStale: (g, why) => stale.push([g, why]),
      onClosed: (g, why, code) => closed.push([g, why, code]),
      onStatus: (s) => statuses.push(s),
    },
    timers,
  );
  void native.onStreamLine((id, line) => stream.handleLine(id, line));
  return { native, timers, stream, states, stale, closed, statuses };
}

async function live(t: ReturnType<typeof setup>, ...graphs: string[]): Promise<number> {
  for (const g of graphs) t.stream.follow(g);
  await settle();
  const id = t.native.opened.at(-1)!.stream;
  t.native.hello(id);
  return id;
}

describe('a connection and its subscriptions', () => {
  it('opens one connection, subscribes after hello, and applies the snapshot then the chain', async () => {
    const t = setup();
    const id = await live(t, G1, G2);
    expect(t.native.opened).toHaveLength(1);
    expect(t.native.subscriptions(id).map(([, g]) => g)).toEqual([G1, G2]);
    const s1 = t.native.subscriptions(id)[0]![0];
    t.native.snapshot(id, s1, G1, 4, rev(1));
    t.native.event(id, s1, G1, 5, rev(1), rev(2));
    expect(t.states.map(([g, s]) => [g, s.sequence, s.revision])).toEqual([
      [G1, 4, rev(1)],
      [G1, 5, rev(2)],
    ]);
    expect(t.statuses.at(-1)).toEqual({ state: 'live' });
  });

  it('a gap, a duplicate or a revision mismatch discards and resubscribes for a full snapshot', async () => {
    const t = setup();
    const id = await live(t, G1);
    const s1 = t.native.subscriptions(id)[0]![0];
    t.native.snapshot(id, s1, G1, 1, rev(1));
    t.native.event(id, s1, G1, 3, rev(1), rev(3)); // gap
    expect(t.stale).toEqual([[G1, 'sequence gap']]);
    const subs = t.native.subscriptions(id);
    expect(subs).toHaveLength(2);
    const s2 = subs[1]![0];
    // Anything still arriving for the discarded subscription is ignored.
    t.native.event(id, s1, G1, 2, rev(1), rev(2));
    expect(t.states).toHaveLength(1);
    t.native.snapshot(id, s2, G1, 3, rev(3));
    t.native.event(id, s2, G1, 4, rev(9), rev(4)); // previous revision mismatch
    expect(t.stale.at(-1)).toEqual([G1, 'previous revision mismatch']);
    expect(t.states.map(([, s]) => s.revision)).toEqual([rev(1), rev(3)]);
  });

  it('a reset frame resubscribes; a closed one is reported and not resumed until Reconnect', async () => {
    const t = setup();
    const id = await live(t, G1, G2);
    const [s1, s2] = t.native.subscriptions(id).map(([s]) => s) as [string, string];
    t.native.snapshot(id, s1, G1, 1, rev(1));
    t.native.frame(id, { type: 'reset', serviceId: 'svc_0123456789abcdef', epoch: EPOCH, connectionId: CONN, subscriptionId: s1, graphId: G1, reason: 'overflow' });
    expect(t.stale).toEqual([[G1, 'reset: overflow']]);
    expect(t.native.subscriptions(id)).toHaveLength(3);
    t.native.frame(id, { type: 'closed', serviceId: 'svc_0123456789abcdef', epoch: EPOCH, connectionId: CONN, subscriptionId: s2, graphId: G2, reason: 'access-revoked', code: 'ORK_UNAUTHENTICATED' });
    expect(t.closed).toEqual([[G2, 'access-revoked', 'ORK_UNAUTHENTICATED']]);
    expect(t.native.subscriptions(id)).toHaveLength(3); // no automatic resubscription
    t.stream.reconnect();
    await settle();
    const again = t.native.opened.at(-1)!.stream;
    expect(t.native.closed).toContain(id);
    t.native.hello(again);
    expect(t.native.subscriptions(again).map(([, g]) => g).sort()).toEqual([G1, G2].sort());
  });

  it('lines of an abandoned connection never apply, even with matching subscription IDs', async () => {
    const t = setup();
    const id = await live(t, G1);
    const s1 = t.native.subscriptions(id)[0]![0];
    t.stream.reconnect();
    await settle();
    const next = t.native.opened.at(-1)!.stream;
    t.native.hello(next);
    // The old connection, late: same subscription ID text, same graph.
    t.native.snapshot(id, s1, G1, 9, rev(9));
    expect(t.states).toEqual([]);
    const n1 = t.native.subscriptions(next)[0]![0];
    t.native.snapshot(next, n1, G1, 1, rev(1));
    expect(t.states.map(([, s]) => s.revision)).toEqual([rev(1)]);
  });

  it("lines that arrive before the chassis answers with the stream's number are kept, not lost", async () => {
    const t = setup();
    t.native.holdOpen = true;
    t.stream.follow(G1);
    await settle();
    const id = t.native.upcoming - 1;
    t.native.hello(id);
    t.native.releaseOpens();
    await settle();
    expect(t.native.subscriptions(id).map(([, g]) => g)).toEqual([G1]);
  });

  it('an epoch change on one connection reconnects', async () => {
    const t = setup();
    const id = await live(t, G1);
    const s1 = t.native.subscriptions(id)[0]![0];
    t.native.frame(id, { type: 'snapshot', serviceId: 'svc_0123456789abcdef', epoch: 'f'.repeat(32), connectionId: CONN, subscriptionId: s1, graphId: G1, generation: 'g', sequence: 1, revision: rev(1), snapshot: { nodes: [], problems: [] } });
    await settle();
    expect(t.native.closed).toContain(id);
    expect(t.native.opened).toHaveLength(2);
  });

  it('a generation change in the chain is a resubscription, not a continuation', async () => {
    const t = setup();
    const id = await live(t, G1);
    const s1 = t.native.subscriptions(id)[0]![0];
    t.native.snapshot(id, s1, G1, 1, rev(1));
    t.native.event(id, s1, G1, 2, rev(1), rev(2), [], 'gen-two');
    expect(t.stale).toEqual([[G1, 'generation changed']]);
    expect(t.states).toHaveLength(1);
  });
});

describe('when the connection ends', () => {
  it('retries on the ladder while the window wants graphs', async () => {
    const t = setup();
    let id = await live(t, G1);
    for (let i = 0; i < STREAM_RETRY_LADDER.length + 1; i += 1) {
      t.native.end(id, { code: 'ORK_UNAVAILABLE', message: 'network' });
      expect(t.statuses.at(-1)).toMatchObject({ state: 'offline', retrying: true });
      t.timers.runAll();
      await settle();
      id = t.native.opened.at(-1)!.stream;
    }
    expect(t.timers.delays).toEqual([250, 1000, 2000, 5000, 5000]);
    expect(t.stale.every(([g]) => g === G1)).toBe(true);
  });

  it.each(['ORK_UNAUTHENTICATED', 'ORK_CREDENTIAL_UNAVAILABLE', 'ORK_SERVICE_MISMATCH'])(
    'stops for %s until an explicit Reconnect',
    async (code) => {
      const t = setup();
      const id = await live(t, G1);
      t.native.end(id, { code, message: 'no' });
      expect(t.statuses.at(-1)).toMatchObject({ state: 'offline', retrying: false, code });
      expect(t.timers.pending).toBe(0);
      t.stream.follow(G2); // wanting more does not restart a stopped connection
      await settle();
      expect(t.native.opened).toHaveLength(1);
      t.stream.reconnect();
      await settle();
      expect(t.native.opened).toHaveLength(2);
    },
  );

  it('a stream the chassis could not open is offline with its reason', async () => {
    const t = setup();
    t.native.failOpen = { code: 'ORK_NO_BUN', message: 'no bun' };
    t.stream.follow(G1);
    await settle();
    expect(t.statuses.at(-1)).toEqual({ state: 'offline', reason: 'no bun', code: 'ORK_NO_BUN', retrying: false });
  });

  it('unfollowing stops applying at once and tells the service', async () => {
    const t = setup();
    const id = await live(t, G1);
    const s1 = t.native.subscriptions(id)[0]![0];
    t.native.snapshot(id, s1, G1, 1, rev(1));
    t.stream.unfollow(G1);
    t.native.event(id, s1, G1, 2, rev(1), rev(2));
    expect(t.states).toHaveLength(1);
    expect(t.native.sent.at(-1)!.frame).toEqual({ type: 'unsubscribe', subscriptionId: s1 });
  });
});
