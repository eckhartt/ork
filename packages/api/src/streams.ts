import { randomBytes } from 'node:crypto';
import {
  STREAM_BUFFER_EVENTS,
  parseClientFrame,
  type ClosedReason,
  type ResetReason,
  type ServerFrame,
} from '@ork/core/remote';
import type { Authorizer } from './access.js';
import type { CommittedEvent, CommittedSnapshot, GraphEventListener, SubscriptionBoundary } from './authority.js';
import type { Principal } from './credentials.js';
import type { AccessLoss, AuthorizationGate } from './gate.js';
import type { StreamTickets } from './streamTickets.js';

/**
 * The stream hub (specification `01M44SZ5ZZ` §3, §7): open stream
 * connections, their graph subscriptions and the bounded delivery between a
 * graph's lane and a socket. Frame shapes and the reader's rules are
 * RemoteContract's (`@ork/core/remote` `stream.ts`).
 *
 * **One boundary.** A subscription starts with `StreamSource.subscribe`,
 * which installs its listener and captures the committed snapshot,
 * generation and sequence in one lane step. Its snapshot frame is queued
 * first; committed events follow in sequence order. Events heard before the
 * boundary call returned wait behind the snapshot rather than overtake it.
 *
 * **Bounded.** Each subscription may have `bufferEvents` (64) graph events
 * queued and not yet handed to the socket. One more is an overflow: its
 * queued frames are purged, it is sent `reset` and it ends — it never
 * continues with a hole, and nothing is replayed. A socket under
 * backpressure is not handed more until it drains, so the bound is real.
 * A generation that moves under a subscription, or a read view that can no
 * longer follow commits, resets it the same way.
 *
 * **Access is rechecked at delivery.** Immediately before a snapshot or
 * event frame is handed to the socket, the connection's principal is
 * rechecked for reading that graph. And the authorization gate tells the hub
 * of every revocation and suspension before it releases: the affected
 * subscriptions' queued frames are purged at once, each is sent `closed`
 * with a safe reason, and a revoked key's connection is closed. Control
 * frames (`hello`, `reset`, `closed`, `refused`) carry no graph content.
 *
 * **Identity.** A connection is a random ID within this service epoch; a
 * frame names its connection and subscription, and a subscription is torn
 * down with its connection, so nothing queued for one connection can be
 * delivered on another. No daemon session, handle or registration appears.
 */

/** The socket a connection writes to: Bun's `ServerWebSocket` has this shape. */
export interface StreamSocket {
  /** Bytes sent; -1 when queued under backpressure (wait for drain); 0 when dropped (closed). */
  send(text: string): number;
  close(code?: number, reason?: string): void;
}

/** Where subscriptions come from: GraphService in the service, a fake in unit tests. */
export interface StreamSource {
  subscribe(graphId: string, listener: GraphEventListener): Promise<SubscriptionBoundary>;
  renderSnapshot(graphId: string, snapshot: CommittedSnapshot, generation: string): Promise<unknown>;
}

/** A graph frame about to be delivered, for the test-control hook. */
export interface DeliveryPoint {
  connectionId: string;
  subscriptionId: string;
  graphId: string;
  type: 'snapshot' | 'event';
  sequence: number;
}

/** Test control. Production passes none. */
export interface StreamFaults {
  /** Awaited before each snapshot or event frame's delivery recheck: holding it backs the buffer up. */
  beforeDeliver?: (point: DeliveryPoint) => void | Promise<void>;
}

/** One sanitized line per stream lifecycle event: identities and reasons, never a ticket, key or payload. */
export interface StreamLogRecord {
  at: string;
  event: 'open' | 'close' | 'subscribe' | 'refused' | 'reset' | 'closed';
  connectionId: string;
  credentialId: string;
  subscriptionId?: string;
  graphId?: string;
  reason?: string;
  code?: string;
}

export interface StreamHubOptions {
  serviceId: string;
  epoch: string;
  authorizer: Authorizer;
  gate: AuthorizationGate;
  source: StreamSource;
  /** Dropped for revoked credentials as soon as the gate reports them. */
  tickets?: StreamTickets;
  bufferEvents?: number;
  maxConnections?: number;
  maxConnectionsPerPrincipal?: number;
  maxSubscriptionsPerConnection?: number;
  faults?: StreamFaults;
  log?: (record: StreamLogRecord) => void;
}

