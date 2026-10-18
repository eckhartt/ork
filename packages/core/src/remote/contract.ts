/**
 * RemoteContract v1 — the single schema owner for HTTP, MCP, CLI and GUI
 * (specification `01M44SZ5ZZ`, Implementation Decisions §4).
 *
 * What lives here, once:
 *
 * - the **operation catalogue**: every graph operation and service read, its
 *   tier (read or write), its scope (graph or service) and its exact allowed
 *   arguments;
 * - the **envelopes**: success and failure answers, with the graph-scoped
 *   fields omitted rather than invented when they do not apply;
 * - the **receipt** shape for durable operation outcomes;
 * - the **error codes** and the HTTP statuses they travel with;
 * - the **HTTP routes** and **MCP tool names** derived from the catalogue;
 * - the **request digest** a journal compares retries by.
 *
 * Defining an operation here is not implementing it. Which operations a
 * running service actually serves is what its capabilities document says
 * (`capabilities.ts`), and a capabilities document may only list operations
 * that exist here. Nothing in this module talks to a network, a filesystem or
 * a store: it is the vocabulary, and it sits in the browser-safe
 * `@ork/core/remote` closure.
 */

import { PROTECTED_META_KEYS } from '../types.js';
import { canonicalDigest } from './canonical.js';
import {
  GENERATION_RE,
  NODE_ID_RE,
  OPERATION_ID_RE,
  REVISION_RE,
  TYPE_NAME_RE,
} from './patterns.js';
import { QUERY_FIELD_NAMES, queryFieldsFor, refineQueryArgs } from './query.js';
import { ContractError, checkFields, checkValue, type Field, type Fields, type Spec } from './schema.js';

/** The one contract version this build speaks. */
export const CONTRACT_VERSION = 1;

/** Every contract version this build can negotiate. */
export const SUPPORTED_CONTRACT_VERSIONS: readonly number[] = [CONTRACT_VERSION];

// ── identifier grammars beyond the shared patterns ────────────────────

/** Graph IDs are server-minted ULIDs. */
export const GRAPH_ID_RE = NODE_ID_RE;
/** Service IDs are random, stable and opaque: the operation-ID grammar. */
export const SERVICE_ID_RE = OPERATION_ID_RE;
/** Layout canvas IDs: the grammar `OrkStore.readLayout` accepts. */
export const CANVAS_ID_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;
/** Prompt names: the grammar `OrkStore.readPrompt` accepts, minus any `..`. */
export const PROMPT_NAME_RE = /^(?!.*\.\.)[0-9A-Za-z._-]+$/;
/**
 * Graph asset IDs index an artifact inventory: the committed file's own name
 * under `assets/`, never a path or URL. Dots are allowed (`logo.png`), a
 * leading dot is not — so `.`, `..` and hidden files never name an asset —
 * and no separator, colon, percent or whitespace can appear.
 */
export const ASSET_ID_RE = /^(?!\.)[A-Za-z0-9._-]{1,128}$/;
/** Claim tokens: 256 random bits, lowercase hex. */
export const CLAIM_TOKEN_RE = /^[0-9a-f]{64}$/;
/** A revision-bound history cursor: opaque and printable. */
export const CURSOR_RE = /^[A-Za-z0-9._:+/=-]{1,512}$/;
/** Meta keys: anything printable without whitespace, minus the reserved names. */
export const META_KEY_RE = /^[^\s]{1,256}$/;
/** Keys a meta patch can never name: prototype hazards and the claim fields. */
export const RESERVED_META_KEYS: readonly string[] = [
  '__proto__',
  'constructor',
  'prototype',
  ...PROTECTED_META_KEYS,
];
/** History pages: default and maximum entries. */
export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 500;

// ── specs ─────────────────────────────────────────────────────────────

const nodeId: Spec = { kind: 'string', pattern: NODE_ID_RE, describe: 'a full node ID (ULID)' };
const typeName: Spec = { kind: 'string', pattern: TYPE_NAME_RE, describe: 'a type name' };
/**
 * The four status categories, spelled out rather than imported: `status.ts`
 * is outside this closure, and a test pins the two lists equal.
 */
export const STATUS_CATEGORY_NAMES = ['todo', 'active', 'done', 'dropped'] as const;
/**
 * A declared type lifecycle: an ordered, nonempty list — order is meaning,
 * the first is a new node's status — of `{ name, category }`. Status names are
 * held to the type-name grammar, since each is an `ork status` argument too.
 */
