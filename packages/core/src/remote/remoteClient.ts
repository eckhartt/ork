/**
 * RemoteClient — the one graph client CLI and GUI share for a migrated graph
 * (specification `01M44SZ5ZZ`, Implementation Decisions §1, §4, §6 and §8).
 *
 * It speaks the v1 HTTPS contract and nothing else: every answer is read with
 * the contract's own tolerant readers (`parseEnvelope`, `parseReceipt`,
 * `parseCapabilities`), every request is validated with its strict request
 * validator before anything is sent, and the codes, details and receipts the
 * service answers with reach the caller as they are. A conflict stays a
 * conflict with the current body it carries; a held outcome stays unknown
 * with its receipt. Nothing here translates either into something easier.
 *
 * ## Three kinds of failure, and only three
 *
 * Every `RemoteError` says which it is in `outcome`:
 *
 * - **`refused`** — nothing was written. Local refusals (bad arguments, an
 *   unnegotiated capability, a service that is not the one the profile
 *   expects, a missing key) never touch the network; a read that failed for
 *   any reason, including the network, is refused; and a write the service
 *   refused before it could reserve anything (malformed, missing
 *   precondition, unsupported, a reused ID) is refused.
 * - **`rejected`** — a write the service durably recorded as never having
 *   changed the graph: its receipt says `rejected`.
 * - **`unknown`** — a write whose effect nobody can name: the receipt says
 *   `pending` or `unknown`, or the answer was lost, malformed, redirected or
 *   came back without a receipt after the request had gone out. The caller
 *   holds its operation ID and asks for the receipt; it never resubmits under
 *   a new ID.
 *
 * ## What it never does
 *
 * - Fall back. There is no local transport behind this class, and a failure
 *   here is the caller's answer — never a reason to elect a local daemon or
 *   open a store.
 * - Follow a redirect. A 3xx is an answer from something that is not the
 *   service, and following it would forward the key.
 * - Put the key anywhere but the `Authorization` header of a request to the
 *   profile's own origin.
 * - Accept a different service. The expected service ID is checked on the
 *   capabilities document and on every envelope; a mismatch refuses.
 * - Negotiate on build IDs. Compatibility is the contract version and the
 *   advertised operations, receipts and precondition families
 *   (`requireCapabilities`), checked before any request they guard.
 *
 * Browser-safe: it uses the global `fetch` (or one supplied), and nothing
 * from the filesystem, a store or a daemon. Credentials come from a callback
 * the native side supplies.
 */

import { parseCapabilities, requireCapabilities, type Capabilities } from './capabilities.js';
import {
  CAPABILITIES_ROUTE,
  GRAPHS_ROUTE,
  OPERATIONS,
  operationRoute,
  parseEnvelope,
  parseGraphList,
  parseReceipt,
  receiptRoute,
  validateArgs,
  type Envelope,
  type GraphList,
  type OperationName,
  type OperationSpec,
  type Receipt,
} from './contract.js';
import { canonicalOrigin } from './profiles.js';
import { ContractError } from './schema.js';

/** Client-side codes, beside the contract's own. */
export const ORK_SERVICE_MISMATCH = 'ORK_SERVICE_MISMATCH';
export const ORK_UNKNOWN_OUTCOME_REMOTE = 'ORK_UNKNOWN_OUTCOME';

export type RemoteOutcome = 'refused' | 'rejected' | 'unknown';

/** Refusals a service gives before it reserves anything: no write can have happened. */
const BEFORE_RESERVATION: ReadonlySet<string> = new Set([
  'ORK_BAD_REQUEST',
  'ORK_VALIDATION',
  'ORK_PRECONDITION_REQUIRED',
  'ORK_LIMIT',
  'ORK_OPERATION_ID_REUSED',
  'ORK_CAPABILITY_UNSUPPORTED',
]);

export interface RemoteErrorFacts {
  outcome: RemoteOutcome;
  status?: number;
  details?: Record<string, unknown>;
  receipt?: Receipt;
  graphId?: string;
  generation?: string;
  revision?: string;
  operationId?: string;
}

export class RemoteError extends ContractError {
  readonly outcome: RemoteOutcome;
  readonly status?: number;
  readonly receipt?: Receipt;
  readonly graphId?: string;
  readonly generation?: string;
  readonly revision?: string;
  readonly operationId?: string;

