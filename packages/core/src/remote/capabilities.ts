/**
 * Capabilities and compatibility negotiation (specification `01M44SZ5ZZ`,
 * Implementation Decisions §4).
 *
 * A client and a service are compatible when they share a contract version
 * and the service advertises what the client is about to rely on: the
 * operation, the precondition version families it uses, receipts for writes,
 * the optional features it needs. Byte-equal build IDs are **not** part of
 * it. A desktop build and a server build are independent artifacts; `build`
 * rides along for diagnostics and provenance and negotiation never reads it.
 *
 * ## Absence is the default, and absence means "not served"
 *
 * Every field below is a positive claim by a running service about what it
 * has *implemented*. Defining an operation in the catalogue (`contract.ts`)
 * does not put it here. A service lists exactly the operations it serves; an
 * operation missing from `operations`, a feature missing from `features`,
 * `receipts: false` or `snapshotStream: false` all mean the same thing — a
 * client must not send that request or rely on that behaviour, and refuses
 * locally with `ORK_CAPABILITY_UNSUPPORTED` before any network effect.
 *
 * ## Strict to produce, tolerant to consume
 *
 * A service checks its own document strictly (`buildCapabilities`,
 * `assertCapabilities`): it may only advertise operations and features this
 * contract defines, never a v1-unsupported name, never a write without
 * receipts. A client reads a document from a service that may be *newer*
 * than itself (`parseCapabilities`): an operation, feature or key it does not
 * know is set aside under `unrecognized` rather than refused, so a later v1
 * service adding an optional feature does not lock out every older client.
 * Known fields are type-checked exactly as strictly either way, and nothing
 * set aside is ever negotiable — `negotiate` matches only names this build
 * knows, exactly.
 *
 * There is deliberately no "all v1 operations" constant and no default
 * operation list: the only way to build a capabilities document is to name
 * what is implemented, so a later slice cannot advertise an operation by
 * forgetting to remove it. Tether, presence, Follow and process/agent
 * execution are not features of v1 at all — `UNSUPPORTED_IN_V1` — and a
 * document naming one refuses.
 */

import { compareCodePoints } from './canonical.js';
import {
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  OPERATIONS,
  SERVICE_ID_RE,
  SUPPORTED_CONTRACT_VERSIONS,
  isOperationName,
  type OperationName,
  type OperationSpec,
} from './contract.js';
import { ContractError, checkFields, type Fields } from './schema.js';

/** Precondition version families. */
export const PRECONDITION_FAMILIES = ['body-v1', 'object-v1'] as const;
export type PreconditionFamily = (typeof PRECONDITION_FAMILIES)[number];

/**
 * Optional features a v1 service may advertise beyond its operation list,
 * each with what its absence means to a client.
 */
export const FEATURES = {
  /** Absent: `sync` answers only its receipt; published/recoverable status is unknown. */
  publicationStatus: 'sync and info report accepted, published and recoverable revisions separately',
  /** Absent: history pages carry no cursor; only the first page is reachable. */
  historyCursor: 'nodeHistory/activityLog return revision-bound cursors for further pages',
  /** Absent: `addTypes` takes names only; a type cannot be added with its own statuses. */
  typeStatuses: 'addTypes accepts statuses declared per new type, in order, the first the default',
} as const;
export type FeatureName = keyof typeof FEATURES;

/**
 * Names that look like features but are outside v1 by ruling: optional
 * observation reports unsupported/unknown, and execution is never a graph
 * capability. Advertising one is refused.
 */
export const UNSUPPORTED_IN_V1: readonly string[] = [
  'tether',
  'untether',
  'tethers',
  'presence',
  'follow',
  'pty',
  'agentSessions',
];

/** Limits a service declares; clients never change them. */
export interface Limits {
  requestBytes: number;
  assetResponseBytes: number;
  queuedOperationsPerGraph: number;
  historyPageDefault: number;
  historyPageMax: number;
}

/** The v1 defaults from the specification; configuration may raise them. */
export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  requestBytes: 1024 * 1024,
  assetResponseBytes: 16 * 1024 * 1024,
  queuedOperationsPerGraph: 256,
  historyPageDefault: HISTORY_PAGE_DEFAULT,
  historyPageMax: HISTORY_PAGE_MAX,
});

export interface Capabilities {
  serviceId: string;
  /** Contract versions this service speaks. */
  contractVersions: number[];
  /** Graph manifest formats this service requires of the graphs it serves. */
  graphFormats: number[];
  /** Exactly the operations implemented and enabled — a catalogue subset. */
  operations: OperationName[];
  /** Precondition version families the service compares. */
  preconditions: PreconditionFamily[];
  /** Durable receipts and `operationStatus` lookup. Required by every write. */
  receipts: boolean;
  /** Snapshot-plus-event stream for subscribed graphs. */
  snapshotStream: boolean;
  /** Enabled optional features. */
  features: FeatureName[];
  limits: Limits;
  /** Diagnostic build provenance. Never negotiated. */
  build?: string;
  /**
   * Consumer side only: what a (newer) service advertised that this build
   * does not know — set aside for diagnostics, never negotiable, never sent.
   */
  unrecognized?: { operations: string[]; features: string[]; keys: string[] };
}

