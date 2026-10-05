/**
 * The snapshot-plus-event stream — RemoteContract's half of the direct GUI
 * transport (specification `01M44SZ5ZZ`, Implementation Decisions §3 and §7).
 *
 * ## The connection
 *
 * An authenticated HTTPS `POST` to `STREAM_TICKETS_ROUTE` returns a ticket:
 * single-use, valid for `STREAM_TICKET_TTL_MS`, held only in the service's
 * memory and bound to the key's actor and credential, the service's current
 * epoch and the request's `Origin` (a stream needs one; a native caller sets
 * the origin it was configured with). The WebSocket upgrade at `STREAM_ROUTE`
 * carries the ticket as a second subprotocol, `ork.ticket.<ticket>`, beside
 * `STREAM_PROTOCOL` — never in the URL, so neither it nor any long-lived key
 * reaches a URL, a query string or a request log. Redemption consumes the
 * ticket whatever happens next and rechecks the key.
 *
 * The socket is one connection: the server's first frame is `hello`, naming
 * the service, its epoch (random, new on every service start) and a random
 * connection ID. Connection IDs and subscription IDs are delivery identities,
 * never graph authority.
 *
 * ## Subscriptions
 *
 * A `subscribe` frame names a graph and a client-chosen subscription ID. In
 * that graph's lane the server installs the subscriber and captures the
 * immutable committed snapshot, its generation, its revision and the graph's
 * stream sequence as one boundary; the `snapshot` frame carrying them is that
 * subscription's first frame, and only later committed changes follow it as
 * `event` frames. A commit concurrent with subscribing is therefore in the
 * snapshot or in the next event, never in neither.
 *
 * The sequence counts committed graph changes per graph within one epoch. A
 * no-op, a rejection, a `sync` request or any publication or availability
 * news never advances it and is never an `event`. Each event carries the
 * complete new snapshot (v1), the revision it describes and the revision it
 * follows, so a reader can check the chain link by link.
 *
 * ## Ending
 *
 * `reset` ends a subscription that may be resubscribed for a fresh snapshot:
 * its 64-event delivery buffer overflowed, the generation moved, the read
 * view could not follow a commit, the service is stopping. `closed` ends one
 * that lost access (revoked key, suspended graph) or was unsubscribed; its
 * queued frames were purged before it was sent. `refused` answers a subscribe
 * that never began. `control` frames are reserved for availability or
 * publication news: they carry no snapshot and never move graph state.
 * v1 promises no durable event replay: a reconnect is a new ticket, a new
 * connection and a new snapshot.
 *
 * `StreamConsumer` is the reader's half — the rule set every client applies,
 * declared once so the GUI and the tests use the same one.
 *
 * Imports only its siblings: it sits in the `@ork/core/remote` closure.
 */

import { GRAPH_ID_RE, HTTP_PREFIX, SERVICE_ID_RE } from './contract.js';
import { GENERATION_RE, REVISION_RE } from './patterns.js';
import { ContractError, checkFields, type Fields, type Spec } from './schema.js';

/** Ticket issuance: `POST`, an empty JSON object, a bearer key and an allowed `Origin`. */
export const STREAM_TICKETS_ROUTE = `${HTTP_PREFIX}/stream/tickets`;
/** The WebSocket upgrade. No query string; the ticket rides the subprotocol list. */
export const STREAM_ROUTE = `${HTTP_PREFIX}/stream`;
/** The stream protocol the server selects. */
export const STREAM_PROTOCOL = 'ork.stream.v1';
/** The prefix of the subprotocol that carries the ticket. */
export const STREAM_TICKET_PROTOCOL_PREFIX = 'ork.ticket.';
/** A ticket's lifetime. */
export const STREAM_TICKET_TTL_MS = 60_000;
/** Graph events one subscription may have queued before it overflows and resets. */
export const STREAM_BUFFER_EVENTS = 64;

