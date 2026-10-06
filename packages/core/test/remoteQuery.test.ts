import { describe, expect, it } from 'vitest';
import { parseConfig, type OrkConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML } from '../src/defaults.js';
import { Graph } from '../src/graph.js';
import {
  ContractError,
  backlinksOf,
  evaluateList,
  evaluateSearch,
  frontierOf,
  listJson,
  normalizeListQuery,
  normalizeSearchQuery,
  requestDigest,
  utcInstant,
  validateArgs,
  type ListQuery,
} from '../src/remote.js';
import { toSnapshot, type GraphSnapshot } from '../src/snapshot.js';
import type { NodeFrontmatter, OrkNode } from '../src/types.js';

/**
 * The shared query adapter (`@ork/core/remote`) against one snapshot: the
 * list semantics `ork ls` has always had — two default-visibility gates, the
 * tree walk with its root anchor and orphan adoption, the honest hidden count
 * — and the distinct visibility of search, backlinks and complete snapshots
 * (specification `01M44SZ5ZZ`, Implementation Decisions §4).
 *
 * Pure: a hand-built graph with a recency map, no repository. The CLI suite
 * (`packages/cli/test/listing.test.ts`) proves the same adapter drives the
 * real `ork ls` byte for byte.
 */

const config: OrkConfig = parseConfig(DEFAULT_CONFIG_YML);

// Readable IDs: valid ULIDs whose order is the order below.
let seq = 0;
const id = () => `01K${String(++seq).padStart(23, '0')}`;

const ROOT = id(); // group, active — fails a --category todo filter
const A = id(); // feature todo under ROOT
const B = id(); // feature todo under ROOT, archived
const S1 = id(); // session under A (hidden type)
const S2 = id(); // session under ROOT, archived (both reasons → archived)
const MID = id(); // doc under ROOT — filtered out by --type feature
const GRAND = id(); // feature todo under MID — its parent is filtered
const LONE = id(); // feature active, root-level, claimed
const ODD = id(); // feature with an undeclared status
const D = id(); // decision todo, root-level, blocked by A

function node(fm: Partial<NodeFrontmatter> & { id: string }, body = ''): OrkNode {
  return {
    fm: { type: 'feature', title: `node ${fm.id.slice(-2)}`, status: 'todo', ...fm },
    body,
    file: `nodes/${fm.id}-n.md`,
  };
}

const NODES: OrkNode[] = [
  node({ id: ROOT, type: 'group', status: 'active', title: 'The map' }),
  node({ id: A, parent: ROOT, title: 'Alpha', edges: [{ type: 'blocks', to: D }] }, 'alpha body'),
  node({ id: B, parent: ROOT, archived: true, title: 'Beta' }),
  node({ id: S1, type: 'session', status: 'closed', parent: A, title: 'Close-out', edges: [{ type: 'relates', to: A }] }, 'needle in a session'),
  node({ id: S2, type: 'session', status: 'closed', parent: ROOT, archived: true, title: 'Old close-out' }),
  node({ id: MID, type: 'doc', status: 'draft', parent: ROOT, title: 'Middle doc' }),
  node({ id: GRAND, parent: MID, title: 'Grandchild' }),
  node({ id: LONE, status: 'active', meta: { claimed: 'someone' }, title: 'Lone needle' }),
  node({ id: ODD, status: 'someday', title: 'Odd status', edges: [{ type: 'relates', to: A }] }),
  node({ id: D, type: 'decision', status: 'proposed', title: 'Decide' }),
];

const PROBLEMS = [{ file: 'nodes/broken.md', message: 'frontmatter does not parse' }];

const ACTIVITY = new Map<string, string>([
  [ROOT, '2026-10-01T00:00:00+10:00'],
  [A, '2026-10-03T12:00:00+00:00'],
  [B, '2026-09-01T00:00:00Z'],
  [LONE, '2026-10-04T00:00:00Z'],
  // MID, GRAND, ODD, D and the sessions have no recorded activity.
]);

function snapshot(): GraphSnapshot {
  return toSnapshot(Graph.fromNodes(NODES, PROBLEMS, config), ACTIVITY);
}