const declaredStatuses: Spec = {
  kind: 'list',
  nonempty: true,
  of: {
    kind: 'object',
    fields: {
      name: { spec: { kind: 'string', pattern: TYPE_NAME_RE, describe: 'a status name' }, required: true, doc: 'Status name.' },
      category: { spec: { kind: 'enum', values: STATUS_CATEGORY_NAMES }, required: true, doc: 'Status category.' },
    },
  },
};
const nonblank: Spec = { kind: 'string', nonblank: true };
const objectVersion: Spec = {
  kind: 'string',
  pattern: /^object-v1:[0-9a-f]{64}$/,
  describe: 'an object-v1 version',
};
const bodyVersion: Spec = {
  kind: 'string',
  pattern: /^body-v1:[0-9a-f]{64}$/,
  describe: 'a body-v1 version',
};
const generation: Spec = { kind: 'string', pattern: GENERATION_RE, describe: 'an authority generation' };
const revision: Spec = { kind: 'string', pattern: REVISION_RE, describe: 'a Git revision' };
const operationId: Spec = {
  kind: 'string',
  pattern: OPERATION_ID_RE,
  describe: '16–128 letters, digits, hyphens or underscores',
};
const edge: Spec = {
  kind: 'object',
  fields: {
    type: { spec: typeName, required: true, doc: 'Edge type (live taxonomy).' },
    to: { spec: nodeId, required: true, doc: 'Target node, inside this graph.' },
  },
};
const metaPatch: Spec = {
  kind: 'record',
  key: META_KEY_RE,
  value: { kind: 'json' },
  nonempty: true,
  reservedKeys: RESERVED_META_KEYS,
};
const bindingValue: Spec = { kind: 'nullable', of: { kind: 'json' } };
const bindingPatch: Spec = { kind: 'record', key: /^(pr|branch)$/, value: bindingValue, nonempty: true };
const versionMap = (key: RegExp): Spec => ({ kind: 'record', key, value: objectVersion, nonempty: true });

const f = (spec: Spec, doc: string, extra: Partial<Field> = {}): Field => ({ spec, doc, ...extra });
const req = (spec: Spec, doc: string): Field => f(spec, doc, { required: true });
const pre = (spec: Spec, doc: string): Field => f(spec, doc, { precondition: true });

const EXPECT_GENERATION_READ = f(generation, 'Refuse if the authority generation has moved.');
const EXPECT_GENERATION_WRITE = pre(generation, 'The authority generation this write was prepared against.');
const OPERATION_ID = req(operationId, 'Client-generated durable operation ID (random UUID).');

// ── the catalogue ─────────────────────────────────────────────────────

export type Tier = 'read' | 'write';
export type Scope = 'graph' | 'service';

export interface OperationSpec {
  tier: Tier;
  scope: Scope;
  /** The operation's own arguments, beyond graph selection. */
  args: Fields;
  /** Does this operation take the shared query input (and so its combination rules)? */
  query?: boolean;
  /** Which version families a client must find advertised before sending it. */
  preconditions: ReadonlyArray<'body-v1' | 'object-v1'>;
  doc: string;
}

const read = (args: Fields, doc: string, extra: Partial<OperationSpec> = {}): OperationSpec => ({
  tier: 'read',
  scope: 'graph',
  args: { expectGeneration: EXPECT_GENERATION_READ, ...args },
  preconditions: [],
  doc,
  ...extra,
});

const write = (
  args: Fields,
  doc: string,
  preconditions: OperationSpec['preconditions'] = ['object-v1'],
): OperationSpec => ({
  tier: 'write',
  scope: 'graph',
  args: { expectGeneration: EXPECT_GENERATION_WRITE, operationId: OPERATION_ID, ...args },
  preconditions,
  doc,
});

const service = (args: Fields, doc: string): OperationSpec => ({
  tier: 'read',
  scope: 'service',
  args,
  preconditions: [],
  doc,
});

/**
 * Every operation the v1 contract defines. Argument names are exact: an
 * unknown key refuses with `ORK_BAD_REQUEST`, a known query field outside an
 * operation's subset with `ORK_VALIDATION`.
 */
