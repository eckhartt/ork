import { describe, expect, it } from 'vitest';
import { OrkError } from '@ork/core/types';
import { STREAM_BUFFER_EVENTS, parseServerFrame, type ServerFrame } from '@ork/core/remote';
import {
  AuthorizationGate,
  StreamHub,
  StreamTickets,
  type Authorizer,
  type CommittedEvent,
  type CommittedSnapshot,
  type GraphEventListener,
  type Principal,
  type StreamSocket,
  type StreamSource,
  type SubscriptionBoundary,
} from '../src/index.js';

/**
 * The stream hub and its tickets in isolation (specification `01M44SZ5ZZ`
 * §3, §7): a fake graph source standing in for the lane, a fake socket
 * standing in for Bun's, and the real authorization gate. The real-service,
 * real-socket proofs are `subscriptions.test.ts`; these pin the bounds and
 * orderings exactly, at the specification's own numbers.
 */

const GRAPH = '01J0000000000000000000000A';
const OTHER = '01J0000000000000000000000B';
const EPOCH = 'a'.repeat(32);
const rev = (n: number): string => n.toString(16).padStart(40, '0');
const snapshotAt = (n: number): CommittedSnapshot => Object.freeze({ revision: rev(n), graph: null as never });

const principal = (credentialId = 'cred-1', actorId = 'actor-1'): Principal =>
  ({ actorId, credentialId, label: 'fixture', tier: 'read' }) as unknown as Principal;

/** An authorizer whose answers a test sets: denied credentials and unavailable graphs. */
class FakeAuthorizer {
  readonly deniedCredentials = new Set<string>();
  readonly suspendedGraphs = new Set<string>();
  recheck(p: Principal, _need: string, graphId?: string): void {
    if (this.deniedCredentials.has(p.credentialId)) throw new OrkError('revoked', 'ORK_UNAUTHENTICATED');
    if (graphId !== undefined && this.suspendedGraphs.has(graphId)) throw new OrkError('suspended', 'ORK_GRAPH_SUSPENDED');
  }
}

/** One graph lane's stream half: a sequence, listeners and committed snapshots. */
class FakeSource implements StreamSource {
  sequence = 0;
  revision = 0;
  generation = 'gen-1';
  readonly listeners = new Map<string, Set<GraphEventListener>>();
  renders = 0;
  renderFails = false;

  async subscribe(graphId: string, listener: GraphEventListener): Promise<SubscriptionBoundary> {
    const set = this.listeners.get(graphId) ?? new Set();
    this.listeners.set(graphId, set);
    set.add(listener);
    return { generation: this.generation, sequence: this.sequence, snapshot: snapshotAt(this.revision), unsubscribe: () => set.delete(listener) };
  }

  async renderSnapshot(_graphId: string, snapshot: CommittedSnapshot): Promise<unknown> {
    this.renders += 1;
    if (this.renderFails) throw new Error('render failed');
    return { nodes: [{ revision: snapshot.revision }], problems: [] };
  }

  commit(graphId = GRAPH): CommittedEvent {
    this.sequence += 1;
    this.revision += 1;
    const event = { generation: this.generation, sequence: this.sequence, previousRevision: rev(this.revision - 1), revision: rev(this.revision), snapshot: snapshotAt(this.revision) };
    for (const l of [...(this.listeners.get(graphId) ?? [])]) l.committed(event);
    return event;
  }

  count(graphId = GRAPH): number {
    return this.listeners.get(graphId)?.size ?? 0;
  }
}