/** Close codes: policy (access, protocol) and going away (stopping). */
const POLICY = 1008;
const GOING_AWAY = 1001;

interface Subscription {
  id: string;
  graphId: string;
  /** Set once the boundary is captured. */
  generation: string | null;
  boundary: SubscriptionBoundary | null;
  /** Events heard before the boundary call returned. */
  early: CommittedEvent[];
  /** Graph events queued and not yet handed to the socket. */
  queuedEvents: number;
  ended: boolean;
}

interface Entry {
  sub: Subscription;
  type: 'snapshot' | 'event';
  sequence: number;
  frame: Promise<ServerFrame>;
}

const code = (err: unknown): string => {
  const c = (err as { code?: unknown })?.code;
  return typeof c === 'string' && /^ORK_[A-Z0-9_]{1,64}$/.test(c) ? c : 'ORK_UNAVAILABLE';
};

/** Safe, fixed refusal messages by code; never internal text. */
const SAFE_MESSAGE: Record<string, string> = {
  ORK_UNAUTHENTICATED: 'the key is not valid',
  ORK_SCOPE_DENIED: 'the key cannot read graphs',
  ORK_GRAPH_NOT_FOUND: 'no such graph',
  ORK_GRAPH_SUSPENDED: 'the graph is suspended',
  ORK_UNAVAILABLE: 'the graph is unavailable',
  ORK_LIMIT: 'too many subscriptions on this connection',
  ORK_BAD_REQUEST: 'that subscription ID is already in use on this connection',
};

const credentialLost = (c: string): boolean => c === 'ORK_UNAUTHENTICATED' || c === 'ORK_SCOPE_DENIED';

export class StreamConnection {
  readonly id = randomBytes(16).toString('hex');
  private readonly subs = new Map<string, Subscription>();
  private readonly outbox: Entry[] = [];
  private pumping = false;
  private waitingDrain = false;
  private closed = false;

