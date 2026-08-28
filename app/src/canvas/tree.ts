import {
  STATUS_CATEGORIES,
  type GraphSnapshot,
  type NodeSnapshot,
  type StatusCategory,
} from '@ork/core/types';
import { ROOT } from '../data/graph.js';

/**
 * The containment forest, in the shape the canvas needs: the whole graph is
 * rendered as nested subflows, so every node must appear exactly once, every
 * parent must precede its children (xyflow's node-array constraint), and no
 * parent cycle may swallow a subtree.
 */
export interface GraphTree {
  byId: Map<string, NodeSnapshot>;
  /** Effective parent — ROOT for top-level nodes. Never dangling, never cyclic. */
  parentOf: Map<string, string>;
  /** Children in id order, keyed by parent id; ROOT holds the top level. */
  childrenOf: Map<string, NodeSnapshot[]>;
  /** Every node, each parent strictly before its children. */
  ordered: NodeSnapshot[];
}

function reachFrom(start: string, children: Map<string, string[]>, reached: Set<string>): void {
  const stack = [start];
  while (stack.length > 0) {
    for (const child of children.get(stack.pop()!) ?? []) {
      if (reached.has(child)) continue;
      reached.add(child);
      stack.push(child);
    }
  }
}

export function buildTree(snapshot: GraphSnapshot): GraphTree {
  const byId = new Map(snapshot.nodes.map((n) => [n.fm.id, n]));
  const ids = [...byId.keys()].sort();

  const parentOf = new Map<string, string>();
  const childIds = new Map<string, string[]>();
  for (const id of ids) {
    const declared = byId.get(id)!.fm.parent;
    const parent = declared && declared !== id && byId.has(declared) ? declared : ROOT;
    parentOf.set(id, parent);
    const siblings = childIds.get(parent);
    if (siblings) siblings.push(id);
    else childIds.set(parent, [id]);
  }

  // A parent cycle is unreachable from ROOT, and an unrendered node is worse
  // than a misplaced one: break each cycle at its lowest id and re-root it.
  const reached = new Set<string>();
  reachFrom(ROOT, childIds, reached);
  for (const id of ids) {
    if (reached.has(id)) continue;
    const stale = parentOf.get(id)!;
    childIds.set(stale, (childIds.get(stale) ?? []).filter((c) => c !== id));
    parentOf.set(id, ROOT);
    childIds.set(ROOT, [...(childIds.get(ROOT) ?? []), id].sort());
    reached.add(id);
    reachFrom(id, childIds, reached);
  }

  const childrenOf = new Map<string, NodeSnapshot[]>();
  for (const [parent, list] of childIds) {
    childrenOf.set(parent, list.map((id) => byId.get(id)!));
  }

  const ordered: NodeSnapshot[] = [];
  const stack = [...(childIds.get(ROOT) ?? [])].reverse();
  while (stack.length > 0) {
    const id = stack.pop()!;
    ordered.push(byId.get(id)!);
    const kids = childIds.get(id);
    if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!);
  }

  return { byId, parentOf, childrenOf, ordered };
}

export function isContainer(tree: GraphTree, id: string): boolean {
  return (tree.childrenOf.get(id)?.length ?? 0) > 0;
}

export interface Visibility {
  /** Nodes that render. A collapsed node renders; its descendants do not. */
  visible: Set<string>;
  /** Every node id → the node that stands for it: itself, or its nearest
   *  visible ancestor. Edges into a collapsed subtree lift onto these. */
  representative: Map<string, string>;
}

export function resolveVisibility(tree: GraphTree, collapsed: ReadonlySet<string>): Visibility {
  const visible = new Set<string>();
  const representative = new Map<string, string>();
  // `ordered` is parents-first, so a parent's answer is always already known.
  for (const node of tree.ordered) {
    const id = node.fm.id;
    const parent = tree.parentOf.get(id)!;
    if (parent === ROOT || (visible.has(parent) && !collapsed.has(parent))) {
      visible.add(id);
      representative.set(id, id);
    } else {
      representative.set(id, representative.get(parent) ?? parent);
    }
  }
  return { visible, representative };
}

/**
 * What a collapsed card says about the subtree it is hiding.
 *
 * By **category**, not by status name. There is no longer one status list to
 * key a total map on — each type declares its own names — so a badge counting
 * names would have as many buckets as the repo has words, and a doc's `filed`
 * would sit apart from a feature's `done` while meaning the same thing. The
 * four categories are closed and shared, which is exactly what a summary wants.
 *
 * `archived` is counted *beside* the categories rather than as one of them,
 * because it is the other axis: an archived node still carries the outcome it
 * reached, and burying it in a fifth bucket would re-lose the fact the split
 * exists to keep. So the buckets need not sum to `total` — a node counted as
 * `dropped` may also be counted as archived, and a node whose status its type
 * does not declare (a reported problem) is in `total` alone.
 */
export interface StatusCounts {
  total: number;
  byCategory: Record<StatusCategory, number>;
  archived: number;
}