class FakeSocket implements StreamSocket {
  readonly frames: ServerFrame[] = [];
  closed: { code?: number; reason?: string } | null = null;
  backpressure = false;
  send(text: string): number {
    if (this.closed !== null) return 0;
    this.frames.push(parseServerFrame(JSON.parse(text), 'strict'));
    return this.backpressure ? -1 : text.length;
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
  of(type: ServerFrame['type']): ServerFrame[] {
    return this.frames.filter((f) => f.type === type);
  }
}

/** A hold on delivery, released by hand. */
function deliveryHold() {
  let open: () => void = () => {};
  let gate: Promise<void> | null = null;
  return {
    close() {
      gate = new Promise<void>((r) => (open = r));
    },
    release() {
      open();
      gate = null;
    },
    hook: async () => {
      if (gate !== null) await gate;
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function rig(options: { bufferEvents?: number } = {}) {
  const authorizer = new FakeAuthorizer();
  const source = new FakeSource();
  const gate = new AuthorizationGate();
  const hold = deliveryHold();
  const tickets = new StreamTickets({ epoch: EPOCH, authorizer: authorizer as unknown as Authorizer });
  const log: unknown[] = [];
  const hub = new StreamHub({
    serviceId: 'svc_0123456789abcdef',
    epoch: EPOCH,
    authorizer: authorizer as unknown as Authorizer,
    gate,
    source,
    tickets,
    faults: { beforeDeliver: hold.hook },
    log: (r) => log.push(r),
    ...options,
  });
  const socket = new FakeSocket();
  const connection = hub.connect(principal(), socket);
  const subscribe = async (subscriptionId = 's1', graphId = GRAPH) => {
    await connection.receive(JSON.stringify({ type: 'subscribe', subscriptionId, graphId }));
    await settle();
  };
  return { authorizer, source, gate, hold, tickets, hub, socket, connection, subscribe, log };
}

describe('stream hub', () => {
  it('opens with hello, sends the boundary snapshot first and then each committed event in order', async () => {
    const r = rig();
    r.source.commit(); // before the subscription: in the snapshot, never an event
    await r.subscribe();
    r.source.commit();
    r.source.commit();
    await settle();
    expect(r.socket.frames.map((f) => [f.type, (f as { sequence?: number }).sequence])).toEqual([
      ['hello', undefined],
      ['snapshot', 1],
      ['event', 2],
      ['event', 3],
    ]);
    const [, snap, e2, e3] = r.socket.frames as Array<Record<string, unknown>>;
    expect(snap).toMatchObject({ revision: rev(1), generation: 'gen-1', connectionId: r.connection.id, subscriptionId: 's1', graphId: GRAPH, epoch: EPOCH });
    expect(e2).toMatchObject({ previousRevision: rev(1), revision: rev(2) });
    expect(e3).toMatchObject({ previousRevision: rev(2), revision: rev(3) });
    // One render per committed snapshot, however many subscribers.
    expect(r.source.renders).toBe(3);
  });

  it(`overflows after ${STREAM_BUFFER_EVENTS} queued events: purges, resets once and terminates the subscription`, async () => {
    const r = rig();
    await r.subscribe();
    r.hold.close();
    for (let i = 0; i < STREAM_BUFFER_EVENTS; i += 1) r.source.commit();
    await settle();
    expect(r.connection.subscriptions.get('s1')?.queuedEvents).toBe(STREAM_BUFFER_EVENTS);
    r.source.commit(); // the 65th
    await settle();
    expect(r.connection.subscriptions.has('s1')).toBe(false);
    expect(r.source.count()).toBe(0);
    r.hold.release();
    await settle();
    // Nothing of the purged buffer is delivered; the reset is the subscription's last frame.
    expect(r.socket.frames.map((f) => f.type)).toEqual(['hello', 'snapshot', 'reset']);
    expect(r.socket.of('reset')[0]).toMatchObject({ reason: 'overflow', subscriptionId: 's1' });
    r.source.commit();
    await settle();
    expect(r.socket.frames).toHaveLength(3);
    // A resubscription is a fresh snapshot at the head, never a replay.
    await r.subscribe('s2');
    expect(r.socket.frames.at(-1)).toMatchObject({ type: 'snapshot', subscriptionId: 's2', sequence: STREAM_BUFFER_EVENTS + 2 });
  });

  it('a revocation heard in the gate purges queued payloads, closes every subscription and the connection, and drops tickets', async () => {
    const r = rig();
    const ticket = r.tickets.mint(principal(), 'https://app.example');
    await r.subscribe('s1', GRAPH);
    await r.subscribe('s2', OTHER);
    r.hold.close();
    r.source.commit(GRAPH);
    await settle();
    await r.gate.revoke(
      'k',
      () => r.authorizer.deniedCredentials.add('cred-1'),
      () => ['cred-1'],
    );
    r.hold.release();
    await settle();
    expect(r.socket.frames.filter((f) => f.type === 'event')).toEqual([]);
    expect(r.socket.of('closed').map((f) => [(f as { subscriptionId: string }).subscriptionId, (f as { reason: string }).reason])).toEqual([
      ['s1', 'access-revoked'],
      ['s2', 'access-revoked'],
    ]);
    expect(r.socket.closed).toEqual({ code: 1008, reason: 'access-revoked' });
    expect(r.hub.open).toHaveLength(0);
    expect(r.source.count(GRAPH) + r.source.count(OTHER)).toBe(0);
    expect(r.tickets.outstanding).toBe(0);
    expect(() => r.tickets.redeem(ticket.ticket, 'https://app.example')).toThrow(/not valid/);
  });

  it('a suspension closes only that graph\'s subscriptions, purging their queue', async () => {
    const r = rig();
    await r.subscribe('s1', GRAPH);
    await r.subscribe('s2', OTHER);
    r.hold.close();
    r.source.commit(GRAPH);
    r.source.commit(OTHER);
    await settle();
    await r.gate.suspend(GRAPH, () => r.authorizer.suspendedGraphs.add(GRAPH));
    r.hold.release();
    await settle();
    expect(r.socket.of('closed')).toEqual([expect.objectContaining({ subscriptionId: 's1', reason: 'graph-suspended', code: 'ORK_GRAPH_SUSPENDED' })]);
    expect(r.socket.of('event')).toEqual([expect.objectContaining({ subscriptionId: 's2', graphId: OTHER })]);
    expect(r.socket.closed).toBeNull();
  });

  it('rechecks access immediately before each delivery, even without a gate notice', async () => {
    const r = rig();
    await r.subscribe();
    r.hold.close();
    r.source.commit();
    await settle();
    r.authorizer.suspendedGraphs.add(GRAPH); // e.g. a lifecycle change the gate never saw
    r.hold.release();
    await settle();
    expect(r.socket.of('event')).toEqual([]);
    expect(r.socket.of('closed')).toEqual([expect.objectContaining({ reason: 'graph-suspended' })]);
  });

  it('refuses a subscription without access, and an unavailable boundary, with safe messages', async () => {
    const r = rig();
    r.authorizer.suspendedGraphs.add(GRAPH);
    await r.subscribe();
    expect(r.socket.of('refused')).toEqual([
      expect.objectContaining({ subscriptionId: 's1', error: { code: 'ORK_GRAPH_SUSPENDED', message: 'the graph is suspended' } }),
    ]);
    r.authorizer.suspendedGraphs.clear();
    r.source.subscribe = async () => {
      throw new OrkError('internal /srv/path detail', 'ORK_UNAVAILABLE');
    };
    await r.subscribe('s2');
    expect(JSON.stringify(r.socket.of('refused')[1])).not.toContain('/srv/path');
  });

  it('resets on a generation change and when the read view stops following commits', async () => {
    const r = rig();
    await r.subscribe('s1');
    r.source.generation = 'gen-2';
    r.source.commit();
    await settle();
    expect(r.socket.of('reset')).toEqual([expect.objectContaining({ subscriptionId: 's1', reason: 'generation-changed' })]);
    await r.subscribe('s2');
    for (const l of [...r.source.listeners.get(GRAPH)!]) l.lost('snapshot-unavailable');
    expect(r.socket.of('reset')[1]).toMatchObject({ subscriptionId: 's2', reason: 'snapshot-unavailable' });
  });

  it('queues events heard before the boundary returned behind the snapshot', async () => {
    const r = rig();
    const original = r.source.subscribe.bind(r.source);
    r.source.subscribe = async (graphId, listener) => {
      const boundary = await original(graphId, listener);
      // A commit announced after capture but before the hub saw the boundary.
      r.source.commit();
      return boundary;
    };
    await r.subscribe();
    expect(r.socket.frames.map((f) => [f.type, (f as { sequence?: number }).sequence])).toEqual([
      ['hello', undefined],
      ['snapshot', 0],
      ['event', 1],
    ]);
  });

  it('stops handing frames under socket backpressure until drain', async () => {
    const r = rig({ bufferEvents: 2 });
    await r.subscribe();
    r.socket.backpressure = true;
    r.source.commit();
    await settle();
    r.source.commit();
    r.source.commit();
    await settle();
    expect(r.socket.of('event')).toHaveLength(1);
    expect(r.connection.subscriptions.get('s1')?.queuedEvents).toBe(2);
    r.source.commit(); // over the bound while the socket is backed up
    await settle();
    expect(r.socket.of('reset')).toEqual([expect.objectContaining({ reason: 'overflow' })]);
    r.socket.backpressure = false;
    r.connection.drain();
    await settle();
    expect(r.socket.of('event')).toHaveLength(1);
  });

  it('unsubscribe purges; duplicate IDs and malformed frames refuse; a closed connection delivers nothing more', async () => {
    const r = rig();
    await r.subscribe('s1');
    await r.subscribe('s1');
    expect(r.socket.of('refused')).toEqual([expect.objectContaining({ subscriptionId: 's1', error: expect.objectContaining({ code: 'ORK_BAD_REQUEST' }) })]);
    await r.connection.receive(JSON.stringify({ type: 'unsubscribe', subscriptionId: 's1' }));
    expect(r.socket.of('closed')).toEqual([expect.objectContaining({ reason: 'unsubscribed' })]);
    expect(r.source.count()).toBe(0);
    await r.subscribe('s3');
    await r.connection.receive('{"type":"subscribe","subscriptionId":"s4","graphId":"x","replayFrom":1}');
    expect(r.socket.closed).toEqual({ code: 1008, reason: 'protocol' });
    const before = r.socket.frames.length;
    r.source.commit();
    await settle();
    expect(r.socket.frames).toHaveLength(before);
    expect(r.source.count()).toBe(0);
  });

  it('a failed render resets rather than skipping the event', async () => {
    const r = rig();
    await r.subscribe();
    r.source.renderFails = true;
    r.source.commit();
    await settle();
    expect(r.socket.of('event')).toEqual([]);
    expect(r.socket.of('reset')).toEqual([expect.objectContaining({ reason: 'snapshot-unavailable' })]);
  });

  it('closing the hub resets every subscription, closes every connection and forgets tickets', async () => {
    const r = rig();
    r.tickets.mint(principal(), 'https://app.example');
    await r.subscribe();
    r.hub.close();
    expect(r.socket.of('reset')).toEqual([expect.objectContaining({ reason: 'service-stopping' })]);
    expect(r.socket.closed).toEqual({ code: 1001, reason: 'service-stopping' });
    expect(r.tickets.outstanding).toBe(0);
    expect(() => r.hub.admit(principal())).toThrow(/stopping/);
  });

  it('bounds connections per actor', () => {
    const r = rig();
    for (let i = 0; i < 3; i += 1) r.hub.connect(principal(), new FakeSocket());
    expect(() => r.hub.admit(principal())).toThrow(/too many/);
    const refused = new FakeSocket();
    r.hub.connect(principal(), refused);
    expect(refused.closed).toEqual({ code: 1008, reason: 'limit' });
    expect(refused.frames).toEqual([]);
  });

  it('a key revoked between redemption and open never gets a connection', () => {
    const r = rig();
    r.authorizer.deniedCredentials.add('cred-9');
    const late = new FakeSocket();
    const connection = r.hub.connect(principal('cred-9', 'actor-9'), late);
    expect(late.closed).toEqual({ code: 1008, reason: 'access-revoked' });
    expect(late.frames).toEqual([]);
    expect(r.hub.open).not.toContain(connection);
  });

  it('logs identities and reasons only', async () => {
    const r = rig();
    await r.subscribe();
    r.hub.close();
    expect(r.log.map((l) => (l as { event: string }).event)).toEqual(['open', 'subscribe', 'reset', 'close']);
    for (const record of r.log) expect(Object.keys(record as object).sort()).not.toContain('ticket');
  });
});

describe('stream tickets', () => {
  const ORIGIN = 'https://app.example';
  function tickets(now: { t: number }) {
    const authorizer = new FakeAuthorizer();
    return { authorizer, store: new StreamTickets({ epoch: EPOCH, authorizer: authorizer as unknown as Authorizer, now: () => now.t }) };
  }

  it('is 256 random bits, bound to this epoch, and redeemable exactly once from its Origin', () => {
    const clock = { t: 1_000_000 };
    const { store } = tickets(clock);
    const issued = store.mint(principal(), ORIGIN);
    expect(issued.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.epoch).toBe(EPOCH);
    expect(Date.parse(issued.expiresAt) - clock.t).toBe(60_000);
    expect(store.redeem(issued.ticket, ORIGIN)).toMatchObject({ credentialId: 'cred-1' });
    expect(() => store.redeem(issued.ticket, ORIGIN)).toThrow(/not valid/);
  });

  it('is spent by a wrong-Origin attempt, and refuses after 60 seconds', () => {
    const clock = { t: 0 };
    const { store } = tickets(clock);
    const a = store.mint(principal(), ORIGIN);
    expect(() => store.redeem(a.ticket, 'https://evil.example')).toThrow(/not valid/);
    expect(() => store.redeem(a.ticket, ORIGIN)).toThrow(/not valid/);
    const b = store.mint(principal(), ORIGIN);
    clock.t += 60_000;
    expect(() => store.redeem(b.ticket, ORIGIN)).toThrow(/not valid/);
    expect(() => store.redeem(null, ORIGIN)).toThrow(/not valid/);
    const c = store.mint(principal(), ORIGIN);
    expect(() => store.redeem(c.ticket, null)).toThrow(/not valid/);
  });

  it('rechecks the key at redemption and refuses a ticket of another epoch', () => {
    const clock = { t: 0 };
    const { store, authorizer } = tickets(clock);
    const a = store.mint(principal(), ORIGIN);
    authorizer.deniedCredentials.add('cred-1');
    expect(() => store.redeem(a.ticket, ORIGIN)).toThrow(/revoked/);
    const other = new StreamTickets({ epoch: 'b'.repeat(32), authorizer: authorizer as unknown as Authorizer });
    authorizer.deniedCredentials.clear();
    const b = store.mint(principal(), ORIGIN);
    expect(() => other.redeem(b.ticket, ORIGIN)).toThrow(/not valid/);
  });

  it('bounds outstanding tickets per principal', () => {
    const { store } = tickets({ t: 0 });
    for (let i = 0; i < 8; i += 1) store.mint(principal(), ORIGIN);
    expect(() => store.mint(principal(), ORIGIN)).toThrow(/too many/);
    expect(store.mint(principal('cred-2', 'actor-2'), ORIGIN).ticket).toBeTruthy();
  });
});