  constructor(
    private readonly hub: StreamHub,
    readonly principal: Principal,
    private readonly socket: StreamSocket,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  /** Subscriptions live on this connection, by ID. */
  get subscriptions(): ReadonlyMap<string, { graphId: string; queuedEvents: number }> {
    return this.subs;
  }

  private base() {
    return { serviceId: this.hub.serviceId, epoch: this.hub.epoch, connectionId: this.id };
  }

  /** Hand a control frame straight to the socket: it carries no graph content. */
  private sendControl(frame: ServerFrame): void {
    if (this.closed) return;
    if (this.socket.send(JSON.stringify(frame)) === 0) this.terminate();
  }

  hello(): void {
    this.sendControl({ type: 'hello', ...this.base() });
  }

  /** One client frame, as text. A malformed frame closes the connection: the client is not speaking this protocol. */
  async receive(text: string): Promise<void> {
    if (this.closed) return;
    let frame;
    try {
      frame = parseClientFrame(JSON.parse(text));
    } catch {
      this.terminate(POLICY, 'protocol');
      return;
    }
    if (frame.type === 'unsubscribe') {
      const sub = this.subs.get(frame.subscriptionId);
      if (sub !== undefined) this.end(sub, { type: 'closed', reason: 'unsubscribed' });
      return;
    }
    await this.subscribe(frame.subscriptionId, frame.graphId);
  }

  private refuse(subscriptionId: string, graphId: string, c: string): void {
    this.hub.record({ event: 'refused', connectionId: this.id, credentialId: this.principal.credentialId, subscriptionId, graphId, code: c });
    this.sendControl({
      type: 'refused',
      ...this.base(),
      subscriptionId,
      graphId,
      error: { code: c, message: SAFE_MESSAGE[c] ?? 'the subscription was refused' },
    });
  }

  private async subscribe(subscriptionId: string, graphId: string): Promise<void> {
    if (this.subs.has(subscriptionId)) return this.refuse(subscriptionId, graphId, 'ORK_BAD_REQUEST');
    if (this.subs.size >= this.hub.maxSubscriptionsPerConnection) return this.refuse(subscriptionId, graphId, 'ORK_LIMIT');
    try {
      this.hub.authorizer.recheck(this.principal, 'read', graphId);
    } catch (err) {
      this.refuse(subscriptionId, graphId, code(err));
      if (credentialLost(code(err))) this.terminate(POLICY, 'access-revoked');
      return;
    }
    const sub: Subscription = { id: subscriptionId, graphId, generation: null, boundary: null, early: [], queuedEvents: 0, ended: false };
    this.subs.set(subscriptionId, sub);
    const listener: GraphEventListener = {
      committed: (event) => this.committed(sub, event),
      lost: (reason) => this.end(sub, { type: 'reset', reason }),
    };
    let boundary: SubscriptionBoundary;
    try {
      boundary = await this.hub.source.subscribe(graphId, listener);
    } catch (err) {
      if (sub.ended) return;
      sub.ended = true;
      this.subs.delete(subscriptionId);
      this.refuse(subscriptionId, graphId, code(err));
      return;
    }
    if (sub.ended || this.closed) {
      // Access was lost, or the client left, while the boundary was being taken.
      boundary.unsubscribe();
      return;
    }
    sub.boundary = boundary;
    sub.generation = boundary.generation;
    this.hub.record({ event: 'subscribe', connectionId: this.id, credentialId: this.principal.credentialId, subscriptionId, graphId });
    const snapshot = this.hub
      .render(graphId, boundary.snapshot, boundary.generation)
      .then((rendered): ServerFrame => ({
        type: 'snapshot',
        ...this.base(),
        subscriptionId,
        graphId,
        generation: boundary.generation,
        sequence: boundary.sequence,
        revision: boundary.snapshot.revision,
        snapshot: rendered as never,
      }));
    snapshot.catch(() => undefined);
    this.outbox.push({ sub, type: 'snapshot', sequence: boundary.sequence, frame: snapshot });
    const early = sub.early.splice(0);
    for (const event of early) if (event.sequence > boundary.sequence) this.committed(sub, event);
    void this.pump();
  }

  /** A committed change for one subscription, from inside its graph's lane: queue it, or end the subscription. */
  private committed(sub: Subscription, event: CommittedEvent): void {
    if (sub.ended || this.closed) return;
    if (sub.boundary === null) {
      sub.early.push(event);
      return;
    }
    if (event.generation !== sub.generation) return this.end(sub, { type: 'reset', reason: 'generation-changed' });
    if (sub.queuedEvents >= this.hub.bufferEvents) return this.end(sub, { type: 'reset', reason: 'overflow' });
    const frame = this.hub.render(sub.graphId, event.snapshot, event.generation).then(
      (rendered): ServerFrame => ({
        type: 'event',
        ...this.base(),
        subscriptionId: sub.id,
        graphId: sub.graphId,
        generation: event.generation,
        sequence: event.sequence,
        previousRevision: event.previousRevision,
        revision: event.revision,
        snapshot: rendered as never,
      }),
    );
    frame.catch(() => undefined);
    sub.queuedEvents += 1;
    this.outbox.push({ sub, type: 'event', sequence: event.sequence, frame });
    void this.pump();
  }

  /**
   * End one subscription: purge everything it has queued, detach it from
   * its graph, and tell the client why.
   */
  end(sub: Subscription, why: { type: 'reset'; reason: ResetReason } | { type: 'closed'; reason: ClosedReason; code?: string }): void {
    if (sub.ended) return;
    sub.ended = true;
    this.subs.delete(sub.id);
    sub.boundary?.unsubscribe();
    sub.early.length = 0;
    for (let i = this.outbox.length - 1; i >= 0; i -= 1) if (this.outbox[i]!.sub === sub) this.outbox.splice(i, 1);
    sub.queuedEvents = 0;
    this.hub.record({
      event: why.type,
      connectionId: this.id,
      credentialId: this.principal.credentialId,
      subscriptionId: sub.id,
      graphId: sub.graphId,
      reason: why.reason,
      ...(why.type === 'closed' && why.code !== undefined ? { code: why.code } : {}),
    });
    this.sendControl({ ...why, ...this.base(), subscriptionId: sub.id, graphId: sub.graphId } as ServerFrame);
  }

  /** Hand queued frames to the socket in order, each after its delivery recheck. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && !this.waitingDrain && this.outbox.length > 0) {
        const entry = this.outbox[0]!;
        await this.hub.faults?.beforeDeliver?.({
          connectionId: this.id,
          subscriptionId: entry.sub.id,
          graphId: entry.sub.graphId,
          type: entry.type,
          sequence: entry.sequence,
        });
        if (this.outbox[0] !== entry) continue; // purged while held
        let frame: ServerFrame;
        try {
          frame = await entry.frame;
        } catch {
          if (this.outbox[0] === entry) this.end(entry.sub, { type: 'reset', reason: 'snapshot-unavailable' });
          continue;
        }
        if (this.outbox[0] !== entry) continue;
        // Deliver content only to a principal that may read this graph now.
        try {
          this.hub.authorizer.recheck(this.principal, 'read', entry.sub.graphId);
        } catch (err) {
          this.denied(entry.sub, code(err));
          continue;
        }
        this.outbox.shift();
        if (entry.type === 'event') entry.sub.queuedEvents -= 1;
        const sent = this.socket.send(JSON.stringify(frame));
        if (sent === 0) this.terminate();
        else if (sent === -1) this.waitingDrain = true;
      }
    } finally {
      this.pumping = false;
    }
  }

  /** The socket drained: resume handing frames to it. */
  drain(): void {
    this.waitingDrain = false;
    void this.pump();
  }

  /** A delivery recheck refused: a lost key closes everything; an unavailable graph closes its subscription. */
  private denied(sub: Subscription, c: string): void {
    if (credentialLost(c)) return this.revoke();
    this.end(sub, { type: 'closed', reason: c === 'ORK_GRAPH_SUSPENDED' ? 'graph-suspended' : 'graph-unavailable', code: c });
  }

  /** The key lost access: purge and close every subscription, then the connection. */
  revoke(): void {
    for (const sub of [...this.subs.values()]) this.end(sub, { type: 'closed', reason: 'access-revoked', code: 'ORK_UNAUTHENTICATED' });
    this.terminate(POLICY, 'access-revoked');
  }

  /** A graph was suspended: its subscriptions here are purged and closed. */
  suspended(graphId: string): void {
    for (const sub of [...this.subs.values()]) {
      if (sub.graphId === graphId) this.end(sub, { type: 'closed', reason: 'graph-suspended', code: 'ORK_GRAPH_SUSPENDED' });
    }
  }

  /** A graph was taken out of service by an integrity hold: its subscriptions here are purged and closed. */
  unavailable(graphId: string): void {
    for (const sub of [...this.subs.values()]) {
      if (sub.graphId === graphId) this.end(sub, { type: 'closed', reason: 'graph-unavailable', code: 'ORK_UNAVAILABLE' });
    }
  }

  /** The service is stopping: every subscription resets, then the connection closes. */
  stopping(): void {
    for (const sub of [...this.subs.values()]) this.end(sub, { type: 'reset', reason: 'service-stopping' });
    this.terminate(GOING_AWAY, 'service-stopping');
  }

  /** Tear down: nothing queued here is ever delivered, on this socket or any other. */
  terminate(closeCode?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const sub of this.subs.values()) {
      sub.ended = true;
      sub.boundary?.unsubscribe();
    }
    this.subs.clear();
    this.outbox.length = 0;
    this.hub.forget(this, reason);
    if (closeCode !== undefined) {
      try {
        this.socket.close(closeCode, reason);
      } catch {
        // Already closed.
      }
    }
  }
}

