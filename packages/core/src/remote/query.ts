/**
 * The one query input and the shared query adapter (specification
 * `01M44SZ5ZZ`, Implementation Decisions §4).
 *
 * **The input.** One validated shape serves every query operation and the
 * CLI's local derivation: optional `rootRef`, `recursive`, `types`,
 * `statuses`, `categories`, `archived`, `hiddenTypes`, `claimed`, `since` and
 * `query`. Each operation accepts an exact subset (`QUERY_FIELDS_BY_OPERATION`);
 * naming a field outside it refuses rather than being ignored, because an
 * ignored filter is an answer to a question nobody asked.
 *
 * **The adapter.** Pure functions of one `GraphSnapshot` (plus the live config
 * where visibility depends on it), so the server answering from an immutable
 * committed snapshot and the CLI answering from the snapshot it fetched give
 * the same result for the same input. The semantics are the CLI's, moved here
 * rather than restated:
 *
 * - **list** keeps two default-visibility gates. Archived nodes are out unless
 *   the archived axis is opened (`include`, or `only`, which also *filters* to
 *   archived and wins over `include` — `ls --all --archived` is archived-only).
 *   Types the config marks `hiddenByDefault` are out unless `hiddenTypes:
 *   include` (`ls --hidden`) or an explicit `types` filter names them
 *   (`ls --type session`). The two gates are independent: revealing a type
 *   never reveals its archived nodes.
 * - **list** walks the tree, not a flat filter: no root lists roots, a named
 *   root lists its children, `recursive` walks the subtree. A named root that
 *   fails the filters still anchors the walk and is never an output row. A node
 *   whose parent was filtered out is adopted onto the top level, so a filter
 *   never hides a node behind an ancestor it removed.
 * - **list** reports `hidden`: the same walk repeated with both default gates
 *   open and every explicit filter kept, minus what was shown — attributed to
 *   `archived` first, then to the hidden type.
 * - **search** has the archived axis and the explicit filters but *no*
 *   hidden-type gate: a query for words a session record holds finds it.
 * - **backlinks** answer every incoming edge, archived and hidden sources
 *   included; resolution (`resolve`) is the store's and is never filtered.
 * - **snapshot** and **export** are complete — every node and every loader
 *   problem — and accept no filter at all.
 *
 * Imports only browser-safe siblings; it sits in the `@ork/core/remote` closure.
 */

import type { OrkConfig } from '../config.js';
import type { GraphSnapshot, NodeSnapshot } from '../snapshot.js';
import {
  STATUS_CATEGORIES,
  hiddenByDefaultTypes,
  isClaimed,
  isInPlay,
  isTakeable,
  type NodeStatusFacts,
  type StatusCategory,
} from '../status.js';
import type { ParseProblem } from '../types.js';
import { ContractError, checkFields, type Field, type Fields } from './schema.js';

// ── the input ─────────────────────────────────────────────────────────

export type ArchivedAxis = 'exclude' | 'include' | 'only';
export type HiddenTypesAxis = 'default' | 'include';
export type ClaimedAxis = 'any' | 'unclaimed' | 'claimed';

export const ARCHIVED_AXIS = ['exclude', 'include', 'only'] as const;
export const HIDDEN_TYPES_AXIS = ['default', 'include'] as const;
export const CLAIMED_AXIS = ['any', 'unclaimed', 'claimed'] as const;

/** The query input as a caller writes it: every field optional. */
export interface QueryInput {
  rootRef?: string;
  recursive?: boolean;
  types?: string[];
  statuses?: string[];
  categories?: StatusCategory[];
  archived?: ArchivedAxis;
  hiddenTypes?: HiddenTypesAxis;
  claimed?: ClaimedAxis;
  /** Inclusive lower bound on `lastActivity`, as an ISO-8601 UTC timestamp. */
  since?: string;
  /** Case-insensitive substring over title, body and ID. Search only. */
  query?: string;
}

