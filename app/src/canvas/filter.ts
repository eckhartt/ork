import type { GraphSnapshot, NodeSnapshot } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import { subtreeIds, type GraphTree, type StatusCounts } from './tree.js';
import { NO_FACETS, type NodeFacets } from './wayfinder.js';

/**
 * What the canvas is currently showing less than everything for. Workspace
 * state exactly like the collapse set: never committed, never in the graph,
 * gone on reload.
 *
 * The narrowings compose as an intersection — a node is on screen only if it is
 * inside the focused subtree AND its status is wanted AND its type is wanted
 * AND it needs a person, if that is being asked, AND its text matches. An empty
 * set means "every one of these", not "none of them", so the resting state
 * narrows nothing.
 */
export interface FilterState {
  /**
   * Status **names** to keep. Empty keeps every status.
   *
   * Names rather than categories, because the options the bar offers are names:
   * a checkbox reading `filed` that also kept every `living` doc and every
   * `done` feature would not be doing what it says. The facet groups those
   * names by category and colours them by category, which is how the bar says
   * that a doc's `filed` and a feature's `done` are one state in two words —
   * ticking a whole group is the category question, asked out of the parts it
   * is actually made of. (`ork ls --category` is where that question has a
   * single answer; this side of the wire, the visible list is the contract.)
   */
  statuses: ReadonlySet<string>;
  /** Node types to keep. Empty keeps every type. */
  types: ReadonlySet<string>;
  /**
   * Node types to drop — the config's `hiddenByDefault` axis, as filter state.
   *
   * An exclusion beside an inclusion rather than a mode on the `types` facet,
   * because the two answer different questions: the facet is "show me only
   * these", chosen by hand and empty at rest; this is "start without those",
   * engaged *by the config* before anyone touches anything. Still one clause
   * in the same conjunction — a hidden-by-default type is a filter that starts
   * engaged, not a second visibility system — so honest counts and one-click
   * reveal fall out of the projection like every other predicate. Empty drops
   * nothing, which is the resting state of a config that hides nothing.
   */
  hiddenTypes: ReadonlySet<string>;
  /**
   * Keep only what is waiting on a person and could start today. Off is the
   * resting state and keeps everything, like an empty facet above — a boolean
   * rather than a set because the predicate is derived rather than chosen from
   * a list of values.
   */
  needsMe: boolean;
  /**
   * Keep only takeable work — what `ork frontier` would hand an agent. The
   * same shape as `needsMe` for the same reasons, and the same predicate the
   * accent is drawn from: core's `isTakeable`, resolved into the facet map
   * once per broadcast and never restated here. Off keeps everything.
   */
  frontier: boolean;
  /**
   * Take archived nodes off the canvas instead of dimming them. The canvas
   * *starts* with this engaged — `DEFAULT_HIDE_ARCHIVED` in `visibility.ts` is
   * the per-surface default for the flag axis, decided beside the toggle — but
   * `NO_FILTER` still holds false, because this file knows predicates, not
   * defaults; the resting state is assembled where the config is. Revealed
   * archived nodes still render dimmed: the test is the snapshot's own
   * `derived.archived`, the same answer the card dims on.
   */
  hideArchived: boolean;
  /** Case-insensitive substring over title, body and id. Blank searches nothing. */
  text: string;
  /**
   * The node the graph is re-rooted at: it and its descendants are the whole
   * canvas, and everything else — ancestors included — is absent rather than
   * dimmed. ROOT is the unfocused whole graph.
   */
  root: string;
}

export const NO_FILTER: FilterState = {
  statuses: new Set(),
  types: new Set(),
  hiddenTypes: new Set(),
  needsMe: false,
  frontier: false,
  hideArchived: false,
  text: '',
  root: ROOT,
};

/** True when the predicates drop anything. Focus is not a predicate — see below. */
export function hasPredicates(state: FilterState): boolean {
  return (
    state.statuses.size > 0 ||
    state.types.size > 0 ||
    state.hiddenTypes.size > 0 ||
    state.needsMe ||
    state.frontier ||
    state.hideArchived ||
    state.text.trim().length > 0
  );
}

