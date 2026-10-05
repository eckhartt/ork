import { randomBytes } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode as RpcErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  CONTRACT_VERSION,
  ContractError,
  ERROR_CODES,
  GENERATION_RE,
  GRAPH_ID_RE,
  NODE_ID_RE,
  OPERATIONS,
  OPERATION_ID_RE,
  RECEIPT_STATES,
  REVISION_RE,
  SERVICE_ID_RE,
  httpStatusOf,
  isOperationName,
  mcpToolFields,
  mcpToolName,
  successEnvelope,
  validateArgs,
  type Capabilities,
  type Envelope,
  type Fields,
  type OperationName,
  type OperationSpec,
  type Spec,
} from '@ork/core/remote';
import { OrkError } from '@ork/core/types';
import type { Authorizer, GraphDirectory } from './access.js';
import type { AccessNeed, Principal } from './credentials.js';
import type { GraphService } from './graphService.js';
import { DEFAULT_INGRESS_LIMITS, LOOPBACK, boundedBody, type IngressLimits, type RespondPoint } from './http.js';
import { Refusal, asRefusal, refusalEnvelope, safeMessage } from './refusal.js';

/**
 * The MCP adapter (specification `01M44SZ5ZZ` §4; ticket `01M44WQWSW`): the
 * operations GraphService serves, as MCP tools over the pinned SDK's
 * streamable-HTTP transport.
 *
 * **Protocol.** The SDK owns JSON-RPC parsing, initialization and version
 * negotiation, the `MCP-Protocol-Version` header, `tools/list`, `tools/call`
 * and notification handling; nothing here parses MCP by hand. The transport
 * is stateless (no `Mcp-Session-Id`): every HTTP request authenticates on
 * its own and gets a fresh SDK server, so no session outlives or crosses a
 * principal. Answers are JSON, not SSE; there is no server-initiated stream,
 * so `GET` and `DELETE` answer 405. A JSON-RPC notification is accepted
 * (202) and, having no tool handler, never executes anything — a
 * `tools/call` sent as a notification is ignored, not run unacknowledged.
 * JSON-RPC batches are refused before the SDK sees them: the protocol
 * versions that define tools no longer have them, and one HTTP request is
 * one admission.
 *
 * **Tools.** Exactly the advertised operations GraphService serves, named
 * `ork_` plus the catalogue name in snake case. Input schemas are the
 * RemoteContract's `mcpToolFields` rendered as JSON Schema — `graphId` is a
 * required argument of every graph tool and of `ork_operation_status` —
 * and every tool's output schema is the contract envelope. Any other tool
 * name is a protocol error before anything is dispatched: there is no
 * generic daemon RPC, administrator, filesystem, process or ATC tool.
 *
 * **Answers.** A tool's answer is the same strict contract envelope the
 * HTTP adapter sends, as `structuredContent` and as its JSON text. A service
 * refusal is a tool error (`isError`) carrying the same code, message and
 * details as HTTP, built by the same mapping (`refusal.ts`). Transport and
 * authentication failures stay protocol errors: HTTP status with a JSON-RPC
 * error body, and `WWW-Authenticate` on 401.
 *
 * **Who is calling.** A request is admitted only for a principal its
 * `PrincipalCarrier` authenticated and the shared authorizer then confirmed
 * against current credential state. Looking like MCP grants nothing. Each
 * call checks the operation's tier and the graph's availability, dispatches
 * to the shared GraphService, and rechecks access immediately before its
 * answer is delivered — exactly as HTTP does. The only carrier so far is
 * the named-key bearer carrier, which cannot serve a hosted connector: an
 * ingress that names an external host refuses to start until an OAuth
 * carrier exists. Production composition does not start this ingress.
 *
 * **Logs** get one record per HTTP request — request ID, route template,
 * status, a fixed JSON-RPC method label, the tool name only if it is one of
 * ours, the service code, credential ID and duration — never a header,
 * body, argument, token or SDK error text.
 */

export const MCP_PATH = '/mcp';

const SERVER_INFO = { name: 'ork', version: `contract-${CONTRACT_VERSION}` } as const;

// ── the carrier boundary ─────────────────────────────────────────────

/**
 * How a request proves who it is. A carrier authenticates the request's
 * credential and returns the principal; it never reads the body and never
 * infers a principal from the request's shape.
 */
export interface PrincipalCarrier {
  /** A label for the credential kind, e.g. `named-key`. */
  readonly kind: string;
  /**
   * May this carrier admit an external hosted connector? Only OAuth may
   * (specification §3), and it is not wired yet; every carrier here says no.
   */
  readonly hosted: boolean;
  /** Throws `ORK_UNAUTHENTICATED`. */
  authenticate(req: Request): Principal;
}