const list = (input: Record<string, unknown>, root: string | null = null, cfg: OrkConfig = config) =>
  evaluateList(snapshot(), cfg, normalizeListQuery(input), root);
const ids = (result: ReturnType<typeof list>) => result.entries.map((entry) => entry.node.fm.id);

describe('list — default visibility', () => {
  it('leaves archived nodes and hidden-by-default types out, and counts them', () => {
    const result = list({}, ROOT);
    expect(ids(result)).toEqual([A, MID]);
    expect(result.hidden).toBe(2);
    // S2 is both archived and a session: the archived axis claims it.
    expect(result.hiddenReasons).toEqual([
      { reason: 'archived', count: 2 },
    ]);
  });

  it('hiddenTypes include (--hidden) reveals sessions but never their archived nodes', () => {
    const result = list({ hiddenTypes: 'include', recursive: true }, ROOT);
    expect(ids(result)).toEqual([A, S1, MID, GRAND]);
    expect(ids(result)).not.toContain(S2);
    expect(result.hiddenReasons).toEqual([{ reason: 'archived', count: 2 }]);
  });

  it('a hidden type is attributed to its type when it is not archived', () => {
    const result = list({ recursive: true }, ROOT);
    expect(result.hiddenReasons).toEqual([
      { reason: 'session', count: 1 },
      { reason: 'archived', count: 2 },
    ]);
  });

  it('an explicit types filter reveals a hidden type (--type session), still not archived', () => {
    // From the roots: S1's parent A is a feature, filtered out, so S1 is
    // adopted onto the top level; S2 stays out on the archived axis.
    const result = list({ types: ['session'] });
    expect(ids(result)).toEqual([S1]);
    expect(result.hidden).toBe(1);
    expect(result.hiddenReasons).toEqual([{ reason: 'archived', count: 1 }]);
  });

  it('archived include plus hiddenTypes include (--all) shows everything', () => {
    const result = list({ archived: 'include', hiddenTypes: 'include', recursive: true }, ROOT);
    expect(ids(result)).toEqual([A, S1, B, S2, MID, GRAND]);
    expect(result.hidden).toBe(0);
  });

  it('archived only wins over include (--all --archived), and stays a filter in the hidden count', () => {
    const only = list({ archived: 'only', hiddenTypes: 'include' });
    expect(ids(only)).toEqual([B, S2]);
    expect(only.hidden).toBe(0);
    // --archived alone opens the archived gate it filters on, not the type
    // gate: the archived session is hidden by its type and counted — and,
    // being archived as well, attributed to the archived axis, which claims
    // every node that is both (the rule, even here where its gate is open).
    const plain = list({ archived: 'only' });
    expect(ids(plain)).toEqual([B]);
    expect(plain.hidden).toBe(1);
    expect(plain.hiddenReasons).toEqual([{ reason: 'archived', count: 1 }]);
  });

  it('the hidden-count walk anchors on a named root that fails the filters, as the shown walk does', () => {
    // Owner ruling G1 on graph reads (01M44WR3DT), replacing the former
    // PRESERVED LEGACY pin, which recorded hidden 0 for both questions:
    // `ork ls <map> --archived` anchors both walks on the (unarchived) map,
    // so the archived session S2 under it, hidden by its type, is counted.
    const anchored = list({ archived: 'only' }, ROOT);
    expect(ids(anchored)).toEqual([B]);
    expect(anchored.hidden).toBe(1);
    expect(anchored.hiddenReasons).toEqual([{ reason: 'archived', count: 1 }]);
    // `ork ls <map> --category todo`: the map is active, and the archived todo B under it is counted.
    const todo = list({ categories: ['todo'] }, ROOT);
    expect(ids(todo)).toEqual([A]);
    expect(todo.hidden).toBe(1);
    expect(todo.hiddenReasons).toEqual([{ reason: 'archived', count: 1 }]);
    // Never the root itself, and never a node outside its subtree.
    expect(list({ categories: ['todo'], recursive: true }, ROOT).hiddenReasons).toEqual([{ reason: 'archived', count: 1 }]);
    expect(list({ types: ['feature'], archived: 'only', recursive: true }, ROOT).hidden).toBe(0);
  });

  it('honours a config with more hidden types, and hides none without a config', () => {
    const custom: OrkConfig = { ...config, types: { ...config.types, doc: { ...config.types.doc!, hiddenByDefault: true } } };
    expect(ids(list({}, ROOT, custom))).toEqual([A]);
    expect(ids(evaluateList(snapshot(), null, normalizeListQuery({ recursive: true }), ROOT))).toEqual([A, S1, MID, GRAND]);
  });
});