  constructor(message: string, code: string, facts: RemoteErrorFacts) {
    super(message, code, facts.details ?? {});
    this.name = 'RemoteError';
    this.outcome = facts.outcome;
    for (const key of ['status', 'receipt', 'graphId', 'generation', 'revision', 'operationId'] as const) {
      if (facts[key] !== undefined) Object.assign(this, { [key]: facts[key] });
    }
  }

  /** The `--json` payload: code, message, details and every identity it carries. */
  toJSON(): Record<string, unknown> {
    const out: Record<string, unknown> = { code: this.code, message: this.message, outcome: this.outcome };
    if (Object.keys(this.details).length > 0) out.details = this.details;
    for (const key of ['operationId', 'graphId', 'generation', 'revision', 'receipt'] as const) {
      if (this[key] !== undefined) out[key] = this[key];
    }
    return out;
  }
}

/** The part of `Response` the client reads. */
export interface RemoteResponse {
  status: number;
  text(): Promise<string>;
}

/** The part of `fetch` the client calls. A test may supply its own; production uses the global one. */
export type RemoteFetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; redirect: 'manual'; signal: AbortSignal },
) => Promise<RemoteResponse>;

export interface RemoteClientOptions {
  /** `https://host[:port]`. */
  origin: string;
  /** The service this client accepts; any other answer refuses. */
  serviceId: string;
  /** The key, looked up by the native side when first needed. Never stored by this class beyond the request. */
  credential: () => Promise<string>;
  fetch?: RemoteFetch;
  /** Per request. A write past it is unknown, not failed. */
  timeoutMs?: number;
}

export const REMOTE_TIMEOUT_MS = 30_000;

/** A graph-scoped answer, labelled with the committed revision it describes. */
export interface GraphRead<T> {
  result: T;
  graphId: string;
  generation?: string;
  revision?: string;
}

/** A committed write: the result, its receipt and the revision it produced. */
export interface WriteCommitted<T> extends GraphRead<T> {
  receipt: Receipt;
}

/** A node as the service shows it: frontmatter, canonical body and its version tokens. No file path. */
export interface RemoteNode {
  fm: { id: string; type: string; title: string; status: string } & Record<string, unknown>;
  body: string;
  bodyVersion: string;
  versions: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Read a node from an answer: the fields a client relies on are checked, additions are kept. */
export function readRemoteNode(value: unknown, where = 'node'): RemoteNode {
  const bad = (why: string): never => {
    throw new ContractError(`${where} ${why}`, 'ORK_VALIDATION', { field: where });
  };
  if (!isObject(value) || !isObject(value.fm)) return bad('is not a node');
  const fm = value.fm;
  for (const key of ['id', 'type', 'title', 'status']) if (typeof fm[key] !== 'string') bad(`has no ${key}`);
  if (typeof value.body !== 'string') bad('has no body');
  if (typeof value.bodyVersion !== 'string' || !/^body-v1:[0-9a-f]{64}$/.test(value.bodyVersion)) bad('has no bodyVersion');
  if (!isObject(value.versions)) bad('has no versions');
  return value as unknown as RemoteNode;
}

/** The HTTP status an envelope arrived with, kept beside it without becoming one of its fields. */
const STATUS: unique symbol = Symbol('status');
type Answered = Envelope & { [STATUS]?: number };

export class RemoteClient {
  readonly origin: string;
  readonly serviceId: string;
  private readonly fetcher: RemoteFetch;
  private readonly timeoutMs: number;
  private caps: Capabilities | null = null;
  private key: string | null = null;

  constructor(private readonly options: RemoteClientOptions) {
    this.origin = canonicalOrigin(options.origin);
    this.serviceId = options.serviceId;
    this.timeoutMs = options.timeoutMs ?? REMOTE_TIMEOUT_MS;
    this.fetcher =
      options.fetch ??
      ((url, init) => (globalThis.fetch as unknown as RemoteFetch)(url, init));
  }

  // ── service ─────────────────────────────────────────────────────────