/** A named key presented as `Authorization: Bearer`. Loopback and disposable use only: never a hosted connector. */
export function namedKeyCarrier(authorizer: Authorizer): PrincipalCarrier {
  return {
    kind: 'named-key',
    hosted: false,
    authenticate(req) {
      const authorization = req.headers.get('authorization');
      const bearer = authorization !== null && /^Bearer [^\s]+$/.test(authorization) ? authorization.slice(7) : null;
      return authorizer.authenticate(bearer);
    },
  };
}

// ── schemas, from the contract ───────────────────────────────────────

type JsonSchema = Record<string, unknown>;

const pattern = (re: RegExp): string => {
  if (re.flags !== '') throw new OrkError(`a contract pattern with flags cannot be a JSON Schema pattern: ${re}`, 'ORK_VALIDATION');
  return re.source;
};

/** One contract spec as JSON Schema. The contract stays the validator; this is its description. */
export function jsonSchemaOf(spec: Spec): JsonSchema {
  switch (spec.kind) {
    case 'string': {
      const out: JsonSchema = { type: 'string' };
      const patterns = [...(spec.pattern ? [pattern(spec.pattern)] : []), ...(spec.nonblank ? ['\\S'] : [])];
      if (patterns.length === 1) out.pattern = patterns[0];
      if (patterns.length > 1) out.allOf = patterns.map((p) => ({ pattern: p }));
      if (spec.nonempty) out.minLength = 1;
      if (spec.describe) out.description = spec.describe;
      return out;
    }
    case 'boolean':
      return { type: 'boolean' };
    case 'integer':
      return { type: 'integer', minimum: spec.min, maximum: spec.max };
    case 'enum':
      return { type: 'string', enum: [...spec.values] };
    case 'set':
      return { type: 'array', items: jsonSchemaOf(spec.of), minItems: 1 };
    case 'list':
      return { type: 'array', items: jsonSchemaOf(spec.of), ...(spec.nonempty ? { minItems: 1 } : {}) };
    case 'record': {
      const names: JsonSchema = { pattern: pattern(spec.key) };
      if (spec.reservedKeys !== undefined && spec.reservedKeys.length > 0) names.not = { enum: [...spec.reservedKeys] };
      return {
        type: 'object',
        propertyNames: names,
        additionalProperties: jsonSchemaOf(spec.value),
        ...(spec.nonempty ? { minProperties: 1 } : {}),
      };
    }
    case 'object':
      return objectSchemaOf(spec.fields);
    case 'nullable':
      return { anyOf: [jsonSchemaOf(spec.of), { type: 'null' }] };
    case 'json':
      return {};
  }
}

/** Named fields as a closed object schema: required and precondition fields are required, unknown keys refuse. */
export function objectSchemaOf(fields: Fields): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [name, field] of Object.entries(fields)) {
    properties[name] = {
      ...jsonSchemaOf(field.spec),
      ...(field.doc ? { description: field.doc } : {}),
      ...(field.default === undefined ? {} : { default: field.default }),
    };
    if ((field.required || field.precondition) && field.default === undefined) required.push(name);
  }
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false };
}

const str = (re: RegExp): JsonSchema => ({ type: 'string', pattern: pattern(re) });

/** The contract receipt (`parseReceipt`'s fields). */
const RECEIPT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    operationId: str(OPERATION_ID_RE),
    graphId: str(GRAPH_ID_RE),
    generation: str(GENERATION_RE),
    state: { type: 'string', enum: [...RECEIPT_STATES] },
    changed: { type: 'boolean' },
    affectedIds: { type: 'array', items: str(NODE_ID_RE) },
    revision: str(REVISION_RE),
    errorCode: { type: 'string', pattern: '^ORK_[A-Z0-9_]{1,64}$' },
  },
  required: ['operationId', 'graphId', 'generation', 'state', 'affectedIds'],
  additionalProperties: false,
};

/**
 * Every tool's output: the contract envelope as this service produces it
 * (`successEnvelope`/`failureEnvelope`, strict). Success carries `result`,
 * failure carries `error` with one of the contract's codes.
 */