const positiveInts = { kind: 'set', of: { kind: 'integer', min: 1, max: 1_000_000 } } as const;
const limit = (max: number) => ({ spec: { kind: 'integer', min: 1, max } as const, required: true, doc: '' });

const CAPABILITIES_FIELDS: Fields = {
  serviceId: { spec: { kind: 'string', pattern: SERVICE_ID_RE, describe: 'a service ID' }, required: true, doc: '' },
  contractVersions: { spec: positiveInts, required: true, doc: '' },
  graphFormats: { spec: positiveInts, required: true, doc: '' },
  operations: { spec: { kind: 'list', of: { kind: 'string' } }, required: true, doc: '' },
  preconditions: { spec: { kind: 'list', of: { kind: 'string', nonempty: true } }, required: true, doc: '' },
  receipts: { spec: { kind: 'boolean' }, required: true, doc: '' },
  snapshotStream: { spec: { kind: 'boolean' }, required: true, doc: '' },
  features: { spec: { kind: 'list', of: { kind: 'string' } }, required: true, doc: '' },
  limits: {
    spec: {
      kind: 'object',
      fields: {
        requestBytes: limit(2 ** 40),
        assetResponseBytes: limit(2 ** 40),
        queuedOperationsPerGraph: limit(1_000_000),
        historyPageDefault: limit(1_000_000),
        historyPageMax: limit(1_000_000),
      },
    },
    required: true,
    doc: '',
  },
  build: { spec: { kind: 'string', nonblank: true }, doc: '' },
};

const sortedUnique = <T extends string>(values: T[]): T[] => [...new Set(values)].sort(compareCodePoints);

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContractError('capabilities must be an object', 'ORK_BAD_REQUEST', { field: 'capabilities' });
  }
  return value as Record<string, unknown>;
}

function refuse(why: string, field: string): never {
  throw new ContractError(`capabilities ${why}`, 'ORK_VALIDATION', { field, reason: why });
}

/** Checks on known fields that hold in either direction. */
function checkKnownFields(caps: Capabilities): void {
  if (caps.limits.historyPageDefault > caps.limits.historyPageMax) refuse('page default exceeds the maximum', 'limits');
}

/**
 * Validate a capabilities document **a service is about to send**: strict.
 * Unknown keys refuse; operations must exist in the catalogue and features in
 * `FEATURES`; `UNSUPPORTED_IN_V1` names refuse; advertising any write without
 * receipts and `operationStatus` refuses, because every write's outcome is a
 * receipt.
 */
export function assertCapabilities(value: unknown): Capabilities {
  const caps = checkFields(CAPABILITIES_FIELDS, asObject(value), '') as unknown as Capabilities;
  for (const name of [...caps.operations, ...caps.features]) {
    if (UNSUPPORTED_IN_V1.includes(name)) refuse(`advertise ${name}, which v1 does not support`, 'operations');
  }
  for (const name of caps.operations) {
    if (!isOperationName(name)) refuse(`name an operation the contract does not define: ${name}`, 'operations');
  }
  for (const name of caps.features) {
    if (!Object.hasOwn(FEATURES, name)) refuse(`name an unknown feature: ${name}`, 'features');
  }
  for (const family of caps.preconditions as string[]) {
    if (!(PRECONDITION_FAMILIES as readonly string[]).includes(family)) {
      refuse(`name an unknown precondition family: ${family}`, 'preconditions');
    }
  }
  const writes = caps.operations.filter((name) => (OPERATIONS[name] as OperationSpec).tier === 'write');
  if (writes.length > 0 && !caps.receipts) refuse('advertise writes without receipts', 'receipts');
  if (writes.length > 0 && !caps.operations.includes('operationStatus')) {
    refuse('advertise writes without operationStatus receipt lookup', 'operations');
  }
  checkKnownFields(caps);
  return {
    ...caps,
    operations: sortedUnique(caps.operations),
    preconditions: sortedUnique(caps.preconditions),
    features: sortedUnique(caps.features),
  };
}

/**
 * Read a capabilities document **a client received**: tolerant of a newer v1
 * service. Every known field is validated as strictly as `assertCapabilities`
 * does — types, grammars, limits — but an operation or feature this build
 * does not know, and any unknown key, is set aside under `unrecognized`
 * instead of refusing the whole document. Set-aside names include anything in
 * `UNSUPPORTED_IN_V1`: a client can never come to rely on one.
 *
 * Cross-field promises a service makes about itself (writes need receipts)
 * are not re-litigated here; `negotiate` requires receipts and receipt lookup
 * for every write a client is about to send, which is the check that matters
 * on this side.
 */
