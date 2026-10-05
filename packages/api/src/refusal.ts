import { failureEnvelope, isErrorCode, type ErrorCode, type FailureEnvelope, type Receipt } from '@ork/core/remote';
import { OrkError } from '@ork/core/types';
import { GraphRefusal } from './authority.js';

/**
 * Refusals as every adapter answers them (specification `01M44SZ5ZZ` §4):
 * one mapping from whatever GraphService, the authorizer or the contract
 * threw to a contract code, fixed safe message and contract-safe details, so
 * HTTP and MCP return the same service error for the same cause.
 *
 * Nothing a caller sent is echoed: a contract refusal keeps only its field
 * name and reason, a graph refusal only its typed details (a body conflict's
 * current text, for a caller the adapter rechecks before delivery), and any
 * other failure is `ORK_UNAVAILABLE` with no internal text.
 */

/** Thrown inside an adapter; carries a safe reason, never a caller's text. */
export class Refusal extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly reason: string,
    readonly limit: 'size' | 'admission' = 'size',
    /** Contract-safe details: a field and reason, a body conflict's current text for an authorized caller. */
    readonly details?: Record<string, unknown>,
    /** A graph operation's envelope fields and receipt, when it has them. */
    readonly graph?: { graphId: string; generation?: string; revision?: string; receipt?: Receipt },
  ) {
    super(reason);
  }
}

const SAFE_MESSAGE: Partial<Record<ErrorCode, string>> = {
  ORK_UNAUTHENTICATED: 'authentication is required',
  ORK_SCOPE_DENIED: 'this request is not permitted',
  ORK_NOT_FOUND: 'there is no such route',
  ORK_GRAPH_NOT_FOUND: 'there is no such graph',
  ORK_GRAPH_SUSPENDED: 'the graph is suspended',
  ORK_UNAVAILABLE: 'the service or graph is unavailable',
  ORK_RECOVERY_REQUIRED: 'the service is in maintenance',
  ORK_CAPABILITY_UNSUPPORTED: 'this service does not serve that operation',
  ORK_BAD_REQUEST: 'the request is malformed',
  ORK_VALIDATION: 'the request is invalid',
  ORK_PRECONDITION_REQUIRED: 'the request must name its preconditions',
  ORK_STALE_GENERATION: 'the authority generation has moved; refresh',
  ORK_BODY_CONFLICT: 'the body has changed since it was read; nothing was written',
  ORK_OBJECT_CONFLICT: 'the object has changed or is in use; nothing was written',
  ORK_OPERATION_ID_REUSED: 'that operation ID names a different operation',
  ORK_CLAIM_CONFLICT: 'the node is already claimed; nothing was written',
  ORK_CLAIM_TOKEN_MISMATCH: 'that is not the current claim token; nothing was written',
  ORK_OPERATION_NOT_FOUND: 'no such operation is recorded for this graph',
  ORK_FROZEN: 'the node does not accept that edit',
  ORK_AMBIGUOUS: 'the ref matches more than one node',
  ORK_CYCLE: 'the edit would form a cycle',
  ORK_INTERRUPTED: 'the operation was interrupted before it committed; nothing was written',
};

/** The fixed message a refusal travels with. */
export function safeMessage(refusal: Refusal): string {
  if (refusal.code === 'ORK_LIMIT') return refusal.limit === 'admission' ? 'too many requests in flight' : 'the request is too large';
  return SAFE_MESSAGE[refusal.code] ?? 'the request was refused';
}

/** Map anything thrown to a refusal with a safe reason; unknown failures are unavailability. */
export function asRefusal(err: unknown, graphId?: string): Refusal {
  if (err instanceof Refusal) return err;
  if (err instanceof GraphRefusal) {
    const code = isErrorCode(err.code) ? err.code : 'ORK_UNAVAILABLE';
    const limit = code === 'ORK_LIMIT' && err.details?.limit === 'admission' ? 'admission' : 'size';
    const { limit: _limit, ...details } = err.details ?? {};
    const graph =
      graphId === undefined
        ? undefined
        : {
            graphId,
            ...(err.receipt === undefined ? {} : { receipt: err.receipt }),
            ...(err.at === undefined ? {} : { generation: err.at.generation, ...(err.at.revision === undefined ? {} : { revision: err.at.revision }) }),
          };
    return new Refusal(code, code.toLowerCase(), limit, Object.keys(details).length > 0 ? details : undefined, graph);
  }
  if (err instanceof OrkError && isErrorCode(err.code)) {
    // A contract refusal names the field and why; nothing else from a caller is echoed.
    const contract = (err as { details?: Record<string, unknown> }).details;
    const details =
      contract === undefined
        ? undefined
        : Object.fromEntries(Object.entries(contract).filter(([k, v]) => (k === 'field' || k === 'reason') && typeof v === 'string'));
    return new Refusal(err.code, err.code.toLowerCase(), 'size', details !== undefined && Object.keys(details).length > 0 ? details : undefined);
  }
  return new Refusal('ORK_UNAVAILABLE', 'internal');
}

/** The strict failure envelope for a refusal. */
export function refusalEnvelope(serviceId: string, refusal: Refusal): FailureEnvelope {
  return failureEnvelope({
    serviceId,
    ...(refusal.graph ?? {}),
    error: { code: refusal.code, message: safeMessage(refusal), details: { reason: refusal.reason, ...refusal.details } },
  });
}