/**
 * Whether two filters would keep the same nodes. What the clear button decides
 * on: the resting state is no longer `NO_FILTER` — pre-engaged toggles are the
 * default look, not a narrowing anyone asked for — so "is anything filtered"
 * became a comparison rather than a predicate check.
 */
export function sameFilter(a: FilterState, b: FilterState): boolean {
  const sameSet = (x: ReadonlySet<string>, y: ReadonlySet<string>) =>
    x.size === y.size && [...x].every((value) => y.has(value));
  return (
    sameSet(a.statuses, b.statuses) &&
    sameSet(a.types, b.types) &&
    sameSet(a.hiddenTypes, b.hiddenTypes) &&
    a.needsMe === b.needsMe &&
    a.frontier === b.frontier &&
    a.hideArchived === b.hideArchived &&
    a.text.trim() === b.text.trim() &&
    a.root === b.root
  );
}

/** True when anything at all is narrowed, focus included. */
export function isNarrowed(state: FilterState): boolean {
  return hasPredicates(state) || state.root !== ROOT;
}

/**
 * A value goes in or comes out of a facet. On or off and nothing else — no
 * tri-state, no exclude — because the filter is an intersection of unions, and
 * a third state in one facet would stop that sentence being true.
 */
export function toggleFacet<T>(selected: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(selected);
  if (!next.delete(value)) next.add(value);
  return next;
}

/** How wide a facet trigger's label may get before it starts counting. */
const SUMMARY_BUDGET = 18;

/**
 * What a facet's trigger says when it is shut, which is the only thing on
 * screen once the options are behind a dropdown — so it has to carry the whole
 * selection or honestly admit it is not.
 *
 * Empty is "any" rather than "none": an empty facet narrows nothing, and a
 * trigger reading "none" would say the opposite of what the filter does. Names
 * are listed while they fit and counted when they do not, in the taxonomy's own
 * order rather than click order, so the same selection always reads the same.
 */
export function facetSummary(
  options: readonly string[],
  selected: ReadonlySet<string>,
  budget: number = SUMMARY_BUDGET,
): string {
  const chosen = options.filter((option) => selected.has(option));
  if (chosen.length === 0) return 'any';
  const listed = chosen.join(', ');
  return listed.length <= budget ? listed : `${chosen[0]} +${chosen.length - 1}`;
}

function matches(
  snap: NodeSnapshot,
  state: FilterState,
  needle: string,
  facets: ReadonlyMap<string, NodeFacets>,
): boolean {
  if (state.statuses.size > 0 && !state.statuses.has(snap.fm.status)) return false;
  if (state.types.size > 0 && !state.types.has(snap.fm.type)) return false;
  // The hidden-by-default axis: an exclusion, intersected like everything
  // else. Deliberately not reconciled with the include facet above — a type
  // both included and hidden selects nothing, which is what an intersection
  // of contradictory asks honestly is; the reveal toggle is the way out.
  if (state.hiddenTypes.has(snap.fm.type)) return false;
  // One more clause in the same conjunction rather than a pathway of its own:
  // it composes with the facets above by construction, and the projection below
  // goes on being the only thing that decides what stays on screen.
  //
  // The facets are the ones the cards are drawn from, handed in rather than
  // derived here: "needs you" is takeability plus a flag, takeability is core's
  // answer against the repo's config, and a filter that recomputed it would be
  // the third copy of a question that already had two disagreeing answers.
  if (state.needsMe && !facets.get(snap.fm.id)?.needsMe) return false;
  // The frontier is the same facet the accent is painted from — one derivation
  // per broadcast, so the cards lit up and the nodes kept can never be two
  // different sets. Before the daemon's hello the map is empty and nothing is
  // takeable, exactly as the accent behaves.
  if (state.frontier && !facets.get(snap.fm.id)?.frontier) return false;
  // Archived is the snapshot's own flag rather than a facet: the daemon derives
  // it on either data format, and it is the very field the card reads to dim —
  // so hiding and dimming cannot disagree about which nodes are archived.
  if (state.hideArchived && snap.derived.archived) return false;
  if (needle.length === 0) return true;
  // Body as well as title: the snapshot already holds every body in memory, so
  // this is a scan over what we have rather than a fetch or an index, and a
  // search that could not find "the thing that mentions elkjs" would be a
  // search people stop using.
  //
  // The id for the same reason, and it is the same field `ork search` matches
  // on: a ULID copied out of a log or a close-out is the one string a reader is
  // sure of, so pasting it into the box has to land on the node. Substring, not
  // resolution — a prefix keeps every node that shares it, which is what a
  // filter box is for. Ids are stored upper-case, hence the fold.
  return (
    snap.fm.title.toLowerCase().includes(needle) ||
    snap.body.toLowerCase().includes(needle) ||
    snap.fm.id.toLowerCase().includes(needle)
  );
}