export const OPERATIONS = {
  // Service reads — `GET /v1/capabilities`, `GET /v1/graphs`, and receipt lookup.
  capabilities: service({}, 'What this service serves: contract versions, operations, features, limits.'),
  listGraphs: service({}, 'Registered graphs with availability; no suspended content.'),
  operationStatus: service(
    { operationId: req(operationId, 'The operation to look up.') },
    "A durable operation's receipt; graph-scoped by its route.",
  ),

  // Graph reads.
  info: read({}, 'Configuration and graph-relative artifact descriptors; no server paths.'),
  snapshot: read({}, 'Every node, every loader problem, every version: complete and unfiltered.'),
  resolve: read({ ref: req(nonblank, 'ID, unique ID prefix or slug fragment.') }, 'One node by ref, unfiltered.'),
  body: read({ nodeId: req(nodeId, 'The node.') }, 'Canonical body with bodyVersion and structural versions.'),
  search: read(queryFieldsFor('search', ['query']), 'Substring search; no hidden-type default.', {
    query: true,
  }),
  list: read(queryFieldsFor('list'), 'The ls walk: visibility gates, root anchoring, hidden count.', {
    query: true,
  }),
  frontier: read(
    {
      ...queryFieldsFor('frontier'),
      blocked: f({ kind: 'boolean' }, "The complement, as `ork frontier --blocked`: open nodes that are blocked, and by what.", {
        default: false,
      }),
    },
    'Takeable nodes under a root by core rules.',
    { query: true },
  ),
  context: read({ nodeId: req(nodeId, 'The node.') }, 'Core context derivation for one node.', {
    query: true,
  }),
  backlinks: read({ nodeId: req(nodeId, 'The target node.') }, 'Every incoming edge, unfiltered.', {
    query: true,
  }),
  export: read({}, 'The whole graph as one document, loader problems included.', { query: true }),
  nodeHistory: read(
    {
      nodeId: req(nodeId, 'The node.'),
      limit: f({ kind: 'integer', min: 1, max: HISTORY_PAGE_MAX }, 'Page size.', {
        default: HISTORY_PAGE_DEFAULT,
      }),
      cursor: f({ kind: 'string', pattern: CURSOR_RE, describe: 'a history cursor' }, 'Revision-bound page cursor.'),
    },
    "One node's history, paged on one immutable revision.",
  ),
  activityLog: read(
    {
      limit: f({ kind: 'integer', min: 1, max: HISTORY_PAGE_MAX }, 'Page size.', {
        default: HISTORY_PAGE_DEFAULT,
      }),
      cursor: f({ kind: 'string', pattern: CURSOR_RE, describe: 'a history cursor' }, 'Revision-bound page cursor.'),
    },
    'Graph activity, paged on one immutable revision.',
  ),
  readPrompt: read(
    { name: req({ kind: 'string', pattern: PROMPT_NAME_RE, describe: 'a prompt name' }, 'Prompt file name.') },
    'A committed prompt and its version.',
  ),
  readLayout: read(
    { canvasId: req({ kind: 'string', pattern: CANVAS_ID_RE, describe: 'a canvas ID' }, 'Canvas ID.') },
    'A committed layout artifact and its version.',
  ),
  readAsset: read(
    { assetId: req({ kind: 'string', pattern: ASSET_ID_RE, describe: 'an asset ID' }, 'Indexed asset ID.') },
    'A committed graph asset from the indexed inventory; never a path or URL.',
  ),
  claimInfo: read({ nodeId: req(nodeId, 'The node.') }, 'The current claim owner/token, or null.'),
  publicationStatus: read(
    {},
    'Safe GitHub publication and recovery-checkpoint status: accepted, published and recoverable, reported separately. ' +
      'A read: it records nothing, requests no catch-up and schedules no publication (that is `sync`).',
  ),

  // Graph writes. Every one also requires expectGeneration and operationId.
  create: write(
    {
      type: req(typeName, 'A human-authored type; app-authored types refuse.'),
      title: req(nonblank, 'Title.'),
      body: f({ kind: 'string' }, 'Initial body (canonicalized).'),
      status: f(nonblank, "Initial status; default is the type's first."),
      parent: f(nodeId, 'Parent node, inside this graph.'),
      edges: f({ kind: 'list', of: edge }, 'Initial edges, inside this graph.'),
      bindings: f(bindingPatch, 'Initial bindings.'),
      meta: f(metaPatch, 'Initial metadata; protected claim keys refuse.'),
    },
    'Create a node under a reserved ID.',
    [],
  ),
  setBody: write(
    {
      nodeId: req(nodeId, 'The node.'),
      body: req({ kind: 'string' }, 'Replacement body (canonicalized).'),
      expectBodyVersion: pre(bodyVersion, 'The body version this replaces.'),
    },
    'Conditionally replace a body.',
    ['body-v1'],
  ),
  setTitle: write(
    {
      nodeId: req(nodeId, 'The node.'),
      title: req(nonblank, 'New title.'),
      expectVersion: pre(objectVersion, 'The title version this replaces.'),
    },
    'Set the title.',
  ),
  setStatus: write(
    {
      nodeId: req(nodeId, 'The node.'),
      status: req(nonblank, 'New status name.'),
      expectVersion: pre(objectVersion, 'The status/type pair version.'),
    },
    'Set the status.',
  ),
  setParent: write(
    {
      nodeId: req(nodeId, 'The node.'),
      parent: req({ kind: 'nullable', of: nodeId }, 'New parent, or null to unparent.'),
      expectVersion: pre(objectVersion, 'The old parent version.'),
    },
    'Move the node; cycles refuse.',
  ),
  retype: write(
    {
      nodeId: req(nodeId, 'The node.'),
      type: req(typeName, 'New type.'),
      expectVersion: pre(objectVersion, 'The status/type pair version.'),
      expectFrontmatterVersion: pre(objectVersion, 'The complete non-body frontmatter version.'),
    },
    'Change the type.',
  ),
  addEdge: write(
    {
      nodeId: req(nodeId, 'Source node.'),
      edgeType: req(typeName, 'Relation type.'),
      to: req(nodeId, 'Target node, inside this graph.'),
      expectVersion: pre(objectVersion, 'Membership version of this (type, to) tuple.'),
    },
    'Add one edge.',
  ),
  removeEdge: write(
    {
      nodeId: req(nodeId, 'Source node.'),
      edgeType: req(typeName, 'Relation type.'),
      to: req(nodeId, 'Target node.'),
      expectVersion: pre(objectVersion, 'Membership version of this (type, to) tuple.'),
    },
    'Remove one edge.',
  ),
  setBindings: write(
    {
      nodeId: req(nodeId, 'The node.'),
      patch: req(bindingPatch, 'Field-wise patch; null deletes.'),
      expectVersions: pre(versionMap(/^(pr|branch)$/), 'One version per touched key.'),
    },
    'Patch bindings key by key.',
  ),
  setMeta: write(
    {
      nodeId: req(nodeId, 'The node.'),
      patch: req(metaPatch, 'Field-wise patch; null deletes; claim keys refuse.'),
      expectVersions: pre(versionMap(META_KEY_RE), 'One version per touched key.'),
    },
    'Patch metadata key by key.',
  ),
  claim: write(
    { nodeId: req(nodeId, 'The node.'), owner: req(nonblank, 'Owner label.') },
    'Acquire the claim atomically; an equal label is not the same claim.',
    [],
  ),
  release: write(
    {
      nodeId: req(nodeId, 'The node.'),
      token: req({ kind: 'string', pattern: CLAIM_TOKEN_RE, describe: 'a claim token' }, 'The current claim token.'),
    },
    'Release the claim by its token.',
    [],
  ),
  forceRelease: write(
    { nodeId: req(nodeId, 'The node.'), expectClaimVersion: pre(objectVersion, 'The claim version inspected.') },
    'Break the claim that was inspected, and only that one.',
  ),
  archive: write(
    { nodeId: req(nodeId, 'The node.'), expectVersion: pre(objectVersion, 'The archived-field version.') },
    'Set the archived flag without changing status.',
  ),
  restore: write(
    { nodeId: req(nodeId, 'The node.'), expectVersion: pre(objectVersion, 'The archived-field version.') },
    'Clear the archived flag (unarchive; never service recovery).',
  ),
  writeLayout: write(
    {
      canvasId: req({ kind: 'string', pattern: CANVAS_ID_RE, describe: 'a canvas ID' }, 'Canvas ID.'),
      layout: req({ kind: 'json' }, 'The layout document: a JSON object.'),
      expectVersion: pre(objectVersion, 'The layout artifact version.'),
    },
    'Write the graph-owned legacy layout artifact.',
  ),
  addTypes: write(
    {
      names: req({ kind: 'set', of: typeName }, 'Type names to add: a seed type verbatim, any other name as the fixed scaffold.'),
      statuses: f(
        { kind: 'record', key: TYPE_NAME_RE, value: declaredStatuses, nonempty: true },
        'Optional: by type name, the statuses a new non-seed type is declared with, in order; the first is the default. Every key must be in names.',
      ),
      expectConfigVersion: pre(objectVersion, 'The configuration version.'),
    },
    'Add taxonomy types; present ones are no-ops unless their statuses are declared, which refuses.',
  ),
  adoptSeedTypes: write(
    { expectConfigVersion: pre(objectVersion, 'The configuration version.') },
    'Adopt every missing seed type.',
  ),
  closeout: write(
    {
      parentId: req(nodeId, 'The node the session record closes out.'),
      markdown: req(nonblank, 'Closeout Markdown.'),
      title: f(nonblank, 'Optional title.'),
    },
    'Create an immutable session record; starts no execution.',
    [],
  ),
  sync: write(
    { revision: f(revision, 'The accepted revision to publish; default the current one.') },
    'Request publication catch-up; never pull/rebase/push.',
    [],
  ),
} as const satisfies Record<string, OperationSpec>;