export function parseCapabilities(value: unknown): Capabilities {
  const input = asObject(value);
  const caps = checkFields(CAPABILITIES_FIELDS, input, '', null, true) as unknown as Capabilities;
  const known = (names: string[], isKnown: (name: string) => boolean) => ({
    known: sortedUnique(names.filter(isKnown)),
    other: sortedUnique(names.filter((name) => !isKnown(name))),
  });
  const operations = known(caps.operations, isOperationName);
  const features = known(caps.features, (name) => Object.hasOwn(FEATURES, name));
  // A precondition family this build does not know is equally unusable here.
  const preconditions = (caps.preconditions as string[]).filter((family) =>
    (PRECONDITION_FAMILIES as readonly string[]).includes(family),
  ) as PreconditionFamily[];
  checkKnownFields(caps);
  return {
    ...caps,
    operations: operations.known as OperationName[],
    preconditions: sortedUnique(preconditions),
    features: features.known as FeatureName[],
    unrecognized: {
      operations: operations.other,
      features: features.other,
      keys: Object.keys(input).filter((key) => !Object.hasOwn(CAPABILITIES_FIELDS, key)).sort(compareCodePoints),
    },
  };
}

export interface CapabilitiesInput {
  serviceId: string;
  graphFormats: number[];
  /** What this service implements. There is no default. */
  operations: OperationName[];
  preconditions?: PreconditionFamily[];
  receipts: boolean;
  snapshotStream: boolean;
  features?: FeatureName[];
  limits?: Partial<Limits>;
  build?: string;
}

/** Build a strictly validated capabilities document from what a service implements. */
export function buildCapabilities(input: CapabilitiesInput): Capabilities {
  return assertCapabilities({
    serviceId: input.serviceId,
    contractVersions: [...SUPPORTED_CONTRACT_VERSIONS],
    graphFormats: input.graphFormats,
    operations: input.operations,
    preconditions: input.preconditions ?? [],
    receipts: input.receipts,
    snapshotStream: input.snapshotStream,
    features: input.features ?? [],
    limits: { ...DEFAULT_LIMITS, ...input.limits },
    ...(input.build === undefined ? {} : { build: input.build }),
  });
}

/** What a client needs before it relies on a service. */
export interface Requirement {
  /** Contract versions the client speaks; default this build's. */
  contractVersions?: readonly number[];
  operations?: readonly OperationName[];
  features?: readonly FeatureName[];
  graphFormats?: readonly number[];
  snapshotStream?: boolean;
}

export type Negotiation =
  | { ok: true; contractVersion: number }
  | {
      ok: false;
      error: { code: 'ORK_CAPABILITY_UNSUPPORTED'; message: string; details: Record<string, unknown> };
    };

/**
 * Decide whether a service satisfies a requirement. Pure, local, and run
 * before any request it guards. Each required operation brings its own
 * implied needs: a write needs `receipts` and its precondition families.
 */
export function negotiate(caps: Capabilities, need: Requirement = {}): Negotiation {
  const versions = need.contractVersions ?? SUPPORTED_CONTRACT_VERSIONS;
  const shared = versions.filter((v) => caps.contractVersions.includes(v));
  const missing: Record<string, unknown> = {};
  if (shared.length === 0) missing.contractVersions = [...versions];
  const operations = (need.operations ?? []).filter((name) => !caps.operations.includes(name));
  if (operations.length > 0) missing.operations = operations;
  const preconditions = new Set<PreconditionFamily>();
  let needsReceipts = false;
  for (const name of need.operations ?? []) {
    // A name this build does not define can never be satisfied; it is
    // already reported missing above, since no parsed document lists one.
    if (!isOperationName(name)) continue;
    const op = OPERATIONS[name] as OperationSpec;
    for (const family of op.preconditions) if (!caps.preconditions.includes(family)) preconditions.add(family);
    if (op.tier === 'write') needsReceipts = true;
  }
  // A write's outcome is a receipt, and recovering it after an uncertain
  // reply needs receipt lookup: both are implied by sending any write.
  if (needsReceipts && !caps.operations.includes('operationStatus')) {
    missing.operations = [...((missing.operations as string[] | undefined) ?? []), 'operationStatus'];
  }
  if (preconditions.size > 0) missing.preconditions = [...preconditions].sort();
  if (needsReceipts && !caps.receipts) missing.receipts = true;
  const features = (need.features ?? []).filter((name) => !caps.features.includes(name));
  if (features.length > 0) missing.features = features;
  const formats = (need.graphFormats ?? []).filter((format) => !caps.graphFormats.includes(format));
  if (formats.length > 0) missing.graphFormats = formats;
  if (need.snapshotStream && !caps.snapshotStream) missing.snapshotStream = true;
  if (Object.keys(missing).length > 0) {
    return {
      ok: false,
      error: {
        code: 'ORK_CAPABILITY_UNSUPPORTED',
        message: `service ${caps.serviceId} does not support: ${Object.keys(missing).join(', ')}`,
        details: { serviceId: caps.serviceId, missing },
      },
    };
  }
  return { ok: true, contractVersion: Math.max(...shared) };
}

/** `negotiate`, throwing the refusal — the guard a client runs before sending. */
export function requireCapabilities(caps: Capabilities, need: Requirement): number {
  const outcome = negotiate(caps, need);
  if (!outcome.ok) throw new ContractError(outcome.error.message, outcome.error.code, outcome.error.details);
  return outcome.contractVersion;
}
