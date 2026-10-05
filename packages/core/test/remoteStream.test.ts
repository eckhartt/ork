import { describe, expect, it } from 'vitest';
import {
  STREAM_BUFFER_EVENTS,
  STREAM_PROTOCOL,
  STREAM_TICKET_TTL_MS,
  StreamConsumer,
  parseClientFrame,
  parseServerFrame,
  streamProtocols,
  ticketFromProtocols,
  type ServerFrame,
} from '../src/remote.js';

/**
 * The stream half of RemoteContract (specification `01M44SZ5ZZ` §7): frame
 * shapes, the ticket's subprotocol carriage and the reader's ordering rules
 * every client applies. Pure: no socket, no service.
 */

const SERVICE = 'svc_0123456789abcdef';
const EPOCH = 'a'.repeat(32);
const CONN = 'c'.repeat(32);
const GRAPH = '01J0000000000000000000000A';
const OTHER_GRAPH = '01J0000000000000000000000B';
const GEN = 'gen-1';
const rev = (n: number): string => n.toString(16).padStart(40, '0');
const snap = (label: string) => ({ nodes: [{ label }], problems: [] });

const base = (connectionId = CONN, epoch = EPOCH) => ({ serviceId: SERVICE, epoch, connectionId });
const hello = (connectionId = CONN, epoch = EPOCH): ServerFrame => ({ type: 'hello', ...base(connectionId, epoch) });
const snapshot = (sequence: number, revision: string, subscriptionId = 's1', graphId = GRAPH, connectionId = CONN): ServerFrame => ({
  type: 'snapshot',
  ...base(connectionId),
  subscriptionId,
  graphId,
  generation: GEN,
  sequence,
  revision,
  snapshot: snap(revision),
});
const event = (sequence: number, previousRevision: string, revision: string, extra: Partial<Record<string, unknown>> = {}): ServerFrame =>
  ({
    type: 'event',
    ...base(),
    subscriptionId: 's1',
    graphId: GRAPH,
    generation: GEN,
    sequence,
    previousRevision,
    revision,
    snapshot: snap(revision),
    ...extra,
  }) as ServerFrame;

function started(): StreamConsumer {
  const consumer = new StreamConsumer();
  consumer.apply(hello());
  consumer.subscribe(GRAPH, 's1');
  expect(consumer.apply(snapshot(3, rev(3))).kind).toBe('applied');
  return consumer;
}

describe('stream constants and the ticket carriage', () => {
  it('publishes the specification bounds', () => {
    expect(STREAM_TICKET_TTL_MS).toBe(60_000);
    expect(STREAM_BUFFER_EVENTS).toBe(64);
  });

  it('carries the ticket only as a subprotocol beside the stream protocol', () => {
    const ticket = 'T'.repeat(43);
    const offered = streamProtocols(ticket);
    expect(offered).toEqual([STREAM_PROTOCOL, `ork.ticket.${ticket}`]);
    expect(ticketFromProtocols(offered.join(', '))).toBe(ticket);
    expect(ticketFromProtocols(null)).toBeNull();
    expect(ticketFromProtocols(`ork.ticket.${ticket}`)).toBeNull(); // no stream protocol
    expect(ticketFromProtocols(`${STREAM_PROTOCOL}, ork.ticket.${ticket}, ork.ticket.${ticket}`)).toBeNull(); // two tickets
    expect(ticketFromProtocols(`${STREAM_PROTOCOL}, ork.ticket.short`)).toBeNull();
  });
});