/** A ticket: 256 random bits, base64url. */
export const STREAM_TICKET_RE = /^[A-Za-z0-9_-]{43}$/;
/** A service epoch: 128 random bits, lowercase hex. */
export const EPOCH_RE = /^[0-9a-f]{32}$/;
/** A connection ID: 128 random bits, lowercase hex. */
export const CONNECTION_ID_RE = /^[0-9a-f]{32}$/;
/** A client-chosen subscription ID. */
export const SUBSCRIPTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The subprotocol list a client offers to redeem `ticket`. */
export function streamProtocols(ticket: string): string[] {
  return [STREAM_PROTOCOL, `${STREAM_TICKET_PROTOCOL_PREFIX}${ticket}`];
}

/** The ticket offered in a `Sec-WebSocket-Protocol` header, or null. */
export function ticketFromProtocols(header: string | null): string | null {
  if (header === null) return null;
  const offered = header.split(',').map((p) => p.trim());
  if (!offered.includes(STREAM_PROTOCOL)) return null;
  const tickets = offered.filter((p) => p.startsWith(STREAM_TICKET_PROTOCOL_PREFIX));
  if (tickets.length !== 1) return null;
  const ticket = tickets[0]!.slice(STREAM_TICKET_PROTOCOL_PREFIX.length);
  return STREAM_TICKET_RE.test(ticket) ? ticket : null;
}

// ── shapes ────────────────────────────────────────────────────────────

/** The ticket issuance result. */
export interface StreamTicket {
  ticket: string;
  /** ISO 8601. */
  expiresAt: string;
  epoch: string;
}

/** The complete committed snapshot, as the served `snapshot` read answers it. */
export interface StreamSnapshot {
  nodes: unknown[];
  problems: unknown[];
}

interface Addressed {
  serviceId: string;
  epoch: string;
  connectionId: string;
}

interface OnGraph extends Addressed {
  subscriptionId: string;
  graphId: string;
}

export type ClientFrame =
  | { type: 'subscribe'; subscriptionId: string; graphId: string }
  | { type: 'unsubscribe'; subscriptionId: string };

export type ResetReason = 'overflow' | 'generation-changed' | 'snapshot-unavailable' | 'service-stopping';
export type ClosedReason = 'unsubscribed' | 'access-revoked' | 'graph-suspended' | 'graph-unavailable';

export type ServerFrame =
  | ({ type: 'hello' } & Addressed)
  | ({ type: 'snapshot'; generation: string; sequence: number; revision: string; snapshot: StreamSnapshot } & OnGraph)
  | ({ type: 'event'; generation: string; sequence: number; previousRevision: string; revision: string; snapshot: StreamSnapshot } & OnGraph)
  | ({ type: 'reset'; reason: ResetReason } & OnGraph)
  | ({ type: 'closed'; reason: ClosedReason; code?: string } & OnGraph)
  | ({ type: 'refused'; subscriptionId: string; graphId?: string; error: { code: string; message: string } } & Addressed)
  | ({ type: 'control'; kind: string; graphId?: string; subscriptionId?: string } & Addressed);

const str = (pattern: RegExp, describe: string): Spec => ({ kind: 'string', pattern, describe });
const req = (spec: Spec): Fields[string] => ({ spec, required: true, doc: '' });
const opt = (spec: Spec): Fields[string] => ({ spec, doc: '' });

const SUBSCRIPTION = req(str(SUBSCRIPTION_ID_RE, 'a subscription ID'));
const GRAPH = req(str(GRAPH_ID_RE, 'a graph ID'));
const SEQUENCE = req({ kind: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER });
const REVISION = req(str(REVISION_RE, 'a Git revision'));
const GENERATION = req(str(GENERATION_RE, 'an authority generation'));
const SNAPSHOT = req({ kind: 'json' });
const CODE = str(/^ORK_[A-Z0-9_]{1,64}$/, 'an ORK_ error code');

const ADDRESSED: Fields = {
  type: req({ kind: 'string' }),
  serviceId: req(str(SERVICE_ID_RE, 'a service ID')),
  epoch: req(str(EPOCH_RE, 'a service epoch')),
  connectionId: req(str(CONNECTION_ID_RE, 'a connection ID')),
};
const ON_GRAPH: Fields = { ...ADDRESSED, subscriptionId: SUBSCRIPTION, graphId: GRAPH };

