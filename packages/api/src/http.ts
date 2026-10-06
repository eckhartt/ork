import { randomBytes } from 'node:crypto';
import {
  CAPABILITIES_ROUTE,
  GRAPHS_ROUTE,
  GRAPH_ID_RE,
  OPERATIONS,
  httpStatusOf,
  isOperationName,
  successEnvelope,
  type Capabilities,
  type OperationName,
  type OperationSpec,
  type Receipt,
  OPERATION_ID_RE,
  STREAM_PROTOCOL,
  STREAM_ROUTE,
  STREAM_TICKETS_ROUTE,
  ticketFromProtocols,
} from '@ork/core/remote';
import { OrkError } from '@ork/core/types';
import type { Authorizer, GraphDirectory } from './access.js';
import type { AccessNeed, Principal } from './credentials.js';
import type { GraphService } from './graphService.js';
import { AdmissionController, type AdmissionTicket } from './admission.js';
import { Refusal, asRefusal, refusalEnvelope } from './refusal.js';
import type { StreamConnection, StreamHub } from './streams.js';
import type { StreamTickets } from './streamTickets.js';

/**
 * HTTP ingress for the v1 contract (specification `01M44SZ5ZZ` §4):
 * authenticated capabilities and graph discovery, and the graph operations
 * and receipt lookups GraphService serves.
 *
 * Bound to loopback only, behind the HTTPS tunnel. In order, every request:
 *
 * 1. must name an allowed `Host` (the exact bound loopback authority or a
 *    configured external host) and, if it carries an `Origin`, an allowed one
 *    — `null` never is;
 * 2. is admitted only while the service-wide in-flight bound has room, and
 *    carries no query string and no oversized declared body;
 * 3. authenticates its bearer key (unknown, malformed and revoked keys all
 *    refuse alike), then is admitted only while that principal's in-flight
 *    bound has room;
 * 4. is routed only among the contract's v1 routes. A graph operation route
 *    checks the catalogue tier (a read-only key cannot reach a write), the
 *    graph's availability and a bounded strict JSON body, and is dispatched
 *    to GraphService only if it serves that operation; any other catalogue
 *    operation refuses `ORK_CAPABILITY_UNSUPPORTED`. There is no
 *    administrator, filesystem, process or ATC route at all — a request for
 *    one is an unknown route;
 * 5. rechecks the credential (and graph) immediately before its answer is
 *    delivered — data, a receipt, a write's outcome or a refusal carrying
 *    current content alike — so a key revoked or a graph suspended while the
 *    answer was being prepared gets a refusal, not the data. A write that
 *    crossed its cutoff stays committed and keeps its receipt; only its
 *    delivery is refused.
 *
 * The snapshot stream has two routes beside these. `POST
 * STREAM_TICKETS_ROUTE` is an ordinary authenticated route (read tier, an
 * empty object, a required allowed `Origin`) answering a memory-only ticket.
 * `GET STREAM_ROUTE` is the WebSocket upgrade, handled before routing: no
 * bearer key, only a ticket in the subprotocol list, redeemed against the
 * request's `Origin` (see `upgrade` below and `streams.ts`).
 *
 * Answers are contract envelopes with fixed, safe messages: no server path,
 * no internal error text. The log receives one record per request — request
 * ID, method, route template, status, code, credential ID and duration —
 * never a header, query string, body, token or untrusted path.
 */

export interface IngressLimits {
  /** Request bodies; the contract's `requestBytes`. */
  requestBytes: number;
  /** Requests in flight across the service. */
  maxInFlight: number;
  /** Requests in flight per principal (actor). */
  maxInFlightPerPrincipal: number;
}

export const DEFAULT_INGRESS_LIMITS: Readonly<IngressLimits> = Object.freeze({
  requestBytes: 1024 * 1024,
  maxInFlight: 64,
  maxInFlightPerPrincipal: 8,
});

/** One sanitized line per request. */
export interface IngressLogRecord {
  requestId: string;
  at: string;
  method: 'GET' | 'POST' | 'OTHER';
  /** The matched route template, or `unmatched`. Never the request path. */
  route: string;
  status: number;
  code?: string;
  credentialId?: string;
  durationMs: number;
}