export function emptyCounts(): StatusCounts {
  return { total: 0, byCategory: { todo: 0, active: 0, done: 0, dropped: 0 }, archived: 0 };
}

/**
 * Descendant counts per node, all levels deep — what a collapsed card shows
 * instead of the subtree it is hiding.
 */
export function descendantStatusCounts(tree: GraphTree): Map<string, StatusCounts> {
  const counts = new Map<string, StatusCounts>();
  for (const node of tree.ordered) counts.set(node.fm.id, emptyCounts());
  // Children-first: each node folds its own totals into its parent's.
  for (let i = tree.ordered.length - 1; i >= 0; i -= 1) {
    const node = tree.ordered[i]!;
    const parent = tree.parentOf.get(node.fm.id)!;
    const into = counts.get(parent);
    if (!into) continue;
    const own = counts.get(node.fm.id)!;
    into.total += own.total + 1;
    // The daemon's answer, not a second derivation of it. Undefined is a status
    // the node's type does not declare, which is a problem the graph already
    // reported; it counts in the total and in no bucket.
    const category = node.derived.category;
    if (category) into.byCategory[category] += 1;
    if (node.derived.archived) into.archived += 1;
    for (const key of STATUS_CATEGORIES) into.byCategory[key] += own.byCategory[key];
    into.archived += own.archived;
  }
  return counts;
}

/** The focused node and everything under it — the camera target and isolate set. */
export function subtreeIds(tree: GraphTree, rootId: string): Set<string> {
  const out = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id !== ROOT) out.add(id);
    for (const child of tree.childrenOf.get(id) ?? []) stack.push(child.fm.id);
  }
  return out;
}

/** Every ancestor of `id`, nearest first — the set a drill-in must expand. */
export function ancestorsOf(tree: GraphTree, id: string): string[] {
  const out: string[] = [];
  let current = tree.parentOf.get(id);
  while (current && current !== ROOT && !out.includes(current)) {
    out.push(current);
    current = tree.parentOf.get(current);
  }
  return out;
}

/**
 * Every node within `hops` steps of `anchor`, the anchor itself included —
 * the walk the neighbourhood filter axis is a set of (`01m12qxf1r`).
 *
 * **The step relation is undirected, and it is every relation the graph has.**
 * Containment counts: parent ↔ child, in both directions, and the *effective*
 * parent this tree resolved rather than the one the frontmatter declared, so a
 * cycle broken above cannot hand the walk a hop the canvas does not draw. On
 * top of that, every edge on every node, whichever way it points — `a blocks
 * b` puts each within one hop of the other, because "what is in play around
 * this node" has no direction in it.
 *
 * The ruling lists four edge types by name. They are read here as *all of
 * them* rather than as a selection from them: those four are exactly the
 * taxonomy's edge types, the taxonomy is data on the data branch, and a repo
 * that declared a fifth would otherwise find it silently not a hop. A
 * hardcoded list of type names is the thing the visibility ruling
 * (`01kzzjenq0`) turned down, for this reason.
 *
 * An anchor that is not in the graph has an **empty** neighbourhood rather
 * than a whole one. That is the opposite of what a stale focus root gets, and
 * deliberately: a focus id comes out of the URL and outliving its node is
 * ordinary, but an anchor is set by a gesture on a node that is on screen, so
 * an anchor with no node is a node that went away — and answering "everything"
 * would be the filter quietly switching itself off.
 *
 * Distances are honest because the walk is level-synchronous: a node is first
 * reached at its shortest distance, so `hops` really is a radius and not a
 * budget along whichever path was tried first.
 */
export function withinHops(tree: GraphTree, anchor: string, hops: number): Set<string> {
  const reached = new Set<string>();
  if (!tree.byId.has(anchor)) return reached;
  reached.add(anchor);
  if (hops <= 0) return reached;

  // One pass, both directions. The reverse half is the whole reason this is an
  // index rather than a lookup: a node carries the edges it declares and no
  // record at all of the edges declared at it.
  const links = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    const list = links.get(from);
    if (list) list.push(to);
    else links.set(from, [to]);
  };
  for (const [id, snap] of tree.byId) {
    const parent = tree.parentOf.get(id);
    if (parent !== undefined && parent !== ROOT) {
      link(id, parent);
      link(parent, id);
    }
    for (const edge of snap.fm.edges ?? []) {
      // A self-edge is not a hop, and an edge pointing at nothing is a broken
      // edge rather than a neighbour — the same two exclusions the relation
      // counts make, for the same reason.
      if (edge.to === id || !tree.byId.has(edge.to)) continue;
      link(id, edge.to);
      link(edge.to, id);
    }
  }

  let frontier = [anchor];
  for (let step = 0; step < hops && frontier.length > 0; step += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const neighbour of links.get(id) ?? []) {
        if (reached.has(neighbour)) continue;
        reached.add(neighbour);
        next.push(neighbour);
      }
    }
    frontier = next;
  }
  return reached;
}