export class StreamHub {
  readonly serviceId: string;
  readonly epoch: string;
  readonly authorizer: Authorizer;
  readonly source: StreamSource;
  readonly faults: StreamFaults | undefined;
  readonly bufferEvents: number;
  readonly maxSubscriptionsPerConnection: number;
  private readonly connections = new Set<StreamConnection>();
  private readonly rendered = new WeakMap<CommittedSnapshot, Promise<unknown>>();
  private readonly unlisten: () => void;
  private stopped = false;

  constructor(private readonly options: StreamHubOptions) {
    this.serviceId = options.serviceId;
    this.epoch = options.epoch;
    this.authorizer = options.authorizer;
    this.source = options.source;
    this.faults = options.faults;
    this.bufferEvents = options.bufferEvents ?? STREAM_BUFFER_EVENTS;
    this.maxSubscriptionsPerConnection = options.maxSubscriptionsPerConnection ?? 32;
    // Heard inside the gate, before it releases: nothing delivered after this sees the old access.
    this.unlisten = options.gate.onAccessLost((loss) => this.accessLost(loss));
  }

  /** Open connections now. */
  get open(): readonly StreamConnection[] {
    return [...this.connections];
  }

  /** May this principal open another connection? Throws `ORK_LIMIT`, or `ORK_UNAVAILABLE` while stopping. */
  admit(principal: Principal): void {
    if (this.stopped) throw Object.assign(new Error('the service is stopping'), { code: 'ORK_UNAVAILABLE' });
    const mine = [...this.connections].filter((c) => c.principal.actorId === principal.actorId).length;
    if (this.connections.size >= (this.options.maxConnections ?? 64) || mine >= (this.options.maxConnectionsPerPrincipal ?? 4)) {
      throw Object.assign(new Error('too many stream connections'), { code: 'ORK_LIMIT' });
    }
  }

