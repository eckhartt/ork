/**
 * The operation marker: the machine-readable record a server mutation leaves
 * *inside its own content commit* (specification `01M44SZ5ZZ`, Implementation
 * Decisions §6). "The marker is part of the content commit itself" — there is
 * never a second, marker-only commit, so a commit either carries its operation
 * or is not one of the server's.
 *
 * Carried as Git trailers after the ordinary subject line, one key per line,
 * so `git log`, `git interpret-trailers` and a restart reconciler all read the
 * same text. The subject stays the sanitized shape local writes have always
 * used; no body text and no credential ever enters the message.
 *
 * No Node imports: the marker shape is vocabulary a remote contract or a
 * reconciler may share without dragging a filesystem in with it.
 */

import { isUlid } from './ids.js';
import {
  MARKER_TOKEN_RE,
  OPERATION_ID_RE,
  OPERATION_NAME_RE,
  REVISION_RE,
} from './remote/patterns.js';
import { OrkError } from './types.js';

/** Bumped only if the trailer set changes meaning. */
export const OPERATION_MARKER_VERSION = 1;

/** What the caller supplies about the operation it is committing. */
export interface OperationIdentity {
  /** Client-generated operation ID: 16–128 of `A-Z a-z 0-9 _ -`. */
  operationId: string;
  /** Catalogue operation name, e.g. `create`, `setBody`. */
  operation: string;
  /** Stable actor ID of the checked principal — never a credential. */
  actorId: string;
  /** The authority generation the request was admitted under. */
  generation: string;
  /** Canonical request digest the journal recorded for this operation. */
  requestDigest: string;
  /** Audit timestamp (ISO-8601 UTC). Defaults to the moment of commit. */
  auditTime?: string;
}

/** The full marker as committed: the identity plus what the store derived. */
export interface OperationMarker extends Required<OperationIdentity> {
  version: number;
  /** The revision this commit was made on top of — its one parent. */
  parentRevision: string;
  /** Every node ID the operation changed; empty for a write to a graph artifact rather than a node. */
  affectedIds: string[];
  /** Node IDs the operation brought into being from a reservation. */
  reservedIds: string[];
}

const TRAILER = {
  version: 'Ork-Marker',
  operationId: 'Ork-Operation-Id',
  operation: 'Ork-Operation',
  actorId: 'Ork-Actor',
  generation: 'Ork-Generation',
  requestDigest: 'Ork-Request-Digest',
  parentRevision: 'Ork-Parent-Revision',
  affectedIds: 'Ork-Affected',
  reservedIds: 'Ork-Reserved',
  auditTime: 'Ork-Audit-Time',
} as const;

// The identifier grammars are the remote contract's (`remote/patterns.ts`),
// so a value the contract admits is one this marker can carry. Re-exported
// under their existing names for the seam's callers.
export { OPERATION_ID_RE, REVISION_RE };
/** Actor, generation and digest: opaque, but one printable token each. */
const TOKEN_RE = MARKER_TOKEN_RE;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/**
 * Refuse an identity that could not be committed faithfully.
 *
 * Every value lands on its own trailer line, so a value holding a newline, a
 * space or a colon-led continuation could forge another trailer. Refused, not
 * escaped: the server is the only writer of these and has no reason to send
 * one.
 */
export function assertOperationIdentity(identity: OperationIdentity): void {
  const bad = (field: string, why: string): never => {
    throw new OrkError(`operation ${field} ${why}`, 'ORK_VALIDATION');
  };
  if (typeof identity !== 'object' || identity === null) bad('identity', 'is required');
  if (typeof identity.operationId !== 'string' || !OPERATION_ID_RE.test(identity.operationId)) {
    bad('ID', 'must be 16–128 letters, digits, hyphens or underscores');
  }
  if (typeof identity.operation !== 'string' || !OPERATION_NAME_RE.test(identity.operation)) {
    bad('name', 'must be a catalogue operation name');
  }
  for (const field of ['actorId', 'generation', 'requestDigest'] as const) {
    const value = identity[field];
    if (typeof value !== 'string' || !TOKEN_RE.test(value)) bad(field, 'must be one printable token');
  }
  if (identity.auditTime !== undefined) {
    if (typeof identity.auditTime !== 'string' || !ISO_RE.test(identity.auditTime)) {
      bad('auditTime', 'must be an ISO-8601 UTC timestamp');
    }
  }
}