export type OperationName = keyof typeof OPERATIONS;

export const OPERATION_NAMES = Object.keys(OPERATIONS) as OperationName[];

export function isOperationName(value: unknown): value is OperationName {
  return typeof value === 'string' && Object.hasOwn(OPERATIONS, value);
}

/** The catalogue entry, or `ORK_BAD_REQUEST` for a name the contract does not define. */
export function operationSpec(name: unknown): OperationSpec {
  if (!isOperationName(name)) {
    throw new ContractError(`unknown operation ${JSON.stringify(name)}`, 'ORK_BAD_REQUEST', {
      field: 'operation',
      reason: 'unknown operation',
    });
  }
  return OPERATIONS[name];
}

/** Every field name any operation accepts, plus every query field. */
const ALL_KNOWN_FIELDS: ReadonlySet<string> = new Set([
  ...QUERY_FIELD_NAMES,
  ...Object.values(OPERATIONS as Record<string, OperationSpec>).flatMap((op) => Object.keys(op.args)),
]);

/**
 * Validate and normalize one operation's arguments.
 *
 * The result is the canonical argument object: defaults filled in, sets
 * de-duplicated and sorted, unknown keys refused. For writes, `setMeta` and
 * `setBindings` also require exactly one expected version per touched key.
 */
export function validateArgs(name: unknown, input: unknown): Record<string, unknown> {
  const op = operationSpec(name);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ContractError(`${String(name)} arguments must be an object`, 'ORK_BAD_REQUEST', {
      reason: 'not an object',
    });
  }
  const args = checkFields(op.args, input as Record<string, unknown>, '', {
    keys: ALL_KNOWN_FIELDS,
    why: `is not accepted by ${String(name)}`,
  });
  if (op.query) refineQueryArgs(args);
  if (name === 'setMeta' || name === 'setBindings') checkTouchedVersions(args);
  if (name === 'addTypes') checkDeclaredTypes(args);
  return args;
}