  /** A redeemed, upgraded socket becomes a connection; its first frame is `hello`. */
  connect(principal: Principal, socket: StreamSocket): StreamConnection {
    const connection = new StreamConnection(this, principal, socket);
    try {
      this.admit(principal);
    } catch {
      socket.close(this.stopped ? GOING_AWAY : POLICY, this.stopped ? 'service-stopping' : 'limit');
      return connection;
    }
    try {
      // The ticket was redeemed at upgrade; a revocation heard since then must not leave this connection open.
      this.authorizer.recheck(principal, 'read');
    } catch {
      socket.close(POLICY, 'access-revoked');
      return connection;
    }
    this.connections.add(connection);
    this.record({ event: 'open', connectionId: connection.id, credentialId: principal.credentialId });
    connection.hello();
    return connection;
  }

  /** The wire form of a committed snapshot, rendered once however many subscribers show it. */
  render(graphId: string, snapshot: CommittedSnapshot, generation: string): Promise<unknown> {
    let rendered = this.rendered.get(snapshot);
    if (rendered === undefined) {
      rendered = this.source.renderSnapshot(graphId, snapshot, generation);
      this.rendered.set(snapshot, rendered);
    }
    return rendered;
  }

  forget(connection: StreamConnection, reason?: string): void {
    if (!this.connections.delete(connection)) return;
    this.record({ event: 'close', connectionId: connection.id, credentialId: connection.principal.credentialId, ...(reason === undefined ? {} : { reason }) });
  }

  private accessLost(loss: AccessLoss): void {
    if (loss.kind === 'credentials-revoked') {
      this.options.tickets?.dropRevoked(loss.credentialIds);
      const revoked = new Set(loss.credentialIds);
      for (const connection of [...this.connections]) if (revoked.has(connection.principal.credentialId)) connection.revoke();
    } else {
      for (const connection of [...this.connections]) connection.suspended(loss.graphId);
    }
  }

  /**
   * A graph's admission closed on an integrity hold (detected tampering, a
   * replaced lock or root): close its subscriptions now rather than at their
   * next delivery recheck. New subscriptions refuse through the directory.
   */
  graphHeld(graphId: string): void {
    for (const connection of [...this.connections]) connection.unavailable(graphId);
  }

  record(record: Omit<StreamLogRecord, 'at'>): void {
    try {
      this.options.log?.({ at: new Date().toISOString(), ...record });
    } catch {
      // Logging never changes an outcome.
    }
  }

  /** Stop: every subscription resets with `service-stopping`, every connection closes, every ticket is forgotten. */
  close(): void {
    this.stopped = true;
    this.unlisten();
    this.options.tickets?.clear();
    for (const connection of [...this.connections]) connection.stopping();
  }
}