const SERVER_FRAMES: Record<ServerFrame['type'], Fields> = {
  hello: ADDRESSED,
  snapshot: { ...ON_GRAPH, generation: GENERATION, sequence: SEQUENCE, revision: REVISION, snapshot: SNAPSHOT },
  event: { ...ON_GRAPH, generation: GENERATION, sequence: SEQUENCE, previousRevision: REVISION, revision: REVISION, snapshot: SNAPSHOT },
  reset: { ...ON_GRAPH, reason: req({ kind: 'enum', values: ['overflow', 'generation-changed', 'snapshot-unavailable', 'service-stopping'] }) },
  closed: {
    ...ON_GRAPH,
    reason: req({ kind: 'enum', values: ['unsubscribed', 'access-revoked', 'graph-suspended', 'graph-unavailable'] }),
    code: opt(CODE),
  },
  refused: {
    ...ADDRESSED,
    subscriptionId: SUBSCRIPTION,
    graphId: opt(str(GRAPH_ID_RE, 'a graph ID')),
    error: req({ kind: 'object', fields: { code: req(CODE), message: req({ kind: 'string' }) } }),
  },
  control: {
    ...ADDRESSED,
    kind: req(str(/^[a-z][a-z-]{0,63}$/, 'a control kind')),
    graphId: opt(str(GRAPH_ID_RE, 'a graph ID')),
    subscriptionId: opt(str(SUBSCRIPTION_ID_RE, 'a subscription ID')),
  },
};

const CLIENT_FRAMES: Record<ClientFrame['type'], Fields> = {
  subscribe: { type: req({ kind: 'string' }), subscriptionId: SUBSCRIPTION, graphId: GRAPH },
  unsubscribe: { type: req({ kind: 'string' }), subscriptionId: SUBSCRIPTION },
};

function objectOf(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContractError(`${where} must be an object`, 'ORK_BAD_REQUEST', { field: where });
  }
  return value as Record<string, unknown>;
}

function typeOf<K extends string>(input: Record<string, unknown>, known: Record<K, Fields>): K {
  const type = input.type;
  if (typeof type !== 'string' || !Object.hasOwn(known, type)) {
    throw new ContractError('frame type is not one this contract knows', 'ORK_BAD_REQUEST', { field: 'type' });
  }
  return type as K;
}

function checkSnapshot(frame: Record<string, unknown>): void {
  const snapshot = frame.snapshot as Record<string, unknown> | undefined;
  if (snapshot === undefined) return;
  if (typeof snapshot !== 'object' || snapshot === null || !Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.problems)) {
    throw new ContractError('snapshot must carry nodes and problems', 'ORK_VALIDATION', { field: 'snapshot' });
  }
}

/** A client frame, strictly: the server refuses anything else. */
export function parseClientFrame(value: unknown): ClientFrame {
  const input = objectOf(value, 'frame');
  const type = typeOf(input, CLIENT_FRAMES);
  return checkFields(CLIENT_FRAMES[type], input, '') as unknown as ClientFrame;
}

/**
 * A server frame. `strict` to produce (an unknown key is a bug), `tolerant`
 * to consume (a newer v1 peer's additive field is dropped). An unknown frame
 * type refuses in both: a reader ignores it rather than guess.
 */
export function parseServerFrame(value: unknown, mode: 'strict' | 'tolerant' = 'tolerant'): ServerFrame {
  const input = objectOf(value, 'frame');
  const type = typeOf(input, SERVER_FRAMES);
  const frame = checkFields(SERVER_FRAMES[type], input, '', null, mode === 'tolerant');
  checkSnapshot(frame);
  return frame as unknown as ServerFrame;
}

// ── the reader's rules ────────────────────────────────────────────────

/** What a client shows for one graph: the last complete snapshot it applied, and where it stands. */
export interface StreamGraphState {
  graphId: string;
  subscriptionId: string;
  generation: string;
  sequence: number;
  revision: string;
  snapshot: StreamSnapshot;
  /** True once the chain broke: the state is still shown, but no event applies until a new snapshot. */
  stale: boolean;
}

/**
 * Identity a client callback captures when it is made: the connection, the
 * subscription and the graph it was for. `StreamConsumer.isCurrent` answers
 * whether a late reply carrying it may still apply.
 */
export interface StreamToken {
  connectionId: string | null;
  subscriptionId: string;
  graphId: string;
  /** Monotonic per consumer: a later subscription to the same graph is a different token. */
  incarnation: number;
}