export const ENVELOPE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    contractVersion: { type: 'integer', const: CONTRACT_VERSION },
    serviceId: str(SERVICE_ID_RE),
    ok: { type: 'boolean' },
    graphId: str(GRAPH_ID_RE),
    generation: str(GENERATION_RE),
    revision: str(REVISION_RE),
    result: {},
    error: {
      type: 'object',
      properties: {
        code: { type: 'string', enum: Object.keys(ERROR_CODES) },
        message: { type: 'string' },
        details: { type: 'object' },
      },
      required: ['code', 'message'],
      additionalProperties: false,
    },
    receipt: RECEIPT_SCHEMA,
  },
  required: ['contractVersion', 'serviceId', 'ok'],
  oneOf: [
    { properties: { ok: { const: true } }, required: ['result'], not: { required: ['error'] } },
    { properties: { ok: { const: false } }, required: ['error'], not: { required: ['result'] } },
  ],
  additionalProperties: false,
};

/** One operation as an MCP tool. */
export function mcpTool(name: OperationName): Tool {
  const op: OperationSpec = OPERATIONS[name];
  return {
    name: mcpToolName(name),
    description: op.doc,
    inputSchema: objectSchemaOf(mcpToolFields(name)) as Tool['inputSchema'],
    outputSchema: ENVELOPE_SCHEMA as Tool['outputSchema'],
    annotations: { readOnlyHint: op.tier === 'read', destructiveHint: false, openWorldHint: false },
  };
}

/** The operations that are tools: advertised in capabilities and served by GraphService. */
export function mcpOperations(capabilities: Capabilities, graphs: GraphService): OperationName[] {
  return capabilities.operations.filter((name): name is OperationName => isOperationName(name) && graphs.serves(name));
}

// ── the ingress ──────────────────────────────────────────────────────

/** One sanitized line per request. */
export interface McpLogRecord {
  requestId: string;
  at: string;
  method: 'GET' | 'POST' | 'DELETE' | 'OTHER';
  /** `/mcp`, or `unmatched`. Never the request path. */
  route: string;
  status: number;
  /** A fixed label for the JSON-RPC message, never the caller's text. */
  rpc?: 'initialize' | 'tools/list' | 'tools/call' | 'ping' | 'notification' | 'response' | 'other';
  /** The tool called, only if it is one this adapter lists. */
  tool?: string;
  code?: string;
  credentialId?: string;
  durationMs: number;
}

export interface McpIngressOptions {
  serviceId: string;
  /** Loopback only: `127.0.0.1`, `::1` or `localhost`. */
  hostname?: string;
  /** 0 allocates a free port. */
  port?: number;
  /**
   * External Host values. Naming any requires a carrier that may admit a
   * hosted connector, and none exists until OAuth is wired: the ingress
   * refuses to start.
   */
  allowedHosts?: readonly string[];
  /** Origins allowed to call; requests without an Origin are allowed. */
  allowedOrigins?: readonly string[];
  /** How a request proves its principal. Required: there is no default carrier. */
  carrier: PrincipalCarrier;
  authorizer: Authorizer;
  directory: GraphDirectory;
  capabilities: Capabilities;
  graphs: GraphService;
  limits?: Partial<IngressLimits>;
  log?: (record: McpLogRecord) => void;
  /** Test control: awaited after a tool's answer is prepared and before the final recheck. */
  beforeRespond?: (point: RespondPoint) => void | Promise<void>;
}

export interface McpIngress {
  readonly url: string;
  readonly port: number;
  readonly hostname: string;
  /** The tool names served. */
  readonly tools: readonly string[];
  stop(): Promise<void>;
}

const RPC_LABELS = new Set(['initialize', 'tools/list', 'tools/call', 'ping']);

/** A pre-transport refusal, as a JSON-RPC error with the service code in `data`. */
function rpcRefusal(refusal: Refusal): Response {
  const status = httpStatusOf(refusal.code, refusal.limit);
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: safeMessage(refusal), data: { code: refusal.code } }, id: null }),
    {
      status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(refusal.code === 'ORK_UNAUTHENTICATED' ? { 'www-authenticate': 'Bearer realm="ork"' } : {}),
      },
    },
  );
}

function rpcError(status: number, code: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
  });
}