/** A request's view for the test-control hook. */
export interface RespondPoint {
  route: string;
  principal: Principal;
}

export interface HttpIngressOptions {
  serviceId: string;
  /** Loopback only: `127.0.0.1`, `::1` or `localhost`. */
  hostname?: string;
  /** 0 allocates a free port. */
  port?: number;
  /** External Host values the tunnel presents, e.g. `ork.example.com`. The bound loopback authority is always allowed. */
  allowedHosts?: readonly string[];
  /** Origins allowed to call; requests without an Origin (CLI, native) are allowed. */
  allowedOrigins?: readonly string[];
  authorizer: Authorizer;
  directory: GraphDirectory;
  capabilities: Capabilities;
  /** The graph operations and receipts served. Absent: every graph operation is unsupported. */
  graphs?: GraphService;
  limits?: Partial<IngressLimits>;
  /**
   * The service's shared admission controller, so HTTP and MCP count
   * against one service-wide and one per-principal bound. Absent: this
   * ingress bounds itself alone, from `limits`.
   */
  admission?: AdmissionController;
  log?: (record: IngressLogRecord) => void;
  /** Test control: awaited after the answer is prepared and before the final recheck. */
  beforeRespond?: (point: RespondPoint) => void | Promise<void>;
  /**
   * The snapshot-plus-event stream (`streams.ts`): ticket issuance at
   * `STREAM_TICKETS_ROUTE` and the WebSocket upgrade at `STREAM_ROUTE`.
   * Absent: both routes answer `ORK_CAPABILITY_UNSUPPORTED`.
   */
  streams?: { tickets: StreamTickets; hub: StreamHub };
}

/** What a stream socket carries between upgrade and close. */
interface StreamSocketData {
  principal: Principal;
  connection?: StreamConnection;
}

/** A client stream frame is small: a subscribe or an unsubscribe. */
const STREAM_CLIENT_FRAME_BYTES = 16 * 1024;

export interface HttpIngress {
  readonly url: string;
  readonly port: number;
  readonly hostname: string;
  stop(): Promise<void>;
}

export const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);

const routeOf = (graph: boolean, kind: 'operation' | 'receipt'): string =>
  graph ? `${GRAPHS_ROUTE}/{graphId}/operations/{${kind === 'operation' ? 'operation' : 'operationId'}}` : 'unmatched';

/** What a route answers: the result, and for a graph operation the envelope fields it describes. */
interface Answer {
  result: unknown;
  graphId?: string;
  generation?: string;
  revision?: string;
  receipt?: Receipt;
}

interface Routed {
  route: string;
  need: AccessNeed;
  graphId?: string;
  answer: (principal: Principal, body: Record<string, unknown> | null, req: Request) => Promise<Answer>;
}