/**
 * ISO-8601 UTC: `YYYY-MM-DDTHH:MM:SS`, an optional fraction of at most three
 * digits (a JavaScript instant's millisecond precision — a finer bound would
 * have to be rounded, and a contract refuses rather than coerces), literal
 * `Z`. The year may use the expanded six-digit signed form `toISOString`
 * writes outside 0000–9999, so every representable instant has a spelling.
 */
export const UTC_TIMESTAMP_RE =
  /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

/**
 * The instant a contract timestamp names, or null when it names none.
 *
 * The grammar alone admits impossible calendar values that `Date.parse`
 * silently rolls over — `2026-02-31` becomes 3 March, hour 24 the next day —
 * so the fields are rebuilt into an instant and read back: any field that
 * does not survive the round trip is not a real date. No leap seconds
 * (`:60`); `-000000` is not a year.
 */
export function utcInstant(value: string): number | null {
  const m = UTC_TIMESTAMP_RE.exec(value);
  if (!m) return null;
  const [, yearText, month, day, hour, minute, second, fraction] = m as unknown as string[];
  if (yearText === '-000000') return null;
  const year = Number(yearText);
  const at = new Date(0);
  at.setUTCFullYear(year, Number(month) - 1, Number(day));
  at.setUTCHours(Number(hour), Number(minute), Number(second), Number((fraction ?? '').padEnd(3, '0')));
  const ms = at.getTime();
  if (Number.isNaN(ms)) return null;
  const back = new Date(ms);
  const same =
    back.getUTCFullYear() === year &&
    back.getUTCMonth() === Number(month) - 1 &&
    back.getUTCDate() === Number(day) &&
    back.getUTCHours() === Number(hour) &&
    back.getUTCMinutes() === Number(minute) &&
    back.getUTCSeconds() === Number(second);
  return same ? ms : null;
}

/**
 * Every query field, once. Defaults are explicit so normalized input — and
 * the digest over it — is the same whether a caller spelled a default out or
 * left it off.
 */
export const QUERY_FIELDS: Fields = {
  rootRef: {
    spec: { kind: 'string', nonblank: true },
    doc: 'Node ref anchoring the walk; absent lists from the roots. Never an output row.',
  },
  recursive: {
    spec: { kind: 'boolean' },
    default: false,
    doc: 'Walk the whole subtree instead of immediate children (ls --tree).',
  },
  // Members are non-empty, not non-blank: a name is matched exactly and never
  // validated against the taxonomy, so a whitespace-only name is a filter
  // that matches nothing — what `ls --type '  '` has always answered — rather
  // than a usage error the CLI never raised.
  types: {
    spec: { kind: 'set', of: { kind: 'string', nonempty: true } },
    doc: 'Type names, matched exactly. On list, naming a hidden-by-default type reveals it.',
  },
  statuses: {
    spec: { kind: 'set', of: { kind: 'string', nonempty: true } },
    doc: 'Status names as nodes carry them, including names their type does not declare.',
  },
  categories: {
    spec: { kind: 'set', of: { kind: 'enum', values: STATUS_CATEGORIES } },
    doc: 'Fixed status categories.',
  },
  archived: {
    spec: { kind: 'enum', values: ARCHIVED_AXIS },
    default: 'exclude',
    doc: 'Archived axis: exclude (default), include (--all), only (--archived; wins over include).',
  },
  hiddenTypes: {
    spec: { kind: 'enum', values: HIDDEN_TYPES_AXIS },
    default: 'default',
    doc: 'List only: default hides hiddenByDefault types; include reveals them (--hidden).',
  },
  claimed: {
    spec: { kind: 'enum', values: CLAIMED_AXIS },
    default: 'any',
    doc: 'Claim axis: any (default), unclaimed or claimed.',
  },
  since: {
    spec: { kind: 'string', pattern: UTC_TIMESTAMP_RE, describe: 'an ISO-8601 UTC timestamp' },
    doc: 'Inclusive lower bound on last activity. Nodes with no recorded activity are out.',
  },
  query: {
    spec: { kind: 'string', nonblank: true },
    doc: 'Search only: case-insensitive substring over title, body and ID.',
  },
};