/** The trailer block — the second paragraph of the commit message. */
export function formatOperationMarker(marker: OperationMarker): string {
  const lines = [
    `${TRAILER.version}: ${marker.version}`,
    `${TRAILER.operationId}: ${marker.operationId}`,
    `${TRAILER.operation}: ${marker.operation}`,
    `${TRAILER.actorId}: ${marker.actorId}`,
    `${TRAILER.generation}: ${marker.generation}`,
    `${TRAILER.requestDigest}: ${marker.requestDigest}`,
    `${TRAILER.parentRevision}: ${marker.parentRevision}`,
    ...marker.affectedIds.map((id) => `${TRAILER.affectedIds}: ${id}`),
    ...marker.reservedIds.map((id) => `${TRAILER.reservedIds}: ${id}`),
    `${TRAILER.auditTime}: ${marker.auditTime}`,
  ];
  return lines.join('\n');
}

/**
 * Read a marker back out of a full commit message, or null when the message
 * carries none.
 *
 * Strict: the trailers must be the message's last paragraph, every scalar key
 * exactly once, every value valid. A message that only half-looks like a
 * marker is reported as not carrying one, never guessed at — a reconciler
 * treats "no marker" and "a marker for something else" as the same refusal to
 * adopt.
 */
export function parseOperationMarker(message: string): OperationMarker | null {
  const paragraphs = message.replace(/\r\n/g, '\n').trimEnd().split(/\n{2,}/);
  if (paragraphs.length < 2) return null;
  const block = paragraphs[paragraphs.length - 1]!;
  const scalars = new Map<string, string>();
  const affectedIds: string[] = [];
  const reservedIds: string[] = [];
  for (const line of block.split('\n')) {
    const match = /^([A-Za-z-]+): (\S+)$/.exec(line);
    if (!match) return null;
    const [, key, value] = match as unknown as [string, string, string];
    if (key === TRAILER.affectedIds) affectedIds.push(value);
    else if (key === TRAILER.reservedIds) reservedIds.push(value);
    else if (scalars.has(key)) return null;
    else scalars.set(key, value);
  }
  const scalar = (key: string): string | undefined => scalars.get(key);
  const version = Number(scalar(TRAILER.version));
  if (version !== OPERATION_MARKER_VERSION) return null;
  const marker: OperationMarker = {
    version,
    operationId: scalar(TRAILER.operationId) ?? '',
    operation: scalar(TRAILER.operation) ?? '',
    actorId: scalar(TRAILER.actorId) ?? '',
    generation: scalar(TRAILER.generation) ?? '',
    requestDigest: scalar(TRAILER.requestDigest) ?? '',
    auditTime: scalar(TRAILER.auditTime) ?? '',
    parentRevision: scalar(TRAILER.parentRevision) ?? '',
    affectedIds,
    reservedIds,
  };
  // Eight scalar keys and nothing else: an unknown key is not a marker this build wrote.
  if (scalars.size !== 8) return null;
  try {
    assertOperationIdentity(marker);
  } catch {
    return null;
  }
  if (!ISO_RE.test(marker.auditTime)) return null;
  if (!REVISION_RE.test(marker.parentRevision)) return null;
  // An artifact write — taxonomy, a canvas layout — changes no node, so its affected list is empty.
  if (![...affectedIds, ...reservedIds].every(isUlid)) return null;
  return marker;
}