export function startMcpIngress(options: McpIngressOptions): McpIngress {
  const hostname = options.hostname ?? '127.0.0.1';
  if (!LOOPBACK.has(hostname)) {
    throw new OrkError(`the MCP adapter binds loopback only; ${hostname} is not loopback`, 'ORK_VALIDATION');
  }
  const external = new Set((options.allowedHosts ?? []).map((h) => h.toLowerCase()));
  if (external.size > 0 && !options.carrier.hosted) {
    throw new OrkError('hosted MCP is unavailable until OAuth authentication is wired', 'ORK_UNAVAILABLE');
  }
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  if (allowedOrigins.has('null')) throw new OrkError('the null origin is never allowed', 'ORK_VALIDATION');
  const limits: IngressLimits = { ...DEFAULT_INGRESS_LIMITS, ...options.limits };
  const { serviceId, carrier, authorizer, directory, capabilities, graphs } = options;

  const operations = mcpOperations(capabilities, graphs);
  const tools = operations.map(mcpTool);
  const byTool = new Map(operations.map((name) => [mcpToolName(name), name] as const));

  let inFlight = 0;
  const perPrincipal = new Map<string, number>();
  let allowedHosts = new Set<string>();

  const log = (record: McpLogRecord): void => {
    try {
      options.log?.(record);
    } catch {
      // Logging never changes an outcome.
    }
  };

  /** What one call observed, for its log record. */
  interface Seen {
    tool?: string;
    code?: string;
  }

  const answer = (envelope: Envelope): CallToolResult => ({
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
    structuredContent: envelope as unknown as Record<string, unknown>,
    ...(envelope.ok ? {} : { isError: true }),
  });

  /** One `tools/call`: the same checks, dispatch and delivery recheck as an HTTP graph route. */
  const call = async (principal: Principal, tool: string, args: Record<string, unknown> | undefined, seen: Seen): Promise<CallToolResult> => {
    const name = byTool.get(tool);
    // Not ours: a protocol error, before anything is checked or dispatched.
    if (name === undefined) throw new McpError(RpcErrorCode.InvalidParams, 'unknown tool');
    seen.tool = tool;
    const op: OperationSpec = OPERATIONS[name];
    const need: AccessNeed = op.tier;
    let graphId: string | undefined;
    let dispatched = false;
    try {
      const input: Record<string, unknown> = { ...(args ?? {}) };
      if (op.scope === 'graph' || name === 'operationStatus') {
        const given = input.graphId;
        delete input.graphId;
        if (given === undefined) throw new ContractError('graphId is required', 'ORK_VALIDATION', { field: 'graphId', reason: 'is required' });
        if (typeof given !== 'string' || !GRAPH_ID_RE.test(given)) {
          throw new ContractError('graphId must be a graph ID', 'ORK_VALIDATION', { field: 'graphId', reason: 'must be a graph ID' });
        }
        graphId = given;
      }
      authorizer.requireTier(principal, need);
      if (graphId !== undefined) authorizer.requireGraph(graphId);
      dispatched = true;
      let result: { result: unknown; graphId?: string; generation?: string; revision?: string; receipt?: unknown };
      if (name === 'capabilities') {
        validateArgs(name, input);
        result = { result: capabilities };
      } else if (name === 'listGraphs') {
        validateArgs(name, input);
        result = { result: { graphs: directory.list() } };
      } else if (name === 'operationStatus') {
        const { operationId } = validateArgs(name, input) as { operationId: string };
        result = graphs.receipt(graphId!, operationId);
      } else {
        result = await graphs.invoke(principal, graphId!, name, input);
      }
      await options.beforeRespond?.({ route: MCP_PATH, principal });
      // Deliver only to a credential still valid now, for a graph still available now.
      authorizer.recheck(principal, need, graphId);
      const { receipt, ...fields } = result;
      return answer(successEnvelope({ serviceId, ...fields, ...(receipt === undefined ? {} : { receipt: receipt as never }) }));
    } catch (err) {
      let refusal = asRefusal(err, dispatched ? graphId : undefined);
      if (dispatched) {
        // A refusal after dispatch may carry a receipt or current content: it too is delivered only under current access.
        try {
          if (refusal.graph !== undefined || refusal.details !== undefined) await options.beforeRespond?.({ route: MCP_PATH, principal });
          authorizer.recheck(principal, need, graphId);
        } catch (denied) {
          refusal = asRefusal(denied);
        }
      }
      seen.code = refusal.code;
      return answer(refusalEnvelope(serviceId, refusal));
    }
  };

  /** A fresh SDK server for one request and one principal. */
  const serverFor = (principal: Principal, seen: Seen): Server => {
    const server = new Server(SERVER_INFO, { capabilities: { tools: { listChanged: false } } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, (request) => call(principal, request.params.name, request.params.arguments, seen));
    // SDK error text can quote headers or input; it is never logged.
    server.onerror = () => undefined;
    return server;
  };

  const handle = async (req: Request): Promise<{ response: Response; route: string; rpc?: McpLogRecord['rpc']; seen: Seen; credentialId?: string }> => {
    const seen: Seen = {};
    let route = 'unmatched';
    let rpc: McpLogRecord['rpc'];
    let credentialId: string | undefined;
    let principalKey: string | null = null;
    let admitted = false;
    try {
      const host = (req.headers.get('host') ?? '').toLowerCase();
      if (!allowedHosts.has(host)) throw new Refusal('ORK_BAD_REQUEST', 'host-not-allowed');
      const origin = req.headers.get('origin');
      if (origin !== null && (origin === 'null' || !allowedOrigins.has(origin))) throw new Refusal('ORK_SCOPE_DENIED', 'origin-not-allowed');
      if (inFlight >= limits.maxInFlight) throw new Refusal('ORK_LIMIT', 'service-busy', 'admission');
      inFlight += 1;
      admitted = true;

      const url = new URL(req.url);
      if (url.search !== '' || req.url.includes('#')) throw new Refusal('ORK_BAD_REQUEST', 'query-not-accepted');
      if (url.pathname !== MCP_PATH) throw new Refusal('ORK_NOT_FOUND', 'route');
      route = MCP_PATH;
      const declared = req.headers.get('content-length');
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limits.requestBytes)) throw new Refusal('ORK_LIMIT', 'body-too-large');

      // The carrier proves the principal; the shared authorizer confirms it against current credential state.
      const principal = carrier.authenticate(req);
      authorizer.recheck(principal, 'read');
      credentialId = principal.credentialId;
      const count = perPrincipal.get(principal.actorId) ?? 0;
      if (count >= limits.maxInFlightPerPrincipal) throw new Refusal('ORK_LIMIT', 'principal-busy', 'admission');
      perPrincipal.set(principal.actorId, count + 1);
      principalKey = principal.actorId;

      if (req.method !== 'POST') {
        // Stateless and JSON-only: no standalone SSE stream, no session to delete.
        return { response: rpcError(405, -32000, 'method not allowed', { allow: 'POST' }), route, seen, credentialId };
      }
      const text = await boundedBody(req, limits.requestBytes);
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        return { response: rpcError(400, RpcErrorCode.ParseError, 'parse error'), route, seen, credentialId };
      }
      if (Array.isArray(message)) {
        return { response: rpcError(400, RpcErrorCode.InvalidRequest, 'batches are not accepted'), route, seen, credentialId };
      }
      if (typeof message === 'object' && message !== null) {
        const m = message as Record<string, unknown>;
        const method = typeof m.method === 'string' ? m.method : undefined;
        rpc =
          method === undefined
            ? 'response'
            : !Object.hasOwn(m, 'id')
              ? 'notification'
              : RPC_LABELS.has(method)
                ? (method as McpLogRecord['rpc'])
                : 'other';
      }

      const server = serverFor(principal, seen);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      transport.onerror = () => undefined;
      await server.connect(transport);
      try {
        const response = await transport.handleRequest(req, { parsedBody: message });
        return { response, route, rpc, seen, credentialId };
      } finally {
        await server.close().catch(() => undefined);
      }
    } catch (err) {
      const refusal = asRefusal(err);
      seen.code = refusal.code;
      return { response: rpcRefusal(refusal), route, rpc, seen, credentialId };
    } finally {
      if (admitted) inFlight -= 1;
      if (principalKey !== null) {
        const left = (perPrincipal.get(principalKey) ?? 1) - 1;
        if (left <= 0) perPrincipal.delete(principalKey);
        else perPrincipal.set(principalKey, left);
      }
    }
  };

  const server = Bun.serve({
    hostname,
    port: options.port ?? 0,
    // A backstop above the contract limit; the handler refuses first.
    maxRequestBodySize: limits.requestBytes * 4,
    development: false,
    async fetch(req) {
      const started = performance.now();
      const requestId = randomBytes(8).toString('hex');
      const outcome = await handle(req);
      const method = req.method;
      log({
        requestId,
        at: new Date().toISOString(),
        method: method === 'GET' || method === 'POST' || method === 'DELETE' ? method : 'OTHER',
        route: outcome.route,
        status: outcome.response.status,
        ...(outcome.rpc === undefined ? {} : { rpc: outcome.rpc }),
        ...(outcome.seen.tool === undefined ? {} : { tool: outcome.seen.tool }),
        ...(outcome.seen.code === undefined ? {} : { code: outcome.seen.code }),
        ...(outcome.credentialId === undefined ? {} : { credentialId: outcome.credentialId }),
        durationMs: Math.round(performance.now() - started),
      });
      return outcome.response;
    },
    error() {
      return rpcRefusal(new Refusal('ORK_UNAVAILABLE', 'internal'));
    },
  });
  const port = server.port!;
  const authority = hostname === '::1' ? `[::1]:${port}` : `${hostname}:${port}`;
  allowedHosts = new Set([authority, ...external]);
  return {
    url: `http://${authority}${MCP_PATH}`,
    port,
    hostname,
    tools: tools.map((t) => t.name),
    stop: async () => {
      await server.stop(true);
    },
  };
}