/** Read a request body up to `limit` bytes; one byte more is a refusal, and the rest is never read. */
export async function boundedBody(req: Request, limit: number): Promise<string> {
  if (req.body === null) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Refusal('ORK_LIMIT', 'body-too-large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function startHttpIngress(options: HttpIngressOptions): HttpIngress {
  const hostname = options.hostname ?? '127.0.0.1';
  if (!LOOPBACK.has(hostname)) {
    throw new OrkError(`the API binds loopback only, behind the HTTPS tunnel; ${hostname} is not loopback`, 'ORK_VALIDATION');
  }
  const limits: IngressLimits = { ...DEFAULT_INGRESS_LIMITS, ...options.limits };
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  if (allowedOrigins.has('null')) throw new OrkError('the null origin is never allowed', 'ORK_VALIDATION');
  const external = new Set((options.allowedHosts ?? []).map((h) => h.toLowerCase()));
  const { authorizer, directory, capabilities, serviceId, graphs } = options;
  const admission = options.admission ?? new AdmissionController(limits);
  let allowedHosts = new Set<string>();

  const log = (record: IngressLogRecord): void => {
    try {
      options.log?.(record);
    } catch {
      // Logging never changes an outcome.
    }
  };

  const json = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...extra,
      },
    });

  const refuse = (refusal: Refusal): Response => {
    const status = httpStatusOf(refusal.code, refusal.limit);
    const body = refusalEnvelope(serviceId, refusal);
    return json(status, body, refusal.code === 'ORK_UNAUTHENTICATED' ? { 'www-authenticate': 'Bearer realm="ork"' } : {});
  };

  /** Match a path to a v1 route. Unknown routes refuse; nothing here dispatches anything but discovery. */
  const route = (method: string, path: string): Routed => {
    if (path === CAPABILITIES_ROUTE) {
      if (method !== 'GET') throw new Refusal('ORK_BAD_REQUEST', 'method');
      return { route: CAPABILITIES_ROUTE, need: 'read', answer: async () => ({ result: capabilities }) };
    }
    if (path === STREAM_TICKETS_ROUTE) {
      if (method !== 'POST') throw new Refusal('ORK_BAD_REQUEST', 'method');
      return {
        route: STREAM_TICKETS_ROUTE,
        need: 'read',
        answer: async (principal, body, req) => {
          if (options.streams === undefined) throw new Refusal('ORK_CAPABILITY_UNSUPPORTED', 'operation-not-served');
          if (body === null || Object.keys(body).length > 0) throw new Refusal('ORK_BAD_REQUEST', 'unknown-field');
          // A ticket is bound to the Origin that asked for it; a stream needs one (already checked allowed).
          const origin = req.headers.get('origin');
          if (origin === null) throw new Refusal('ORK_SCOPE_DENIED', 'origin-required');
          try {
            return { result: options.streams.tickets.mint(principal, origin) };
          } catch (err) {
            if ((err as OrkError).code === 'ORK_LIMIT') throw new Refusal('ORK_LIMIT', 'stream-tickets', 'admission');
            throw err;
          }
        },
      };
    }
    if (path === GRAPHS_ROUTE) {
      if (method !== 'GET') throw new Refusal('ORK_BAD_REQUEST', 'method');
      return { route: GRAPHS_ROUTE, need: 'read', answer: async () => ({ result: { graphs: directory.list() } }) };
    }
    const parts = path.split('/');
    // ['', 'v1', 'graphs', graphId, 'operations', name]
    if (parts.length === 6 && `/${parts[1]}/${parts[2]}` === GRAPHS_ROUTE && parts[4] === 'operations') {
      const graphId = parts[3]!;
      const name = parts[5]!;
      if (!GRAPH_ID_RE.test(graphId)) throw new Refusal('ORK_NOT_FOUND', 'route');
      if (method === 'POST') {
        if (!isOperationName(name) || (OPERATIONS[name] as OperationSpec).scope !== 'graph') {
          throw new Refusal('ORK_BAD_REQUEST', 'unknown-operation');
        }
        const op: OperationSpec = OPERATIONS[name as OperationName];
        return {
          route: routeOf(true, 'operation'),
          need: op.tier,
          graphId,
          answer: async (principal, body) => {
            if (graphs === undefined || !graphs.serves(name)) throw new Refusal('ORK_CAPABILITY_UNSUPPORTED', 'operation-not-served');
            return graphs.invoke(principal, graphId, name as OperationName, body);
          },
        };
      }
      if (method === 'GET') {
        if (!OPERATION_ID_RE.test(name)) throw new Refusal('ORK_NOT_FOUND', 'route');
        return {
          route: routeOf(true, 'receipt'),
          need: 'read',
          graphId,
          answer: async () => {
            if (graphs === undefined || !graphs.serves('operationStatus')) throw new Refusal('ORK_CAPABILITY_UNSUPPORTED', 'operation-not-served');
            return graphs.receipt(graphId, name);
          },
        };
      }
      throw new Refusal('ORK_BAD_REQUEST', 'method');
    }
    throw new Refusal('ORK_NOT_FOUND', 'route');
  };

  const handle = async (req: Request): Promise<{ response: Response; route: string; credentialId?: string; code?: string }> => {
    let routeName = 'unmatched';
    let credentialId: string | undefined;
    let ticket: AdmissionTicket | null = null;
    let delivery: { principal: Principal; routed: Routed } | null = null;
    try {
      const host = (req.headers.get('host') ?? '').toLowerCase();
      if (!allowedHosts.has(host)) throw new Refusal('ORK_BAD_REQUEST', 'host-not-allowed');
      const origin = req.headers.get('origin');
      if (origin !== null && (origin === 'null' || !allowedOrigins.has(origin))) {
        throw new Refusal('ORK_SCOPE_DENIED', 'origin-not-allowed');
      }
      ticket = admission.enter();

      const url = new URL(req.url);
      if (url.search !== '' || req.url.includes('#')) throw new Refusal('ORK_BAD_REQUEST', 'query-not-accepted');
      const declared = req.headers.get('content-length');
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limits.requestBytes)) {
        throw new Refusal('ORK_LIMIT', 'body-too-large');
      }

      const authorization = req.headers.get('authorization');
      const bearer = authorization !== null && /^Bearer [^\s]+$/.test(authorization) ? authorization.slice(7) : null;
      const principal = authorizer.authenticate(bearer);
      credentialId = principal.credentialId;
      ticket.principal(principal.actorId);

      const routed = route(req.method, url.pathname);
      routeName = routed.route;
      authorizer.requireTier(principal, routed.need);
      if (routed.graphId !== undefined) authorizer.requireGraph(routed.graphId);
      let body: Record<string, unknown> | null = null;
      if (req.method === 'GET') {
        if ((declared !== null && declared !== '0') || req.headers.has('transfer-encoding')) {
          throw new Refusal('ORK_BAD_REQUEST', 'body-not-accepted');
        }
      } else {
        const text = await boundedBody(req, limits.requestBytes);
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new Refusal('ORK_BAD_REQUEST', 'malformed-json');
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Refusal('ORK_BAD_REQUEST', 'not-an-object');
        }
        body = parsed as Record<string, unknown>;
      }
      delivery = { principal, routed };
      const answer = await routed.answer(principal, body, req);
      await options.beforeRespond?.({ route: routeName, principal });
      // Deliver only to a key that is still valid now, for a graph still available now.
      authorizer.recheck(principal, routed.need, routed.graphId);
      const { receipt, ...fields } = answer;
      return {
        response: json(200, successEnvelope({ serviceId, ...fields, ...(receipt === undefined ? {} : { receipt }) })),
        route: routeName,
        credentialId,
      };
    } catch (err) {
      let refusal = asRefusal(err, delivery?.routed.graphId);
      if (delivery !== null) {
        // A refusal after dispatch may carry a receipt or current content: it too is delivered only under current access.
        try {
          if (refusal.graph !== undefined || refusal.details !== undefined) await options.beforeRespond?.({ route: routeName, principal: delivery.principal });
          authorizer.recheck(delivery.principal, delivery.routed.need, delivery.routed.graphId);
        } catch (denied) {
          refusal = asRefusal(denied);
        }
      }
      return { response: refuse(refusal), route: routeName, credentialId, code: refusal.code };
    } finally {
      ticket?.leave();
    }
  };

  /**
   * The stream upgrade, strictly: an allowed Host; `GET` with a WebSocket
   * upgrade and no query string; a present, allowed, non-null `Origin`; and
   * a ticket in the subprotocol list, redeemed (and so spent) against that
   * Origin and this epoch with the key rechecked. No bearer key is accepted
   * here and nothing about the ticket is logged. Only then does the socket
   * open, as one connection of the hub.
   */
  const upgrade = (req: Request, server: Bun.Server<StreamSocketData>): { response?: Response; credentialId?: string; code?: string } => {
    try {
      const host = (req.headers.get('host') ?? '').toLowerCase();
      if (!allowedHosts.has(host)) throw new Refusal('ORK_BAD_REQUEST', 'host-not-allowed');
      if (req.method !== 'GET' || (req.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
        throw new Refusal('ORK_BAD_REQUEST', 'upgrade-required');
      }
      const url = new URL(req.url);
      if (url.search !== '' || req.url.includes('#')) throw new Refusal('ORK_BAD_REQUEST', 'query-not-accepted');
      const origin = req.headers.get('origin');
      if (origin === null || origin === 'null' || !allowedOrigins.has(origin)) throw new Refusal('ORK_SCOPE_DENIED', 'origin-not-allowed');
      const streams = options.streams;
      if (streams === undefined) throw new Refusal('ORK_CAPABILITY_UNSUPPORTED', 'operation-not-served');
      const principal = streams.tickets.redeem(ticketFromProtocols(req.headers.get('sec-websocket-protocol')), origin);
      try {
        streams.hub.admit(principal);
      } catch (err) {
        const code = (err as OrkError).code;
        throw code === 'ORK_LIMIT' ? new Refusal('ORK_LIMIT', 'stream-connections', 'admission') : new Refusal('ORK_UNAVAILABLE', 'stopping');
      }
      const upgraded = server.upgrade(req, { data: { principal }, headers: { 'sec-websocket-protocol': STREAM_PROTOCOL } });
      if (!upgraded) throw new Refusal('ORK_BAD_REQUEST', 'upgrade-failed');
      return { credentialId: principal.credentialId };
    } catch (err) {
      const refusal = asRefusal(err);
      return { response: refuse(refusal), code: refusal.code };
    }
  };

  /** The request's path, or null when its URL does not parse — `handle` refuses that with an envelope. */
  const pathOf = (req: Request): string | null => {
    try {
      return new URL(req.url).pathname;
    } catch {
      return null;
    }
  };

  const server = Bun.serve<StreamSocketData>({
    hostname,
    port: options.port ?? 0,
    // A backstop above the contract limit; the handler refuses first and with an envelope.
    maxRequestBodySize: limits.requestBytes * 4,
    development: false,
    async fetch(req, server) {
      const started = performance.now();
      const requestId = randomBytes(8).toString('hex');
      if (pathOf(req) === STREAM_ROUTE) {
        const outcome = upgrade(req, server);
        log({
          requestId,
          at: new Date().toISOString(),
          method: req.method === 'GET' || req.method === 'POST' ? req.method : 'OTHER',
          route: STREAM_ROUTE,
          status: outcome.response?.status ?? 101,
          ...(outcome.code === undefined ? {} : { code: outcome.code }),
          ...(outcome.credentialId === undefined ? {} : { credentialId: outcome.credentialId }),
          durationMs: Math.round(performance.now() - started),
        });
        return outcome.response;
      }
      const outcome = await handle(req);
      log({
        requestId,
        at: new Date().toISOString(),
        method: req.method === 'GET' || req.method === 'POST' ? req.method : 'OTHER',
        route: outcome.route,
        status: outcome.response.status,
        ...(outcome.code === undefined ? {} : { code: outcome.code }),
        ...(outcome.credentialId === undefined ? {} : { credentialId: outcome.credentialId }),
        durationMs: Math.round(performance.now() - started),
      });
      return outcome.response;
    },
    error() {
      return refuse(new Refusal('ORK_UNAVAILABLE', 'internal'));
    },
    websocket: {
      maxPayloadLength: STREAM_CLIENT_FRAME_BYTES,
      open(ws) {
        const hub = options.streams?.hub;
        if (hub === undefined) return ws.close(1011, 'unavailable');
        ws.data.connection = hub.connect(ws.data.principal, ws);
      },
      message(ws, message) {
        const connection = ws.data.connection;
        if (connection === undefined) return;
        if (typeof message !== 'string') return connection.terminate(1003, 'protocol');
        void connection.receive(message);
      },
      drain(ws) {
        ws.data.connection?.drain();
      },
      close(ws) {
        ws.data.connection?.terminate();
      },
    },
  });
  const port = server.port!;
  const authority = hostname === '::1' ? `[::1]:${port}` : `${hostname}:${port}`;
  allowedHosts = new Set([authority, ...external]);
  return {
    url: `http://${authority}`,
    port,
    hostname,
    stop: async () => {
      await server.stop(true);
    },
  };
}