describe('list — the walk', () => {
  it('no root lists roots; a named root lists its children; recursive walks the subtree', () => {
    expect(ids(list({}))).toEqual([ROOT, LONE, ODD, D]);
    expect(ids(list({}, ROOT))).toEqual([A, MID]);
    const walked = list({ recursive: true }, ROOT);
    expect(walked.entries.map((entry) => [entry.node.fm.id, entry.depth])).toEqual([
      [A, 0],
      [MID, 0],
      [GRAND, 1],
    ]);
  });

  it('a named root anchors the walk even when it fails the filters, and is never a row', () => {
    // ROOT is an active group: neither filter admits it, both still list under it.
    expect(ids(list({ categories: ['todo'] }, ROOT))).toEqual([A]);
    expect(ids(list({ types: ['feature'], recursive: true }, ROOT))).toEqual([A]);
    expect(ids(list({ recursive: true }, ROOT))).not.toContain(ROOT);
  });

  it('a node whose parent is filtered out is adopted onto the top level, not hidden', () => {
    // From the roots, GRAND's parent MID is a doc and filtered by --type feature.
    expect(ids(list({ types: ['feature'] }))).toEqual([A, GRAND, LONE, ODD]);
    // Under a named root the adopted node is no longer under that root.
    expect(ids(list({ types: ['feature'], recursive: true }, ROOT))).not.toContain(GRAND);
  });
});

describe('list — explicit axes', () => {
  it('statuses match the name carried, including one the type does not declare', () => {
    expect(ids(list({ statuses: ['someday'] }))).toEqual([ODD]);
  });

  it('categories use the fixed vocabulary and intersect with other axes', () => {
    expect(ids(list({ categories: ['active'] }))).toEqual([ROOT, LONE]);
    expect(ids(list({ categories: ['active'], types: ['feature'] }))).toEqual([LONE]);
    // ODD's undeclared status has no category, so no category matches it.
    expect(ids(list({ categories: ['todo', 'active', 'done', 'dropped'] }))).not.toContain(ODD);
  });

  it('claimed narrows by claim; any is the default', () => {
    expect(ids(list({ claimed: 'claimed' }))).toEqual([LONE]);
    expect(ids(list({ claimed: 'unclaimed' }))).toEqual([ROOT, ODD, D]);
  });

  it('since is an inclusive instant, compared parsed across UTC offsets; no activity is out', () => {
    // ROOT's activity is 2026-09-30T14:00:00Z, written with a +10:00 offset.
    expect(ids(list({ since: '2026-09-30T14:00:00Z' }))).toEqual([ROOT, LONE]);
    // Without ROOT, its child A (touched later) is adopted onto the top level.
    expect(ids(list({ since: '2026-09-30T14:00:00.001Z' }))).toEqual([A, LONE]);
    expect(ids(list({ since: '1970-01-01T00:00:00Z' }))).not.toContain(ODD);
  });

  it('loader problems pass through whatever the filters', () => {
    expect(list({ statuses: ['no-such-status'] }).problems).toEqual(PROBLEMS);
    expect(list({ statuses: ['no-such-status'] }).entries).toEqual([]);
  });

  it('serializes as nodes, hidden, problems — in that order', () => {
    const json = listJson(list({}, ROOT));
    expect(Object.keys(json)).toEqual(['nodes', 'hidden', 'problems']);
    expect(json.hidden).toBe(2);
    expect(json.nodes[0]).toMatchObject({ id: A, archived: false, category: 'todo', parent: ROOT, lastActivity: '2026-10-03T12:00:00+00:00' });
  });
});