/** A status declaration names a type being added, never one beside the request. */
function checkDeclaredTypes(args: Record<string, unknown>): void {
  if (args.statuses === undefined) return;
  const names = args.names as string[];
  const stray = Object.keys(args.statuses as Record<string, unknown>).filter((key) => !names.includes(key));
  if (stray.length > 0) {
    throw new ContractError(`statuses must name only types in names; not in names: ${stray.join(', ')}`, 'ORK_VALIDATION', {
      field: 'statuses',
      reason: 'not in names',
      keys: stray,
    });
  }
}

function checkTouchedVersions(args: Record<string, unknown>): void {
  const patch = Object.keys(args.patch as Record<string, unknown>);
  const versions = Object.keys(args.expectVersions as Record<string, unknown>);
  const missing = patch.filter((key) => !versions.includes(key));
  if (missing.length > 0) {
    throw new ContractError(
      `expectVersions must name every touched key; missing ${missing.join(', ')}`,
      'ORK_PRECONDITION_REQUIRED',
      { field: 'expectVersions', reason: 'missing precondition', keys: missing },
    );
  }
  const extra = versions.filter((key) => !patch.includes(key));
  if (extra.length > 0) {
    throw new ContractError(
      `expectVersions names keys the patch does not touch: ${extra.join(', ')}`,
      'ORK_VALIDATION',
      { field: 'expectVersions', reason: 'untouched key', keys: extra },
    );
  }
}

/** The arguments an MCP tool takes: the operation's own, plus `graphId` for graph scope. */
export function mcpToolFields(name: OperationName): Fields {
  const op: OperationSpec = OPERATIONS[name];
  if (op.scope === 'service' && name !== 'operationStatus') return op.args;
  return {
    graphId: req({ kind: 'string', pattern: GRAPH_ID_RE, describe: 'a graph ID' }, 'The graph.'),
    ...op.args,
  };
}

// ── routes and tool names ─────────────────────────────────────────────

export const HTTP_PREFIX = '/v1';
export const CAPABILITIES_ROUTE = `${HTTP_PREFIX}/capabilities`;
export const GRAPHS_ROUTE = `${HTTP_PREFIX}/graphs`;

/** `POST /v1/graphs/{graphId}/operations/{operation}` for a graph operation. */
export function operationRoute(graphId: string, name: OperationName): string {
  const op: OperationSpec = OPERATIONS[name];
  if (op.scope !== 'graph') throw new ContractError(`${name} is not a graph operation`, 'ORK_BAD_REQUEST');
  if (!GRAPH_ID_RE.test(graphId)) throw new ContractError('bad graph ID', 'ORK_VALIDATION', { field: 'graphId' });
  return `${GRAPHS_ROUTE}/${graphId}/operations/${name}`;
}

/** `GET /v1/graphs/{graphId}/operations/{operationId}` — receipt lookup. */
export function receiptRoute(graphId: string, id: string): string {
  if (!GRAPH_ID_RE.test(graphId)) throw new ContractError('bad graph ID', 'ORK_VALIDATION', { field: 'graphId' });
  if (!OPERATION_ID_RE.test(id)) throw new ContractError('bad operation ID', 'ORK_VALIDATION', { field: 'operationId' });
  return `${GRAPHS_ROUTE}/${graphId}/operations/${id}`;
}

/** The HTTP method and path shape each service read and graph operation uses. */
export function httpBinding(name: OperationName): { method: 'GET' | 'POST'; path: string } {
  if (name === 'capabilities') return { method: 'GET', path: CAPABILITIES_ROUTE };
  if (name === 'listGraphs') return { method: 'GET', path: GRAPHS_ROUTE };
  if (name === 'operationStatus') return { method: 'GET', path: `${GRAPHS_ROUTE}/{graphId}/operations/{operationId}` };
  return { method: 'POST', path: `${GRAPHS_ROUTE}/{graphId}/operations/${name}` };
}