/**
 * The nodes that pass the predicates, within `scope`. Focus is deliberately not
 * one of the predicates: it re-roots the graph rather than selecting inside it,
 * which is why it arrives here as the scope instead.
 */
export function matchNodes(
  tree: GraphTree,
  state: FilterState,
  facets: ReadonlyMap<string, NodeFacets> = NO_FACETS,
  scope: ReadonlySet<string> = new Set(tree.byId.keys()),
): Set<string> {
  const needle = state.text.trim().toLowerCase();
  const out = new Set<string>();
  for (const id of scope) {
    const snap = tree.byId.get(id);
    if (snap && matches(snap, state, needle, facets)) out.add(id);
  }
  return out;
}

/**
 * Every match, plus the ancestors holding it up.
 *
 * xyflow cannot render a child without its parent — a `parentId` it cannot
 * resolve makes it read a parent-relative position as absolute and put the card
 * nowhere near where it belongs — so a match buried three groups deep drags
 * those three groups on screen with it. They are kept as containers, not as
 * results; `contextOnly` is how the difference stays visible.
 *
 * The walk stops at the scope boundary, which is what keeps focus honest: under
 * a focused subtree there are no ancestors above the root to drag in.
 */
function keepSet(tree: GraphTree, scope: ReadonlySet<string>, matched: ReadonlySet<string>): Set<string> {
  const kept = new Set<string>();
  for (const id of matched) {
    let current: string | undefined = id;
    // Stopping on an already-kept node is not just a short cut: two matches
    // under one group share the chain above it, and the walk would otherwise
    // redo it once per match.
    while (current && current !== ROOT && scope.has(current) && !kept.has(current)) {
      kept.add(current);
      current = tree.parentOf.get(current);
    }
  }
  return kept;
}

export interface FilterProjection {
  /**
   * The tree the canvas composes and lays out. Same shape as the real one —
   * `buildElkGraph` and `composeNodes` cannot tell the difference — but holding
   * only the kept nodes, with the focused node re-parented to ROOT so it
   * renders as an xyflow root.
   */
  tree: GraphTree;
  /** Nodes that passed the predicates. Everything, when there are none. */
  matched: ReadonlySet<string>;
  /** Kept only to hold a match: on screen for containment, not as a result. */
  contextOnly: ReadonlySet<string>;
  /** The root in force: the focused node, or ROOT for the whole graph. */
  root: string;
  /** True when the projection drops anything at all. */
  narrowed: boolean;
}

/**
 * The filtered graph, as a graph.
 *
 * Narrowing the visible set on its own cannot express any of this: `composeNodes`
 * withholds a child whose parent was not emitted, and `buildElkGraph` walks the
 * tree down from ROOT, so a node whose ancestor was filtered out would simply
 * render nowhere. Handing both of them a projected tree instead means filtering
 * changes what is laid out without touching how — the layout engine is given a
 * smaller graph and reflows to it, and knows nothing about filters at all.
 */