describe('search, backlinks, frontier — distinct visibility', () => {
  const search = (input: Record<string, unknown>) =>
    evaluateSearch(snapshot(), normalizeSearchQuery(input)).map((hit) => hit.node.fm.id);

  it('search has no hidden-type default: a session body is found', () => {
    expect(search({ query: 'NEEDLE' })).toEqual([S1, LONE]);
  });

  it('search keeps its own archived axis and explicit filters', () => {
    expect(search({ query: 'close-out' })).toEqual([S1]);
    expect(search({ query: 'close-out', archived: 'include' })).toEqual([S1, S2]);
    expect(search({ query: 'close-out', archived: 'only' })).toEqual([S2]);
    expect(search({ query: 'needle', types: ['feature'] })).toEqual([LONE]);
    // An ID (lowercased) is a match field.
    expect(search({ query: A.toLowerCase() })).toEqual([A]);
  });

  it('backlinks answer every incoming edge, hidden-type and archived sources included', () => {
    const archivedLinker: OrkNode = node({ id: id(), archived: true, edges: [{ type: 'supersedes', to: A }] });
    const snap = toSnapshot(Graph.fromNodes([...NODES, archivedLinker], [], config));
    const links = backlinksOf(snap, A).map((link) => [link.node.fm.id, link.edgeType]);
    expect(links).toEqual([
      [S1, 'relates'],
      [ODD, 'relates'],
      [archivedLinker.fm.id, 'supersedes'],
    ]);
  });

  it('the frontier applies core work/todo/unblocked/unclaimed/unarchived rules over the walk', () => {
    const snap = snapshot();
    expect(frontierOf(snap, ROOT, config).map((e) => e.node.fm.id)).toEqual([A]);
    expect(frontierOf(snap, null, config, { blocked: true }).map((e) => e.node.fm.id)).toEqual([D]);
  });
});