/** What applying one frame did. */
export type Applied =
  | { kind: 'applied'; state: StreamGraphState }
  /** The frame is for a connection or subscription that is no longer current: dropped untouched. */
  | { kind: 'ignored'; why: string }
  /** The incremental state was discarded; take a new snapshot (a new subscription, or a new connection). */
  | { kind: 'resubscribe'; graphId: string; why: string; reconnect: boolean }
  /** The subscription ended for access or by request; do not resubscribe automatically. */
  | { kind: 'closed'; graphId: string; why: string; code?: string }
  /** A subscribe was refused before it began. */
  | { kind: 'refused'; graphId: string; code: string };

interface Live {
  token: StreamToken;
  awaitingSnapshot: boolean;
  dead: boolean;
}

/**
 * The client's stream rules, one place: a pure state machine over parsed
 * frames, with no socket of its own.
 *
 * - Only frames of the current connection (by `hello`) and of a live
 *   subscription apply; a frame from an abandoned connection or an ended or
 *   replaced subscription is ignored, never applied to its successor or to a
 *   different graph.
 * - A subscription's first frame must be its snapshot. Every event must name
 *   the connection's epoch, the snapshot's generation, exactly the next
 *   sequence and, as its previous revision, the revision shown. Anything else
 *   — a gap, a duplicate, a reorder, a revision mismatch, an epoch or
 *   generation change — discards the incremental state (it stays shown,
 *   marked stale) and asks for a resubscription. Nothing is partially
 *   continued and nothing is replayed.
 * - `control` frames never move graph state.
 * - A read answered over HTTP may replace the shown graph only if it is for
 *   the current token and describes exactly the shown revision: an older
 *   reply can never replace newer state, and a newer one waits for its
 *   event.
 */
export class StreamConsumer {
  private connection: { serviceId: string; epoch: string; connectionId: string } | null = null;
  private incarnation = 0;
  private readonly live = new Map<string, Live>(); // by subscription ID
  private readonly byGraph = new Map<string, string>(); // graph ID → live subscription ID
  private readonly states = new Map<string, StreamGraphState>(); // by graph ID

  /** The connection frames currently apply to, after its `hello`. */
  get connectionId(): string | null {
    return this.connection?.connectionId ?? null;
  }

  /** The shown state of a graph, if any. */
  state(graphId: string): StreamGraphState | undefined {
    return this.states.get(graphId);
  }

  /**
   * Start a subscription to `graphId` under a fresh subscription ID; any
   * earlier one for the same graph stops applying. The caller sends the
   * `subscribe` frame and keeps the token for its callbacks.
   */
  subscribe(graphId: string, subscriptionId: string): StreamToken {
    const previous = this.byGraph.get(graphId);
    if (previous !== undefined) this.live.delete(previous);
    this.incarnation += 1;
    const token: StreamToken = { connectionId: this.connectionId, subscriptionId, graphId, incarnation: this.incarnation };
    this.live.set(subscriptionId, { token, awaitingSnapshot: true, dead: false });
    this.byGraph.set(graphId, subscriptionId);
    const shown = this.states.get(graphId);
    if (shown !== undefined) shown.stale = true;
    return token;
  }

  /** Stop applying a graph's subscription (the caller may send `unsubscribe`). */
  forget(graphId: string): void {
    const id = this.byGraph.get(graphId);
    if (id !== undefined) this.live.delete(id);
    this.byGraph.delete(graphId);
  }

  /** Abandon the connection: nothing from it applies again; every graph needs a new snapshot. */
  abandon(): void {
    this.connection = null;
    this.live.clear();
    this.byGraph.clear();
    for (const state of this.states.values()) state.stale = true;
  }

  /** May a callback that captured `token` still apply its reply? */
  isCurrent(token: StreamToken): boolean {
    const live = this.live.get(token.subscriptionId);
    return (
      live !== undefined &&
      !live.dead &&
      live.token.incarnation === token.incarnation &&
      live.token.graphId === token.graphId &&
      this.connection !== null &&
      token.connectionId === this.connection.connectionId &&
      this.byGraph.get(token.graphId) === token.subscriptionId
    );
  }