export function projectTree(
  tree: GraphTree,
  state: FilterState,
  facets: ReadonlyMap<string, NodeFacets> = NO_FACETS,
): FilterProjection {
  // A focus on a node that has since been deleted is not an empty canvas: the
  // id outlives the node (it is in the URL), and answering with nothing at all
  // would look like a broken app rather than a stale link.
  const root = state.root !== ROOT && tree.byId.has(state.root) ? state.root : ROOT;
  const scope: ReadonlySet<string> =
    root === ROOT ? new Set(tree.byId.keys()) : subtreeIds(tree, root);
  const predicates = hasPredicates(state);
  const matched = predicates ? matchNodes(tree, state, facets, scope) : scope;
  const kept = predicates ? keepSet(tree, scope, matched) : scope;

  // `tree.ordered` is parents-first, and a subsequence of it still is — which
  // is the one ordering rule the whole pipeline downstream depends on.
  const ordered = tree.ordered.filter((n) => kept.has(n.fm.id));
  const byId = new Map(ordered.map((n) => [n.fm.id, n]));
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, NodeSnapshot[]>();
  for (const snap of ordered) {
    const id = snap.fm.id;
    const declared = id === root ? ROOT : (tree.parentOf.get(id) ?? ROOT);
    // Every kept node's ancestors are kept, so this only ever fires for the
    // focus root itself — but it is the invariant the whole composition rests
    // on, so it is enforced here rather than assumed.
    const parent = declared !== ROOT && kept.has(declared) ? declared : ROOT;
    parentOf.set(id, parent);
    const siblings = childrenOf.get(parent);
    if (siblings) siblings.push(snap);
    else childrenOf.set(parent, [snap]);
  }

  const contextOnly = new Set<string>();
  if (predicates) for (const id of kept) if (!matched.has(id)) contextOnly.add(id);

  return {
    tree: { byId, parentOf, childrenOf, ordered },
    matched,
    contextOnly,
    root,
    narrowed: predicates || root !== ROOT,
  };
}

/**
 * How many descendants the filter took from each node still on screen.
 *
 * The collapse badge counts what expanding would reveal, which under a filter
 * is the filtered subtree — so it is read off the projected tree. That leaves
 * the badge honest but quieter than the truth, and this is the rest of it: the
 * difference between the two trees, shown beside the badge so a group that says
 * 3 can also say it is holding 12.
 *
 * A subtraction rather than a second walk, and sound because the projection
 * re-parents nothing but its root: a kept node's descendants there are exactly
 * its real descendants that survived.
 */
export function hiddenDescendantCounts(
  full: ReadonlyMap<string, StatusCounts>,
  view: ReadonlyMap<string, StatusCounts>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, counts] of view) {
    out.set(id, Math.max(0, (full.get(id)?.total ?? counts.total) - counts.total));
  }
  return out;
}

/**
 * Relations with one end outside the filtered view, per surviving node.
 *
 * These edges are not drawn. A relation into a *collapsed* group lifts onto the
 * group, honestly, because the group really does contain the far end. A
 * relation into a *filtered-out* node has no such stand-in: the nearest
 * surviving ancestor may itself only be on screen as a container (see
 * `contextOnly`), and drawing the line onto it would credit it with a relation
 * it does not have — and inflate the merge counts `edgeRemovalBlock` reads to
 * decide whether a line names one relation or several.
 *
 * So the line goes and the count stays, on the end that is still there. Both
 * directions are counted: "blocks something out of view" and "blocked by
 * something out of view" are the same kind of thing to hide by accident.
 */
export function hiddenRelationCounts(
  snapshot: GraphSnapshot,
  tree: GraphTree,
  kept: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>();
  const bump = (id: string) => out.set(id, (out.get(id) ?? 0) + 1);
  for (const node of snapshot.nodes) {
    const from = node.fm.id;
    for (const edge of node.fm.edges ?? []) {
      // An edge pointing at nothing is a broken edge, not a hidden one, and it
      // is already dropped from the drawing. Counting it would put a "1 outside
      // this view" on a card with no filter running at all.
      if (!tree.byId.has(edge.to) || edge.to === from) continue;
      const sourceKept = kept.has(from);
      const targetKept = kept.has(edge.to);
      if (sourceKept && !targetKept) bump(from);
      else if (targetKept && !sourceKept) bump(edge.to);
    }
  }
  return out;
}