  /**
   * The service's capabilities, checked: it must be the expected service and
   * share a contract version. Fetched once per client; every later request
   * negotiates against it before it is sent.
   */
  async capabilities(): Promise<Capabilities> {
    if (this.caps !== null) return this.caps;
    const env = await this.exchange('GET', CAPABILITIES_ROUTE, undefined, { write: false });
    if (!env.ok) throw this.refusalOf(env, undefined, { write: false });
    let caps: Capabilities;
    try {
      caps = parseCapabilities(env.result);
    } catch (err) {
      throw new RemoteError(`the service answered malformed capabilities: ${(err as Error).message}`, 'ORK_UNAVAILABLE', {
        outcome: 'refused',
        details: { reason: 'malformed-capabilities' },
      });
    }
    if (caps.serviceId !== this.serviceId) {
      throw this.mismatch(caps.serviceId);
    }
    try {
      requireCapabilities(caps, {});
    } catch (err) {
      throw this.unsupported(err);
    }
    this.caps = caps;
    return caps;
  }

  async listGraphs(): Promise<GraphList> {
    await this.capabilities();
    this.negotiate('listGraphs');
    const env = await this.exchange('GET', GRAPHS_ROUTE, undefined, { write: false });
    if (!env.ok) throw this.refusalOf(env, undefined, { write: false });
    try {
      return parseGraphList(env.result);
    } catch (err) {
      throw new RemoteError(`the service answered a malformed graph list: ${(err as Error).message}`, 'ORK_UNAVAILABLE', {
        outcome: 'refused',
        details: { reason: 'malformed-answer' },
      });
    }
  }

  // ── graph reads ─────────────────────────────────────────────────────

  /** One graph read, validated, negotiated and answered at one revision. */
  async read<T = unknown>(graphId: string, name: OperationName, args: Record<string, unknown>): Promise<GraphRead<T>> {
    const op: OperationSpec = OPERATIONS[name];
    if (op.tier !== 'read' || op.scope !== 'graph') {
      throw new RemoteError(`${name} is not a graph read`, 'ORK_BAD_REQUEST', { outcome: 'refused' });
    }
    const checked = this.validate(name, args);
    await this.capabilities();
    this.negotiate(name);
    const env = await this.exchange('POST', operationRoute(graphId, name), checked, { write: false });
    if (!env.ok) throw this.refusalOf(env, graphId, { write: false });
    this.sameGraph(env, graphId, false);
    return this.labelled<T>(env, graphId);
  }

  async resolve(graphId: string, ref: string, expectGeneration?: string): Promise<GraphRead<{ node: RemoteNode }>> {
    const answer = await this.read<{ node: unknown }>(graphId, 'resolve', {
      ref,
      ...(expectGeneration === undefined ? {} : { expectGeneration }),
    });
    return { ...answer, result: { node: this.checked(() => readRemoteNode(answer.result?.node), false) } };
  }

  async body(
    graphId: string,
    nodeId: string,
  ): Promise<GraphRead<{ nodeId: string; body: string; bodyVersion: string; versions: Record<string, unknown> }>> {
    const answer = await this.read<Record<string, unknown>>(graphId, 'body', { nodeId });
    const r = answer.result;
    this.checked(() => {
      if (!isObject(r) || r.nodeId !== nodeId || typeof r.body !== 'string' || typeof r.bodyVersion !== 'string') {
        throw new ContractError('body answer is malformed', 'ORK_VALIDATION', { field: 'result' });
      }
    }, false);
    return answer as GraphRead<{ nodeId: string; body: string; bodyVersion: string; versions: Record<string, unknown> }>;
  }

  // ── writes ──────────────────────────────────────────────────────────

  /**
   * One graph write. `args` must carry the caller's `operationId` and
   * `expectGeneration`: the caller persists the request under that ID
   * *before* calling this, so an unknown outcome can be recovered by
   * `operationStatus` and, where still appropriate, resent identically —
   * never under a fresh ID.
   */
  async write<T = Record<string, unknown>>(
    graphId: string,
    name: OperationName,
    args: Record<string, unknown>,
  ): Promise<WriteCommitted<T>> {
    const op: OperationSpec = OPERATIONS[name];
    if (op.tier !== 'write') throw new RemoteError(`${name} is not a write`, 'ORK_BAD_REQUEST', { outcome: 'refused' });
    const checked = this.validate(name, args);
    const operationId = checked.operationId as string;
    await this.capabilities();
    this.negotiate(name);
    const env = await this.exchange('POST', operationRoute(graphId, name), checked, { write: true, operationId });
    if (!env.ok) throw this.refusalOf(env, graphId, { write: true, operationId });
    const unknown = (why: string): RemoteError =>
      new RemoteError(`the outcome of ${name} ${operationId} is unknown: ${why}`, ORK_UNKNOWN_OUTCOME_REMOTE, {
        outcome: 'unknown',
        operationId,
        graphId,
        details: { reason: why },
        ...(env.receipt === undefined ? {} : { receipt: env.receipt }),
      });
    if (!this.sameGraph(env, graphId, true)) throw unknown('the answer names another graph');
    if (env.receipt === undefined) throw unknown('the service answered without a receipt');
    if (env.receipt.operationId !== operationId) throw unknown('the receipt names another operation');
    if (env.receipt.state !== 'committed') throw unknown(`the receipt is ${env.receipt.state}`);
    return { ...this.labelled<T>(env, graphId), receipt: env.receipt };
  }