describe('frames', () => {
  it('accepts exactly the two client frames, strictly', () => {
    expect(parseClientFrame({ type: 'subscribe', subscriptionId: 's1', graphId: GRAPH })).toEqual({ type: 'subscribe', subscriptionId: 's1', graphId: GRAPH });
    expect(parseClientFrame({ type: 'unsubscribe', subscriptionId: 's1' })).toEqual({ type: 'unsubscribe', subscriptionId: 's1' });
    expect(() => parseClientFrame({ type: 'subscribe', subscriptionId: 's1', graphId: GRAPH, since: 4 })).toThrow(/unknown field/);
    expect(() => parseClientFrame({ type: 'subscribe', subscriptionId: 's1' })).toThrow(/graphId is required/);
    expect(() => parseClientFrame({ type: 'replay', subscriptionId: 's1' })).toThrow(/frame type/);
    expect(() => parseClientFrame({ type: 'subscribe', subscriptionId: 's 1', graphId: GRAPH })).toThrow();
  });

  it('produces server frames strictly and reads them tolerantly', () => {
    const frame = event(4, rev(3), rev(4));
    expect(parseServerFrame(frame, 'strict')).toEqual(frame);
    expect(() => parseServerFrame({ ...frame, extra: 1 }, 'strict')).toThrow(/unknown field/);
    expect(parseServerFrame({ ...frame, extra: 1 })).toEqual(frame);
    // Tolerance never admits a malformed known field.
    expect(() => parseServerFrame({ ...frame, sequence: -1 })).toThrow();
    expect(() => parseServerFrame({ ...frame, previousRevision: 'HEAD' })).toThrow();
    expect(() => parseServerFrame({ ...frame, snapshot: { nodes: 'x' } })).toThrow(/nodes and problems/);
    expect(() => parseServerFrame({ ...frame, type: 'replay' })).toThrow(/frame type/);
  });
});