/**
 * Which query fields each query operation accepts. `snapshot` and `export`
 * accept none: they are complete by definition. `backlinks` and `context`
 * take a node ID instead and no filters (their own fields are in the
 * operation catalogue).
 */
export const QUERY_FIELDS_BY_OPERATION = {
  list: [
    'rootRef',
    'recursive',
    'types',
    'statuses',
    'categories',
    'archived',
    'hiddenTypes',
    'claimed',
    'since',
  ],
  search: ['query', 'types', 'statuses', 'categories', 'archived', 'claimed', 'since'],
  frontier: ['rootRef', 'recursive'],
  backlinks: [],
  context: [],
  snapshot: [],
  export: [],
} as const satisfies Record<string, ReadonlyArray<keyof QueryInput>>;

export type QueryOperation = keyof typeof QUERY_FIELDS_BY_OPERATION;

/** The `Fields` an operation's query subset contributes to its arguments. */
export function queryFieldsFor(operation: QueryOperation, required: readonly string[] = []): Fields {
  const out: Record<string, Field> = {};
  for (const name of QUERY_FIELDS_BY_OPERATION[operation]) {
    const field = QUERY_FIELDS[name]!;
    out[name] = required.includes(name) ? { ...field, required: true } : field;
  }
  return out;
}

/** Every query field name: known to the contract even where an operation refuses it. */
export const QUERY_FIELD_NAMES: ReadonlySet<string> = new Set(Object.keys(QUERY_FIELDS));

/**
 * The rules and normalizations no single field spec can state. Mutates the
 * already-validated argument object.
 *
 * `archived` as a status is refused: it was a status before it became a flag,
 * so it is the wrong answer a user most likely has muscle memory for, and the
 * archived axis is the right one.
 *
 * `since` must name a real instant and is rewritten to its one canonical
 * spelling (`toISOString`), so `…T00:00:00Z` and `…T00:00:00.000Z` — the same
 * bound — normalize, and hash, the same.
 */
export function refineQueryArgs(args: Record<string, unknown>): void {
  const statuses = args.statuses as string[] | undefined;
  if (statuses?.includes('archived')) {
    throw new ContractError(
      "'archived' is not a status — it is a flag now; use the archived axis",
      'ORK_VALIDATION',
      { field: 'statuses', reason: 'archived is a flag, not a status' },
    );
  }
  if (typeof args.since === 'string') {
    const ms = utcInstant(args.since);
    if (ms === null) {
      throw new ContractError('since is not a real UTC instant', 'ORK_VALIDATION', {
        field: 'since',
        reason: 'not a real instant',
      });
    }
    args.since = new Date(ms).toISOString();
  }
}

/** Normalized list input: defaults filled, sets de-duplicated and sorted. */
export interface ListQuery {
  rootRef?: string;
  recursive: boolean;
  types?: string[];
  statuses?: string[];
  categories?: StatusCategory[];
  archived: ArchivedAxis;
  hiddenTypes: HiddenTypesAxis;
  claimed: ClaimedAxis;
  since?: string;
}

/** Normalized search input. */
export interface SearchQuery {
  query: string;
  types?: string[];
  statuses?: string[];
  categories?: StatusCategory[];
  archived: ArchivedAxis;
  claimed: ClaimedAxis;
  since?: string;
}

function normalizeQuery(operation: QueryOperation, input: unknown, required: string[] = []) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ContractError(`${operation} arguments must be an object`, 'ORK_BAD_REQUEST', {
      reason: 'not an object',
    });
  }
  const args = checkFields(queryFieldsFor(operation, required), input as Record<string, unknown>, '', {
    keys: QUERY_FIELD_NAMES,
    why: `is not accepted by ${operation}`,
  });
  refineQueryArgs(args);
  return args;
}

/** Validate and normalize a list query. */
export function normalizeListQuery(input: unknown): ListQuery {
  return normalizeQuery('list', input) as unknown as ListQuery;
}