  /**
   * A read reply (an HTTP envelope's graph identity) may replace the shown
   * graph only for a current token, the same graph and generation, and
   * exactly the shown revision. Anything else is ignored.
   */
  acceptRead(token: StreamToken, answer: { graphId?: string; generation?: string; revision?: string }): boolean {
    if (!this.isCurrent(token) || answer.graphId !== token.graphId) return false;
    const shown = this.states.get(token.graphId);
    if (shown === undefined || shown.stale || shown.subscriptionId !== token.subscriptionId) return false;
    return answer.generation === shown.generation && answer.revision === shown.revision;
  }

  /** Apply one frame (parse it first with `parseServerFrame`). */
  apply(frame: ServerFrame): Applied {
    if (frame.type === 'hello') {
      if (this.connection !== null) return { kind: 'ignored', why: 'a second hello on one connection' };
      this.connection = { serviceId: frame.serviceId, epoch: frame.epoch, connectionId: frame.connectionId };
      // Subscriptions made before the hello belong to this connection.
      for (const live of this.live.values()) if (live.token.connectionId === null) live.token.connectionId = frame.connectionId;
      return { kind: 'ignored', why: 'hello' };
    }
    const connection = this.connection;
    if (connection === null || frame.connectionId !== connection.connectionId || frame.serviceId !== connection.serviceId) {
      return { kind: 'ignored', why: 'not the current connection' };
    }
    if (frame.type === 'control') return { kind: 'ignored', why: 'control frames never move graph state' };
    if (frame.epoch !== connection.epoch) {
      // A different epoch on one connection: nothing on it can be trusted any more.
      const graphs = [...this.byGraph.keys()];
      this.abandon();
      return { kind: 'resubscribe', graphId: graphs[0] ?? (frame as { graphId?: string }).graphId ?? '', why: 'epoch changed', reconnect: true };
    }
    const live = this.live.get(frame.subscriptionId);
    if (live === undefined || live.dead) return { kind: 'ignored', why: 'not a live subscription' };
    const graphId = live.token.graphId;
    if (frame.type === 'refused') {
      this.end(live);
      return { kind: 'refused', graphId, code: frame.error.code };
    }
    if (frame.graphId !== graphId) return this.discard(live, 'a frame named a different graph');
    switch (frame.type) {
      case 'snapshot': {
        if (!live.awaitingSnapshot) return this.discard(live, 'a second snapshot on one subscription');
        live.awaitingSnapshot = false;
        const state: StreamGraphState = {
          graphId,
          subscriptionId: frame.subscriptionId,
          generation: frame.generation,
          sequence: frame.sequence,
          revision: frame.revision,
          snapshot: frame.snapshot,
          stale: false,
        };
        this.states.set(graphId, state);
        return { kind: 'applied', state };
      }
      case 'event': {
        const shown = this.states.get(graphId);
        if (live.awaitingSnapshot || shown === undefined || shown.subscriptionId !== frame.subscriptionId) {
          return this.discard(live, 'an event before the snapshot');
        }
        if (frame.generation !== shown.generation) return this.discard(live, 'generation changed');
        if (frame.sequence <= shown.sequence) return this.discard(live, 'duplicate or reordered sequence');
        if (frame.sequence !== shown.sequence + 1) return this.discard(live, 'sequence gap');
        if (frame.previousRevision !== shown.revision) return this.discard(live, 'previous revision mismatch');
        const state: StreamGraphState = { ...shown, sequence: frame.sequence, revision: frame.revision, snapshot: frame.snapshot };
        this.states.set(graphId, state);
        return { kind: 'applied', state };
      }
      case 'reset':
        return this.discard(live, `reset: ${frame.reason}`);
      case 'closed': {
        this.end(live);
        return { kind: 'closed', graphId, why: frame.reason, ...(frame.code === undefined ? {} : { code: frame.code }) };
      }
    }
  }

  private end(live: Live): void {
    live.dead = true;
    if (this.byGraph.get(live.token.graphId) === live.token.subscriptionId) this.byGraph.delete(live.token.graphId);
    const shown = this.states.get(live.token.graphId);
    if (shown !== undefined) shown.stale = true;
  }

  private discard(live: Live, why: string): Applied {
    this.end(live);
    return { kind: 'resubscribe', graphId: live.token.graphId, why, reconnect: false };
  }
}