  /** `operationStatus`: the durable receipt, or `ORK_OPERATION_NOT_FOUND` — never proof nothing ran. */
  async operationStatus(graphId: string, operationId: string): Promise<GraphRead<{ receipt: Receipt }>> {
    this.validate('operationStatus', { operationId });
    await this.capabilities();
    this.negotiate('operationStatus');
    const env = await this.exchange('GET', receiptRoute(graphId, operationId), undefined, { write: false });
    if (!env.ok) throw this.refusalOf(env, graphId, { write: false, operationId });
    this.sameGraph(env, graphId, false);
    const raw = (env.result as { receipt?: unknown } | null)?.receipt;
    const receipt = this.checked(() => parseReceipt(raw), false);
    if (receipt.operationId !== operationId || receipt.graphId !== graphId) {
      throw new RemoteError('the service answered a receipt for another operation', 'ORK_UNAVAILABLE', {
        outcome: 'refused',
        details: { reason: 'malformed-answer' },
      });
    }
    return { result: { receipt }, graphId, ...(receipt.generation === undefined ? {} : { generation: receipt.generation }) };
  }

  // ── internals ───────────────────────────────────────────────────────

  private validate(name: OperationName, args: Record<string, unknown>): Record<string, unknown> {
    try {
      return validateArgs(name, args);
    } catch (err) {
      const e = err as ContractError;
      throw new RemoteError(e.message, e.code, { outcome: 'refused', details: e.details });
    }
  }

  private negotiate(name: OperationName): void {
    try {
      requireCapabilities(this.caps!, { operations: [name] });
    } catch (err) {
      throw this.unsupported(err);
    }
  }

  private unsupported(err: unknown): RemoteError {
    const e = err as ContractError;
    return new RemoteError(`${e.message}; nothing was sent`, e.code ?? 'ORK_CAPABILITY_UNSUPPORTED', {
      outcome: 'refused',
      details: e.details,
    });
  }

  private mismatch(answered: string): RemoteError {
    return new RemoteError(
      `${this.origin} answered as service ${answered}, not the expected ${this.serviceId}; nothing was sent. ` +
        'an endpoint is never rebound silently — reconfigure the profile only if this service is the one you mean',
      ORK_SERVICE_MISMATCH,
      { outcome: 'refused', details: { expected: this.serviceId, answered } },
    );
  }

  private checked<T>(read: () => T, write: boolean): T {
    try {
      return read();
    } catch (err) {
      throw new RemoteError(`the service answered a malformed result: ${(err as Error).message}`, write ? ORK_UNKNOWN_OUTCOME_REMOTE : 'ORK_UNAVAILABLE', {
        outcome: write ? 'unknown' : 'refused',
        details: { reason: 'malformed-answer' },
      });
    }
  }

  private labelled<T>(env: Envelope, graphId: string): GraphRead<T> {
    return {
      result: (env as { result: T }).result,
      graphId,
      ...(env.generation === undefined ? {} : { generation: env.generation }),
      ...(env.revision === undefined ? {} : { revision: env.revision }),
    };
  }

  /** A graph-scoped answer must name the graph asked about. */
  private sameGraph(env: Envelope, graphId: string, write: boolean): boolean {
    if (env.graphId === undefined || env.graphId === graphId) return true;
    if (write) return false;
    throw new RemoteError('the service answered about another graph', 'ORK_UNAVAILABLE', {
      outcome: 'refused',
      details: { reason: 'malformed-answer' },
    });
  }