/** Validate and normalize a search query. */
export function normalizeSearchQuery(input: unknown): SearchQuery {
  return normalizeQuery('search', input, ['query']) as unknown as SearchQuery;
}

// ── the walk ──────────────────────────────────────────────────────────

export interface TreeEntry {
  node: NodeSnapshot;
  /** Levels below the listing root; 0 for a direct child. */
  depth: number;
}

/**
 * The nodes a listing covers, in the order the tree prints them: direct
 * children first, sorted by id, each followed by its own subtree, cut off at
 * `maxDepth` (0 = direct children only).
 *
 * It is one function rather than one per output mode because the two modes
 * disagreeing about what a flag means is exactly the bug: `--tree --json`
 * returned direct children while `--tree` printed the whole subtree, so a
 * script reading the JSON silently saw nothing below the first level.
 *
 * A node whose parent is missing from the snapshot — filtered out, or never
 * loaded — is adopted as a root, so filters cannot hide a node behind a parent
 * they removed.
 */
export function walkTree(
  snapshot: GraphSnapshot,
  rootId: string | null,
  maxDepth = Infinity,
): TreeEntry[] {
  const byParent = new Map<string | null, NodeSnapshot[]>();
  const ids = new Set(snapshot.nodes.map((n) => n.fm.id));
  for (const node of snapshot.nodes) {
    const parent = node.fm.parent && ids.has(node.fm.parent) ? node.fm.parent : null;
    const list = byParent.get(parent) ?? [];
    list.push(node);
    byParent.set(parent, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.fm.id.localeCompare(b.fm.id));

  const entries: TreeEntry[] = [];
  const walk = (parent: string | null, depth: number) => {
    if (depth > maxDepth) return;
    for (const node of byParent.get(parent) ?? []) {
      entries.push({ node, depth });
      walk(node.fm.id, depth + 1);
    }
  };
  walk(rootId, 0);
  return entries;
}

// ── filters ───────────────────────────────────────────────────────────

/**
 * Was this node touched at or after `since`?
 *
 * A node with no recorded activity is out. Null means git knows nothing that
 * touched it, and "nothing has touched it" is not an answer to "touched in the
 * last seven days" that could reasonably be yes.
 *
 * Parsed rather than compared as text: `lastActivity` carries the committer's
 * own UTC offset, and two commits an hour apart in different zones sort by
 * their local wall clocks as strings.
 */
export function touchedSince(node: NodeSnapshot, since: number): boolean {
  if (node.derived.lastActivity === null) return false;
  const at = Date.parse(node.derived.lastActivity);
  return !Number.isNaN(at) && at >= since;
}

interface Gates {
  archived: ArchivedAxis;
  /** Is the hidden-type gate open? Search has no such gate: always open. */
  hiddenOpen: boolean;
}

interface ExplicitFilters {
  types?: readonly string[];
  statuses?: readonly string[];
  categories?: readonly string[];
  claimed: ClaimedAxis;
  since?: string;
}

/**
 * The filter both list and search apply: the archived axis, the hidden-type
 * gate (open for search), and the explicit axes, intersected.
 *
 * `statuses` matches the name a node carries and `categories` the category it
 * maps to, so a cross-type question is answerable without any type's
 * vocabulary; `derived.category` is resolved server-side, so no caller maps a
 * name itself. A status its type does not declare still matches by name.
 */
function filterNodes(
  nodes: readonly NodeSnapshot[],
  gates: Gates,
  filters: ExplicitFilters,
  hiddenTypes: ReadonlySet<string>,
): NodeSnapshot[] {
  const wantsArchived = gates.archived !== 'exclude';
  const archivedOnly = gates.archived === 'only';
  // Parsed once for the walk, not once per node.
  const since = filters.since === undefined ? null : Date.parse(filters.since);
  return nodes.filter(
    (node) =>
      (wantsArchived || !node.derived.archived) &&
      (!archivedOnly || node.derived.archived) &&
      (gates.hiddenOpen || !hiddenTypes.has(node.fm.type)) &&
      (!filters.types || filters.types.includes(node.fm.type)) &&
      (!filters.statuses || filters.statuses.includes(node.fm.status)) &&
      (!filters.categories ||
        (node.derived.category !== undefined && filters.categories.includes(node.derived.category))) &&
      (filters.claimed === 'any' || isClaimed(node.fm.meta) === (filters.claimed === 'claimed')) &&
      (since === null || touchedSince(node, since)),
  );
}

// ── list ──────────────────────────────────────────────────────────────

export interface HiddenReason {
  /** `archived`, or the hidden-by-default type that kept the node out. */
  reason: string;
  count: number;
}

export interface ListEvaluation {
  /** The rows, in walk order, each with its depth below the listing root. */
  entries: TreeEntry[];
  /** How many nodes the default gates kept out of this same walk. */
  hidden: number;
  /** `hidden`, broken down by reason, in the order the walk met them. */
  hiddenReasons: HiddenReason[];
  /** Every loader problem the snapshot carries — never filtered. */
  problems: ParseProblem[];
}

/**
 * Answer a list query against one snapshot.
 *
 * `rootId` is the listing root already resolved to a full node ID (or null for
 * roots): resolution is the store's — it knows prefixes, slugs and ambiguity —
 * and both the server and the CLI resolve `rootRef` before evaluating.
 */
export function evaluateList(
  snapshot: GraphSnapshot,
  config: OrkConfig | null | undefined,
  query: ListQuery,
  rootId: string | null,
): ListEvaluation {
  const hiddenTypes = new Set(hiddenByDefaultTypes(config));
  const everyone = snapshot.nodes;
  const filters: ExplicitFilters = query;
  const shownSet = filterNodes(
    everyone,
    {
      archived: query.archived,
      hiddenOpen: query.hiddenTypes === 'include' || query.types !== undefined,
    },
    filters,
    hiddenTypes,
  );
  // The listing root frames the question; it is never one of the answers,
  // because walkTree lists descendants. Filtering it out would print nothing
  // rather than fewer rows: walkTree adopts orphans, so the root's children
  // would re-parent onto the top level and the walk from the root would find
  // an empty bucket.
  const root = everyone.find((node) => node.fm.id === rootId);
  if (root && !shownSet.includes(root)) shownSet.push(root);
  const maxDepth = query.recursive ? Infinity : 0;
  const entries = walkTree({ ...snapshot, nodes: shownSet }, rootId, maxDepth);

  // The honest count: the identical walk with both default gates open — the
  // archived-only filter, when asked for, stays a filter — diffed against what
  // was shown. A node both archived and of a hidden type is claimed by the
  // archived axis, because it would be hidden even if its type were not.
  //
  // KNOWN DISCREPANCY, preserved deliberately. Unlike the shown walk, this one
  // does not re-anchor a named root that fails the explicit filters, so its
  // children are adopted onto the top level and nothing under the root is
  // counted: `ls <map> --archived` or `--category todo` under-reports hidden
  // nodes, often as 0. That is `ork ls` exactly as it was, and this slice must
  // not change its output. Specification §4's "the same root/depth walk"
  // reads as counting them; the ruling belongs to the remote `list` owner
  // (graph-reads / full operation parity) before that ships. The fix is one
  // line — push `root` into `open` as above — and moves CLI and server
  // together. Pinned by `remoteQuery.test.ts` "PRESERVED LEGACY".
  const shown = new Set(entries.map((entry) => entry.node.fm.id));
  const open = filterNodes(
    everyone,
    { archived: query.archived === 'only' ? 'only' : 'include', hiddenOpen: true },
    filters,
    hiddenTypes,
  );
  const reasons = new Map<string, number>();
  let hidden = 0;
  for (const entry of walkTree({ ...snapshot, nodes: open }, rootId, maxDepth)) {
    if (shown.has(entry.node.fm.id)) continue;
    hidden += 1;
    const reason = entry.node.derived.archived ? 'archived' : entry.node.fm.type;
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return {
    entries,
    hidden,
    hiddenReasons: [...reasons].map(([reason, count]) => ({ reason, count })),
    problems: snapshot.problems,
  };
}

/**
 * The list result as it goes on the wire and as `ork ls --json` prints it:
 * `nodes`, `hidden`, `problems`, in that key order.
 */
export function listJson(result: ListEvaluation): {
  nodes: Record<string, unknown>[];
  hidden: number;
  problems: ParseProblem[];
} {
  return {
    nodes: result.entries.map((entry) => nodeJson(entry.node)),
    hidden: result.hidden,
    problems: result.problems,
  };
}

// ── search ────────────────────────────────────────────────────────────

export type MatchField = 'title' | 'body' | 'id';

export interface SearchHit {
  node: NodeSnapshot;
  matched: MatchField[];
  /** Text around the first body match; null when the body did not match. */
  excerpt: string | null;
}

const EXCERPT_PAD = 48;

function excerptAround(body: string, at: number, length: number): string {
  const start = Math.max(0, at - EXCERPT_PAD);
  const end = Math.min(body.length, at + length + EXCERPT_PAD);
  const slice = body.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${slice}${end < body.length ? '…' : ''}`;
}

/**
 * Case-insensitive substring match over title, body and id, in snapshot order.
 *
 * The id is a match field because it is the handle people already have: a ULID
 * pasted out of a log, a session close-out or another ticket is the one string
 * a reader is certain of, and a search that could not find it sent them back to
 * guessing the title. A substring rather than the resolution `ork show <ref>`
 * does — two nodes sharing a prefix both match, which is the question search
 * asks — so a lowercased prefix hits the same way `ork show` accepts one.
 */
export function searchNodes(snapshot: GraphSnapshot, query: string): SearchHit[] {
  const needle = query.toLowerCase();
  const hits: SearchHit[] = [];
  for (const node of snapshot.nodes) {
    const matched: MatchField[] = [];
    if (node.fm.title.toLowerCase().includes(needle)) matched.push('title');
    const at = node.body.toLowerCase().indexOf(needle);
    if (at !== -1) matched.push('body');
    // Ids are Crockford base32 and stored upper-case, so this is where a
    // lowercased paste is folded to meet the needle.
    if (node.fm.id.toLowerCase().includes(needle)) matched.push('id');
    if (matched.length === 0) continue;
    hits.push({
      node,
      matched,
      excerpt: at === -1 ? null : excerptAround(node.body, at, needle.length),
    });
  }
  return hits;
}

/**
 * Answer a search query against one snapshot: the archived axis and the
 * explicit filters, then the substring match — and no hidden-type gate. An
 * explicit query is not a default listing: someone searching for the words a
 * session record holds asked for that record.
 */
export function evaluateSearch(snapshot: GraphSnapshot, query: SearchQuery): SearchHit[] {
  const nodes = filterNodes(
    snapshot.nodes,
    { archived: query.archived, hiddenOpen: true },
    query,
    new Set(),
  );
  return searchNodes({ ...snapshot, nodes }, query.query);
}

// ── backlinks ─────────────────────────────────────────────────────────

export interface Backlink {
  node: NodeSnapshot;
  edgeType: string;
}

/**
 * Every edge pointing AT `id`, one entry per edge — a node linking twice with
 * two types appears twice. Status is reported, never filtered: an archived
 * node that supersedes this one is exactly what the caller asked for, and so
 * is a session record of a hidden-by-default type.
 */
export function backlinksOf(snapshot: GraphSnapshot, id: string): Backlink[] {
  const links: Backlink[] = [];
  for (const node of snapshot.nodes) {
    for (const edge of node.fm.edges ?? []) {
      if (edge.to === id) links.push({ node, edgeType: edge.type });
    }
  }
  return links;
}

// ── frontier ──────────────────────────────────────────────────────────

export interface FrontierEntry {
  node: NodeSnapshot;
  /**
   * The node's open blockers, resolved for display. Always empty on the
   * frontier proper — an unblocked node has none by definition.
   */
  blockers: NodeSnapshot[];
}

export interface FrontierOptions {
  /** Widen from the map's direct children to its whole subtree. */
  tree?: boolean;
  /** Return the complement instead: open children that are blocked. */
  blocked?: boolean;
}

/** The status facts the shared predicates take, read off one snapshot node. */
function factsOf(node: NodeSnapshot): NodeStatusFacts {
  // `derived.archived` is the snapshot's own answer on either data format —
  // the flag on migrated nodes, the legacy status on nodes that predate it —
  // so the caller never re-derives the axis it is filtering on.
  return { type: node.fm.type, status: node.fm.status, archived: node.derived.archived };
}

/**
 * The frontier of a map: the children core's `isTakeable` accepts — an
 * actionable type at a `todo` status, unblocked, unclaimed and unarchived —
 * scoped to the map. This composes that predicate rather than restating its
 * conditions: the CLI and the canvas disagreeing about the frontier was the
 * fault the shared function exists to close, and a local copy here would
 * reopen it on the first vocabulary change.
 *
 * `blocked` asks the opposite question ("what is waiting, and on what") and
 * answers it over the same walk from core's `isInPlay` — the same test core
 * applies when deciding whether a `blocks` edge still blocks, so "blocked by"
 * and `--blocked` can never disagree about a node.
 *
 * The walk is structural and runs over the unfiltered snapshot: filtering
 * nodes out before walking would re-parent their children onto the root
 * (walkTree adopts orphans), which would quietly widen the answer. Takeability
 * is judged per node instead.
 */
export function frontierOf(
  snapshot: GraphSnapshot,
  mapId: string | null,
  config: OrkConfig,
  opts: FrontierOptions = {},
): FrontierEntry[] {
  const byId = new Map(snapshot.nodes.map((node) => [node.fm.id, node]));
  const entries: FrontierEntry[] = [];
  for (const { node } of walkTree(snapshot, mapId, opts.tree ? Infinity : 0)) {
    const facts = factsOf(node);
    const takeable = isTakeable(
      { ...facts, blocked: node.derived.blocked, claimed: isClaimed(node.fm.meta) },
      config,
    );
    const waiting = isInPlay(facts, config) && node.derived.blocked;
    if (opts.blocked ? !waiting : !takeable) continue;
    entries.push({
      node,
      blockers: node.derived.blockers
        .map((id) => byId.get(id))
        .filter((blocker): blocker is NodeSnapshot => !!blocker),
    });
  }
  return entries;
}

// ── projection ────────────────────────────────────────────────────────

/**
 * One node as the CLI's JSON and the remote results carry it.
 *
 * `status` is the name the node carries, which is per type. `category` is the
 * name's fixed meaning and `archived` the separate visibility axis — both are
 * derived server-side and both are always present, so a consumer asking a
 * cross-type question ("everything unfinished", "what is hidden") never
 * re-implements the mapping or has to tell absent from false. `file` is
 * graph-relative, never a host path.
 */
export function nodeJson(node: NodeSnapshot, withBody = false): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: node.fm.id,
    type: node.fm.type,
    title: node.fm.title,
    status: node.fm.status,
    category: node.derived.category ?? null,
    archived: node.derived.archived,
    parent: node.fm.parent ?? null,
    edges: node.fm.edges ?? [],
    bindings: node.fm.bindings ?? {},
    meta: node.fm.meta ?? {},
    file: node.file,
    blocked: node.derived.blocked,
    superseded: node.derived.superseded,
    // Always present, `null` included: a key that appeared only sometimes
    // would make "never touched" indistinguishable from an older ork.
    lastActivity: node.derived.lastActivity,
  };
  if (node.derived.blocked) out.blockers = node.derived.blockers;
  if (node.derived.superseded) out.supersededBy = node.derived.supersededBy;
  if (withBody) {
    out.body = node.body;
    // Paired with the body it names: a caller that reads a body out of JSON is
    // the caller that will write one back, and it needs the version in the
    // same document rather than from a second read that could straddle
    // somebody else's commit (`01M21W85DD`).
    out.bodyVersion = node.bodyVersion;
  }
  return out;
}