/** `ork_` plus the catalogue name in snake case: `nodeHistory` → `ork_node_history`. */
export function mcpToolName(name: OperationName): string {
  return `ork_${name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
}

/** The catalogue name an MCP tool name maps to, or null. No generic RPC tool exists. */
export function operationForTool(tool: string): OperationName | null {
  return OPERATION_NAMES.find((name) => mcpToolName(name) === tool) ?? null;
}

// ── errors ────────────────────────────────────────────────────────────

/**
 * Every error code the contract defines, with the HTTP statuses it may travel
 * with. MCP carries the same codes and details in structured tool errors.
 * `ORK_LIMIT` is 413 for size and 429 for admission.
 *
 * `ORK_AMBIGUOUS` is the store's existing refusal for a ref matching more
 * than one node ("ambiguous refs refuse"); `ORK_OPERATION_NOT_FOUND` is the
 * missing-receipt answer — never proof that a lost request did not execute.
 */
export const ERROR_CODES = {
  ORK_UNAUTHENTICATED: [401],
  ORK_SCOPE_DENIED: [403],
  ORK_GRAPH_NOT_FOUND: [404],
  ORK_NOT_FOUND: [404],
  ORK_OPERATION_NOT_FOUND: [404],
  ORK_PRECONDITION_REQUIRED: [428],
  ORK_STALE_GENERATION: [409],
  ORK_BODY_CONFLICT: [409],
  ORK_OBJECT_CONFLICT: [409],
  ORK_OPERATION_ID_REUSED: [409],
  ORK_CLAIM_CONFLICT: [409],
  ORK_CLAIM_TOKEN_MISMATCH: [409],
  ORK_FROZEN: [409],
  ORK_CYCLE: [409],
  ORK_CAPABILITY_UNSUPPORTED: [409],
  /**
   * A rejected outcome that restart reconciliation proved never committed:
   * definitive, not retry-later. An identical retry of the same operation ID
   * answers it again with the rejected receipt; nothing was written.
   */
  ORK_INTERRUPTED: [409],
  ORK_GRAPH_SUSPENDED: [423],
  ORK_BAD_REQUEST: [400],
  ORK_VALIDATION: [400],
  ORK_AMBIGUOUS: [400],
  ORK_LIMIT: [413, 429],
  ORK_RECOVERY_REQUIRED: [503],
  ORK_UNAVAILABLE: [503],
} as const satisfies Record<string, readonly number[]>;

export type ErrorCode = keyof typeof ERROR_CODES;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value);
}

/** The HTTP status for a code; `ORK_LIMIT` needs to know which limit. */
export function httpStatusOf(code: ErrorCode, limit: 'size' | 'admission' = 'size'): number {
  if (code === 'ORK_LIMIT') return limit === 'admission' ? 429 : 413;
  return ERROR_CODES[code][0];
}

export interface ContractErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

// ── receipts ──────────────────────────────────────────────────────────

export const RECEIPT_STATES = ['pending', 'committed', 'rejected', 'unknown'] as const;
export type ReceiptState = (typeof RECEIPT_STATES)[number];

/**
 * A durable operation outcome. `changed` and `revision` are omitted while the
 * outcome is pending or unknown — not defaulted, because a default would be a
 * claim about an effect nobody has established. `committed` carries both
 * (`changed: false` is a committed no-op). `rejected` means the server proved
 * no graph mutation; it may carry the unchanged revision and `changed: false`.
 * `errorCode` explains a rejected or unknown outcome and never accompanies a
 * committed one.
 */
export interface Receipt {
  operationId: string;
  graphId: string;
  generation: string;
  state: ReceiptState;
  changed?: boolean;
  affectedIds: string[];
  revision?: string;
  errorCode?: string;
}

/** The shape every error code has; a reader accepts an unknown code of this shape. */
export const ERROR_CODE_SHAPE_RE = /^ORK_[A-Z0-9_]{1,64}$/;

/** A receipt's fields, as `parseReceipt` checks them. Adapters derive their published schemas from these. */
export const RECEIPT_FIELDS: Fields = {
  operationId: req(operationId, ''),
  graphId: req({ kind: 'string', pattern: GRAPH_ID_RE, describe: 'a graph ID' }, ''),
  generation: req(generation, ''),
  state: req({ kind: 'enum', values: RECEIPT_STATES }, ''),
  changed: f({ kind: 'boolean' }, ''),
  affectedIds: req({ kind: 'list', of: nodeId }, ''),
  revision: f(revision, ''),
  errorCode: f({ kind: 'string', pattern: ERROR_CODE_SHAPE_RE, describe: 'an ORK_ error code' }, ''),
};

/**
 * Strict to produce, tolerant to consume — for receipts, envelopes and
 * capabilities alike. A service builds what it sends in `strict` mode, where
 * an unknown key is a bug and refuses. A client reads what it receives in
 * `tolerant` mode, where an unknown key is a newer v1 peer's additive field
 * and is dropped. Every field the contract knows is validated identically in
 * both, and every cross-field rule below holds in both: tolerance admits
 * unknown additions, never a malformed known field. A change that alters the
 * meaning of a known field is a new contract version, not an addition.
 */
export type ParseMode = 'strict' | 'tolerant';

/**
 * Validate a receipt, including the per-state field rules. `tolerant` (the
 * default, for a client reading a service's answer) drops unknown keys.
 */
export function parseReceipt(value: unknown, where = 'receipt', mode: ParseMode = 'tolerant'): Receipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContractError(`${where} must be an object`, 'ORK_BAD_REQUEST', { field: where });
  }
  const receipt = checkFields(
    RECEIPT_FIELDS,
    value as Record<string, unknown>,
    where,
    null,
    mode === 'tolerant',
  ) as unknown as Receipt;
  const bad = (why: string): never => {
    throw new ContractError(`${where} ${why}`, 'ORK_VALIDATION', { field: where, reason: why });
  };
  switch (receipt.state) {
    case 'pending':
    case 'unknown':
      if (receipt.changed !== undefined) bad(`is ${receipt.state}: changed must be omitted`);
      if (receipt.revision !== undefined) bad(`is ${receipt.state}: revision must be omitted`);
      if (receipt.state === 'pending' && receipt.errorCode !== undefined) bad('is pending: errorCode must be omitted');
      break;
    case 'committed':
      if (receipt.changed === undefined) bad('is committed: changed is required');
      if (receipt.revision === undefined) bad('is committed: revision is required');
      if (receipt.errorCode !== undefined) bad('is committed: errorCode must be omitted');
      break;
    case 'rejected':
      if (receipt.changed === true) bad('is rejected: changed cannot be true');
      break;
  }
  return receipt;
}

// ── envelopes ─────────────────────────────────────────────────────────

/**
 * Every answer. Graph-scoped answers name `graphId` and, once known, the
 * `generation` and the committed `revision` the data describes; an error
 * before a revision is safely known omits them rather than inventing empty
 * IDs.
 */
interface EnvelopeBase {
  contractVersion: typeof CONTRACT_VERSION;
  serviceId: string;
  graphId?: string;
  generation?: string;
  revision?: string;
}

export interface SuccessEnvelope<T = unknown> extends EnvelopeBase {
  ok: true;
  result: T;
  receipt?: Receipt;
}

export interface FailureEnvelope extends EnvelopeBase {
  ok: false;
  error: ContractErrorBody;
  /** A write's durable receipt, when its outcome has one (e.g. a held unknown). */
  receipt?: Receipt;
}

export type Envelope<T = unknown> = SuccessEnvelope<T> | FailureEnvelope;

/** An envelope's fields, as `parseEnvelope` checks them. Adapters derive their published schemas from these. */
export const ENVELOPE_FIELDS: Fields = {
  contractVersion: req({ kind: 'integer', min: 1, max: 1_000_000 }, ''),
  serviceId: req({ kind: 'string', pattern: SERVICE_ID_RE, describe: 'a service ID' }, ''),
  ok: req({ kind: 'boolean' }, ''),
  graphId: f({ kind: 'string', pattern: GRAPH_ID_RE, describe: 'a graph ID' }, ''),
  generation: f(generation, ''),
  revision: f(revision, ''),
  result: f({ kind: 'json' }, ''),
  error: f(
    {
      kind: 'object',
      fields: {
        code: req({ kind: 'string', pattern: ERROR_CODE_SHAPE_RE, describe: 'an ORK_ error code' }, ''),
        message: req({ kind: 'string' }, ''),
        details: f({ kind: 'record', key: /^.+$/, value: { kind: 'json' } }, ''),
      },
    },
    '',
  ),
  receipt: f({ kind: 'json' }, ''),
};

/**
 * Validate an envelope. A success needs `result` and no `error`, a failure
 * the reverse; `revision` needs `generation` and `generation` needs
 * `graphId`; a receipt must belong to the envelope's graph and generation,
 * and a success never carries a rejected receipt. The contract version must
 * be this build's: a different version is not an addition.
 *
 * `tolerant` (the default) is a client reading an answer: unknown keys — on
 * the envelope, its error or its receipt — are dropped, so a later v1 service
 * can add a field. `strict` is a service checking what it is about to send:
 * an unknown key refuses (`successEnvelope`/`failureEnvelope` use it).
 *
 * An error code outside this build's catalogue is accepted if it has the
 * `ORK_` shape — a newer server may refuse for a reason this client cannot
 * name — and the client treats it as an unrecognized refusal.
 */
export function parseEnvelope(value: unknown, mode: ParseMode = 'tolerant'): Envelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContractError('envelope must be an object', 'ORK_BAD_REQUEST', { field: 'envelope' });
  }
  const env = checkFields(
    ENVELOPE_FIELDS,
    value as Record<string, unknown>,
    '',
    null,
    mode === 'tolerant',
  ) as Record<string, unknown>;
  const bad = (why: string, field = 'envelope'): never => {
    throw new ContractError(`envelope ${why}`, 'ORK_VALIDATION', { field, reason: why });
  };
  if (env.contractVersion !== CONTRACT_VERSION) bad(`contract version ${env.contractVersion} is not supported`, 'contractVersion');
  if (env.revision !== undefined && env.generation === undefined) bad('names a revision without a generation', 'revision');
  if (env.generation !== undefined && env.graphId === undefined) bad('names a generation without a graph', 'generation');
  if (env.ok === true) {
    if (!Object.hasOwn(env, 'result')) bad('is ok but has no result', 'result');
    if (env.error !== undefined) bad('is ok but carries an error', 'error');
  } else {
    if (env.error === undefined) bad('is not ok but has no error', 'error');
    if (Object.hasOwn(env, 'result')) bad('is not ok but carries a result', 'result');
  }
  if (env.receipt !== undefined) {
    const receipt = parseReceipt(env.receipt, 'receipt', mode);
    if (receipt.graphId !== env.graphId) bad('carries a receipt for another graph', 'receipt');
    if (env.generation !== undefined && receipt.generation !== env.generation) {
      bad('carries a receipt from another generation', 'receipt');
    }
    if (env.ok === true && receipt.state === 'rejected') bad('is ok but carries a rejected receipt', 'receipt');
    env.receipt = receipt;
  }
  return env as unknown as Envelope;
}

/** Build and validate a success envelope. */
export function successEnvelope<T>(fields: Omit<SuccessEnvelope<T>, 'ok' | 'contractVersion'>): SuccessEnvelope<T> {
  return parseEnvelope({ contractVersion: CONTRACT_VERSION, ok: true, ...fields }, 'strict') as SuccessEnvelope<T>;
}

/** Build and validate a failure envelope. The code must be one this contract defines. */
export function failureEnvelope(fields: Omit<FailureEnvelope, 'ok' | 'contractVersion'>): FailureEnvelope {
  if (!isErrorCode(fields.error.code)) {
    throw new ContractError(`${fields.error.code} is not a contract error code`, 'ORK_VALIDATION', {
      field: 'error.code',
    });
  }
  return parseEnvelope({ contractVersion: CONTRACT_VERSION, ok: false, ...fields }, 'strict') as FailureEnvelope;
}

/** The failure envelope body for a thrown contract refusal. */
export function errorBodyOf(err: ContractError): ContractErrorBody {
  return Object.keys(err.details).length > 0
    ? { code: err.code, message: err.message, details: err.details }
    : { code: err.code, message: err.message };
}

// ── request digest ────────────────────────────────────────────────────

export const REQUEST_DIGEST_PREFIX = 'request-v1:';

/**
 * The canonical request digest a journal records and a retry is compared by
 * (Implementation Decisions §6): normalized arguments, the addressed graph,
 * the operation name, the generation and the preconditions — everything in
 * `validateArgs`' output except the operation ID itself, which is the key the
 * digest is filed under. Transport envelopes and credentials never enter it.
 *
 * Normalization first, so duplicate set entries, set order and spelled-out
 * defaults do not change it. The result is one marker token, so the commit
 * seam can carry it in `Ork-Request-Digest`.
 */
export function requestDigest(graphId: string, name: OperationName, input: unknown): string {
  if (!GRAPH_ID_RE.test(graphId)) throw new ContractError('bad graph ID', 'ORK_VALIDATION', { field: 'graphId' });
  const args = validateArgs(name, input);
  const { operationId: _id, ...rest } = args;
  return REQUEST_DIGEST_PREFIX + canonicalDigest({ args: rest, graphId, operation: name });
}

// ── graph discovery ───────────────────────────────────────────────────

/**
 * One registered graph as discovery shows it: identity, display name and a
 * safe availability. Never content, history, receipts or events of a graph
 * that is not available.
 */
export interface GraphSummary {
  graphId: string;
  displayName: string;
  availability: 'available' | 'unavailable';
  /** A safe reason code, present exactly when unavailable. */
  reason?: string;
}

export function parseGraphSummary(value: unknown): GraphSummary {
  const summary = checkValue(
    {
      kind: 'object',
      fields: {
        graphId: req({ kind: 'string', pattern: GRAPH_ID_RE, describe: 'a graph ID' }, ''),
        displayName: req(nonblank, ''),
        availability: req({ kind: 'enum', values: ['available', 'unavailable'] }, ''),
        reason: f({ kind: 'string', pattern: /^[a-z][a-z0-9-]{0,63}$/, describe: 'a reason code' }, ''),
      },
    },
    value,
    'graph',
  ) as unknown as GraphSummary;
  if ((summary.availability === 'unavailable') !== (summary.reason !== undefined)) {
    throw new ContractError('graph reason is present exactly when unavailable', 'ORK_VALIDATION', {
      field: 'graph.reason',
    });
  }
  return summary;
}

/**
 * The `listGraphs` result: every registered graph, available or not, in
 * graph-ID order. An empty service answers `{ graphs: [] }`. Tolerant of
 * unknown additive keys on the result (a newer v1 service); every summary is
 * validated exactly.
 */
export interface GraphList {
  graphs: GraphSummary[];
}

export function parseGraphList(value: unknown): GraphList {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Array.isArray((value as GraphList).graphs)) {
    throw new ContractError('a graph list is an object with a graphs array', 'ORK_VALIDATION', { field: 'graphs' });
  }
  const graphs = (value as GraphList).graphs.map(parseGraphSummary);
  if (new Set(graphs.map((g) => g.graphId)).size !== graphs.length) {
    throw new ContractError('a graph list names a graph twice', 'ORK_VALIDATION', { field: 'graphs' });
  }
  return { graphs };
}