describe('query input fixtures — defaults and invalid combinations', () => {
  it('fills list defaults explicitly', () => {
    const expected: ListQuery = { recursive: false, archived: 'exclude', hiddenTypes: 'default', claimed: 'any' };
    expect(normalizeListQuery({})).toEqual(expected);
    expect(validateArgs('list', {})).toEqual(expected);
    expect(normalizeSearchQuery({ query: 'x' })).toEqual({ query: 'x', archived: 'exclude', claimed: 'any' });
  });

  it('accepts every instant toISOString can spell, expanded years included', () => {
    expect(normalizeListQuery({ since: '-271821-04-20T00:00:00.000Z' }).since).toBe('-271821-04-20T00:00:00.000Z');
    expect(ids(list({ since: '-271821-04-20T00:00:00.000Z' }))).toEqual([ROOT, LONE]);
  });

  it('since names a real calendar instant and normalizes to one canonical spelling', () => {
    expect(normalizeListQuery({ since: '2024-02-29T23:59:59Z' }).since).toBe('2024-02-29T23:59:59.000Z');
    expect(normalizeListQuery({ since: '2026-10-01T00:00:00.5Z' }).since).toBe('2026-10-01T00:00:00.500Z');
    expect(normalizeListQuery({ since: '0099-12-31T00:00:00Z' }).since).toBe('0099-12-31T00:00:00.000Z');
    // Equivalent spellings of one bound hash the same.
    const graph = '01K7G000000000000000000000';
    expect(requestDigest(graph, 'list', { since: '2026-10-01T00:00:00Z' })).toBe(
      requestDigest(graph, 'list', { since: '2026-10-01T00:00:00.000Z' }),
    );
    expect(utcInstant('2026-02-31T00:00:00Z')).toBeNull();
    expect(utcInstant('2026-03-03T00:00:00Z')).toBe(Date.UTC(2026, 2, 3));
  });

  it('a whitespace-only type or status is a filter that matches nothing, not an error', () => {
    // `ls --type '  '` and `search … --status '  '` have always answered empty.
    expect(ids(list({ types: ['  '] }))).toEqual([]);
    expect(ids(list({ statuses: [' \t'] }))).toEqual([]);
    expect(evaluateSearch(snapshot(), normalizeSearchQuery({ query: 'needle', types: ['  '] }))).toEqual([]);
  });

  it('normalizes sets: duplicates removed, sorted', () => {
    expect(normalizeListQuery({ types: ['feature', 'bug', 'feature'] }).types).toEqual(['bug', 'feature']);
    expect(normalizeListQuery({ categories: ['todo', 'active', 'todo'] }).categories).toEqual(['active', 'todo']);
  });

  const refuse = (op: string, input: unknown): ContractError => {
    try {
      validateArgs(op, input);
    } catch (err) {
      return err as ContractError;
    }
    throw new Error(`${op} accepted ${JSON.stringify(input)}`);
  };

  const INVALID: Array<[string, unknown, string, string]> = [
    ['list', { query: 'x' }, 'ORK_VALIDATION', 'query'],
    ['search', { query: 'x', hiddenTypes: 'include' }, 'ORK_VALIDATION', 'hiddenTypes'],
    ['search', { query: 'x', rootRef: 'abc' }, 'ORK_VALIDATION', 'rootRef'],
    ['search', {}, 'ORK_VALIDATION', 'query'],
    ['search', { query: '   ' }, 'ORK_VALIDATION', 'query'],
    ['backlinks', { nodeId: A, archived: 'include' }, 'ORK_VALIDATION', 'archived'],
    ['backlinks', {}, 'ORK_VALIDATION', 'nodeId'],
    ['context', { nodeId: A, types: ['feature'] }, 'ORK_VALIDATION', 'types'],
    ['frontier', { archived: 'only' }, 'ORK_VALIDATION', 'archived'],
    ['frontier', { claimed: 'claimed' }, 'ORK_VALIDATION', 'claimed'],
    ['frontier', { blocked: 'yes' }, 'ORK_VALIDATION', 'blocked'],
    ['snapshot', { types: ['feature'] }, 'ORK_VALIDATION', 'types'],
    ['export', { archived: 'include' }, 'ORK_VALIDATION', 'archived'],
    ['export', { hiddenTypes: 'include' }, 'ORK_VALIDATION', 'hiddenTypes'],
    ['resolve', { ref: 'x', hiddenTypes: 'include' }, 'ORK_VALIDATION', 'hiddenTypes'],
    ['list', { categories: ['todoo'] }, 'ORK_VALIDATION', 'categories[0]'],
    ['list', { archived: 'yes' }, 'ORK_VALIDATION', 'archived'],
    ['list', { hiddenTypes: 'all' }, 'ORK_VALIDATION', 'hiddenTypes'],
    ['list', { types: [] }, 'ORK_VALIDATION', 'types'],
    ['list', { types: 'feature' }, 'ORK_VALIDATION', 'types'],
    ['list', { statuses: ['archived'] }, 'ORK_VALIDATION', 'statuses'],
    ['list', { since: '2026-10-01' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-10-01T00:00:00+10:00' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-13-45T99:00:00Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-02-31T00:00:00Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-02-29T00:00:00Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-04-31T00:00:00Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-01-01T24:00:00Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-01-01T00:60:00Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-01-01T00:00:60Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '2026-01-01T00:00:00.0001Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { since: '-000000-01-01T00:00:00Z' }, 'ORK_VALIDATION', 'since'],
    ['search', { query: 'x', since: '2026-02-30T00:00:00Z' }, 'ORK_VALIDATION', 'since'],
    ['list', { types: [''] }, 'ORK_VALIDATION', 'types[0]'],
    ['list', { statuses: [''] }, 'ORK_VALIDATION', 'statuses[0]'],
    ['list', { recursive: 'yes' }, 'ORK_VALIDATION', 'recursive'],
    ['list', { rootRef: '' }, 'ORK_VALIDATION', 'rootRef'],
    ['list', { sort: 'title' }, 'ORK_BAD_REQUEST', 'sort'],
  ];

  for (const [op, input, code, field] of INVALID) {
    it(`${op} ${JSON.stringify(input)} → ${code} on ${field}`, () => {
      const err = refuse(op, input);
      expect(err).toBeInstanceOf(ContractError);
      expect(err.code).toBe(code);
      expect(err.details.field).toBe(field);
    });
  }
});