  private async bearer(): Promise<string> {
    if (this.key === null) {
      const key = await this.options.credential();
      // A header value, nothing else: no whitespace or control characters can ride along.
      if (typeof key !== 'string' || !/^[\x21-\x7e]{16,4096}$/.test(key)) {
        throw new RemoteError('the stored key is not a usable bearer token; nothing was sent', 'ORK_CREDENTIAL_UNAVAILABLE', {
          outcome: 'refused',
        });
      }
      this.key = key;
    }
    return this.key;
  }

  /**
   * One request, one parsed envelope. For a write, anything that leaves the
   * effect unestablished after the request may have gone out is `unknown`.
   */
  private async exchange(
    method: 'GET' | 'POST',
    path: string,
    body: Record<string, unknown> | undefined,
    ctx: { write: boolean; operationId?: string },
  ): Promise<Envelope> {
    const key = await this.bearer();
    const lost = (reason: string, status?: number): RemoteError =>
      ctx.write
        ? new RemoteError(
            `no definite answer came back (${reason}); the outcome of operation ${ctx.operationId} is unknown. ` +
              'it is not resent under a new ID — ask for its receipt',
            ORK_UNKNOWN_OUTCOME_REMOTE,
            { outcome: 'unknown', operationId: ctx.operationId, details: { reason }, ...(status === undefined ? {} : { status }) },
          )
        : new RemoteError(`the service could not be read (${reason}); nothing was changed`, 'ORK_UNAVAILABLE', {
            outcome: 'refused',
            details: { reason },
            ...(status === undefined ? {} : { status }),
          });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let status: number;
    let text: string;
    try {
      const response = await this.fetcher(`${this.origin}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        signal: controller.signal,
      });
      status = response.status;
      text = await response.text();
    } catch (err) {
      throw lost(controller.signal.aborted ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer);
    }
    if (status >= 300 && status < 400) throw lost('redirect-refused', status);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw lost('not-json', status);
    }
    let env: Envelope;
    try {
      env = parseEnvelope(value);
    } catch (err) {
      const e = err as ContractError;
      // A contract version this build does not speak is a compatibility refusal, not a garbled answer.
      if (!ctx.write && e.details?.field === 'contractVersion') {
        throw new RemoteError(`${e.message}; nothing was changed`, 'ORK_CAPABILITY_UNSUPPORTED', { outcome: 'refused', details: e.details, status });
      }
      throw lost('malformed-envelope', status);
    }
    if (env.serviceId !== this.serviceId) {
      if (ctx.write) throw lost('another service answered', status);
      throw this.mismatch(env.serviceId);
    }
    if ((status >= 200 && status < 300) !== env.ok) throw lost('status and envelope disagree', status);
    return Object.assign(env, { [STATUS]: status });
  }

  /** A failure envelope, classified. The service's code, details and receipt pass through unchanged. */
  private refusalOf(env: Envelope, graphId: string | undefined, ctx: { write: boolean; operationId?: string }): RemoteError {
    if (env.ok) throw new Error('refusalOf a success');
    const { code, message, details } = env.error;
    const facts = {
      ...((env as Answered)[STATUS] === undefined ? {} : { status: (env as Answered)[STATUS] }),
      ...(details === undefined ? {} : { details }),
      ...(env.receipt === undefined ? {} : { receipt: env.receipt }),
      ...(graphId === undefined ? {} : { graphId }),
      ...(env.generation === undefined ? {} : { generation: env.generation }),
      ...(env.revision === undefined ? {} : { revision: env.revision }),
      ...(ctx.operationId === undefined ? {} : { operationId: ctx.operationId }),
    };
    if (!ctx.write) return new RemoteError(message, code, { outcome: 'refused', ...facts });
    if (env.receipt !== undefined) {
      if (env.receipt.operationId !== ctx.operationId) {
        return new RemoteError(`${message} (the receipt names another operation)`, code, { outcome: 'unknown', ...facts });
      }
      return new RemoteError(message, code, { outcome: env.receipt.state === 'rejected' ? 'rejected' : 'unknown', ...facts });
    }
    // No receipt: definite only for refusals given before any reservation. A
    // refusal at delivery (revoked or suspended while the write ran) is not
    // proof the write did not commit.
    return new RemoteError(message, code, { outcome: BEFORE_RESERVATION.has(code) ? 'refused' : 'unknown', ...facts });
  }
}