describe('StreamConsumer', () => {
  it('applies a snapshot and then exactly the next committed events', () => {
    const consumer = started();
    expect(consumer.apply(event(4, rev(3), rev(4))).kind).toBe('applied');
    expect(consumer.apply(event(5, rev(4), rev(5))).kind).toBe('applied');
    expect(consumer.state(GRAPH)).toMatchObject({ sequence: 5, revision: rev(5), stale: false, snapshot: snap(rev(5)) });
  });

  it.each([
    ['a gap', event(5, rev(3), rev(5)), 'sequence gap'],
    ['a duplicate', event(3, rev(2), rev(3)), 'duplicate or reordered sequence'],
    ['a reorder', event(2, rev(1), rev(2)), 'duplicate or reordered sequence'],
    ['a previous-revision mismatch', event(4, rev(9), rev(4)), 'previous revision mismatch'],
    ['a generation change', event(4, rev(3), rev(4), { generation: 'gen-2' }), 'generation changed'],
  ])('discards incremental state and asks for a resubscription on %s', (_label, frame, why) => {
    const consumer = started();
    expect(consumer.apply(frame)).toEqual({ kind: 'resubscribe', graphId: GRAPH, why, reconnect: false });
    // Still shown, marked stale; nothing on the broken subscription applies again — no partial continuation.
    expect(consumer.state(GRAPH)).toMatchObject({ revision: rev(3), stale: true });
    expect(consumer.apply(event(4, rev(3), rev(4))).kind).toBe('ignored');
    // A new subscription's snapshot is the only way back.
    consumer.subscribe(GRAPH, 's2');
    expect(consumer.apply(snapshot(6, rev(6), 's2')).kind).toBe('applied');
    expect(consumer.state(GRAPH)).toMatchObject({ revision: rev(6), sequence: 6, stale: false });
  });

  it('requires the snapshot first, and only once', () => {
    const consumer = new StreamConsumer();
    consumer.apply(hello());
    consumer.subscribe(GRAPH, 's1');
    expect(consumer.apply(event(1, rev(0), rev(1)))).toMatchObject({ kind: 'resubscribe', why: 'an event before the snapshot' });
    consumer.subscribe(GRAPH, 's2');
    expect(consumer.apply(snapshot(1, rev(1), 's2')).kind).toBe('applied');
    expect(consumer.apply(snapshot(1, rev(1), 's2'))).toMatchObject({ kind: 'resubscribe', why: 'a second snapshot on one subscription' });
  });

  it('treats reset as resubscribe and closed as final; control frames never move state', () => {
    const consumer = started();
    const control = { type: 'control', ...base(), kind: 'publication', graphId: GRAPH, subscriptionId: 's1' } as ServerFrame;
    expect(consumer.apply(control)).toEqual({ kind: 'ignored', why: 'control frames never move graph state' });
    // A control frame carrying graph-ish fields cannot impersonate a commit: the parser drops them, the consumer ignores it.
    const forged = parseServerFrame({ ...control, sequence: 4, revision: rev(4), snapshot: snap('forged') });
    expect(forged).not.toHaveProperty('snapshot');
    expect(consumer.apply(forged).kind).toBe('ignored');
    expect(consumer.state(GRAPH)).toMatchObject({ sequence: 3, revision: rev(3), stale: false });
    expect(consumer.apply(event(4, rev(3), rev(4))).kind).toBe('applied');

    expect(consumer.apply({ type: 'reset', ...base(), subscriptionId: 's1', graphId: GRAPH, reason: 'overflow' })).toMatchObject({
      kind: 'resubscribe',
      why: 'reset: overflow',
    });
    const other = started();
    expect(other.apply({ type: 'closed', ...base(), subscriptionId: 's1', graphId: GRAPH, reason: 'access-revoked', code: 'ORK_UNAUTHENTICATED' })).toEqual({
      kind: 'closed',
      graphId: GRAPH,
      why: 'access-revoked',
      code: 'ORK_UNAUTHENTICATED',
    });
  });

  it('ignores frames from an abandoned connection and applies none of them to its replacement', () => {
    const consumer = started();
    const old = consumer.subscribe(GRAPH, 's1b');
    consumer.apply(snapshot(3, rev(3), 's1b'));
    consumer.abandon();
    expect(consumer.state(GRAPH)?.stale).toBe(true);
    const NEXT = 'd'.repeat(32);
    consumer.apply(hello(NEXT, 'b'.repeat(32)));
    const token = consumer.subscribe(GRAPH, 's1b'); // the same subscription ID, reused on the new connection
    expect(consumer.isCurrent(old)).toBe(false);
    expect(consumer.isCurrent(token)).toBe(true);
    // A late frame of the old connection, same subscription ID: ignored.
    expect(consumer.apply(event(4, rev(3), rev(4), { subscriptionId: 's1b' })).kind).toBe('ignored');
    expect(consumer.apply({ ...(snapshot(0, rev(4), 's1b', GRAPH, NEXT) as object), epoch: 'b'.repeat(32) } as ServerFrame).kind).toBe('applied');
    expect(consumer.state(GRAPH)).toMatchObject({ sequence: 0, revision: rev(4), stale: false });
  });

  it('never applies a frame naming another graph to the selected one', () => {
    const consumer = started();
    const token = consumer.subscribe(OTHER_GRAPH, 's9');
    expect(consumer.apply(snapshot(1, rev(1), 's9', GRAPH))).toMatchObject({ kind: 'resubscribe', graphId: OTHER_GRAPH, why: 'a frame named a different graph' });
    expect(consumer.isCurrent(token)).toBe(false);
    expect(consumer.state(GRAPH)).toMatchObject({ revision: rev(3), stale: false });
  });

  it('lets an HTTP read replace shown state only for the current token at exactly the shown revision', () => {
    const consumer = new StreamConsumer();
    consumer.apply(hello());
    const token = consumer.subscribe(GRAPH, 's1');
    consumer.apply(snapshot(3, rev(3)));
    expect(consumer.acceptRead(token, { graphId: GRAPH, generation: GEN, revision: rev(3) })).toBe(true);
    consumer.apply(event(4, rev(3), rev(4)));
    // The reply was sent before the commit and arrives after it: older, refused.
    expect(consumer.acceptRead(token, { graphId: GRAPH, generation: GEN, revision: rev(3) })).toBe(false);
    // Newer than shown: waits for its event.
    expect(consumer.acceptRead(token, { graphId: GRAPH, generation: GEN, revision: rev(5) })).toBe(false);
    expect(consumer.acceptRead(token, { graphId: OTHER_GRAPH, generation: GEN, revision: rev(4) })).toBe(false);
    expect(consumer.acceptRead(token, { graphId: GRAPH, generation: 'gen-0', revision: rev(4) })).toBe(false);
    expect(consumer.acceptRead(token, { graphId: GRAPH, generation: GEN, revision: rev(4) })).toBe(true);
    // A replacement subscription voids callbacks made under the old token.
    const next = consumer.subscribe(GRAPH, 's2');
    expect(consumer.acceptRead(token, { graphId: GRAPH, generation: GEN, revision: rev(4) })).toBe(false);
    expect(consumer.isCurrent(next)).toBe(true);
  });

  it('abandons everything on an epoch change within one connection', () => {
    const consumer = started();
    const frame = { ...(event(4, rev(3), rev(4)) as object), epoch: 'e'.repeat(32) } as ServerFrame;
    expect(consumer.apply(frame)).toMatchObject({ kind: 'resubscribe', reconnect: true, why: 'epoch changed' });
    expect(consumer.connectionId).toBeNull();
    expect(consumer.apply(event(4, rev(3), rev(4))).kind).toBe('ignored');
  });
});
