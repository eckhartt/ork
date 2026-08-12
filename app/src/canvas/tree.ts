import type { GraphSnapshot, NodeSnapshot, NodeStatus } from '@ork/core/types';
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

export interface StatusCounts {
  total: number;
  byStatus: Record<NodeStatus, number>;
}

function emptyCounts(): StatusCounts {
  return { total: 0, byStatus: { idea: 0, active: 0, done: 0, archived: 0 } };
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
    into.byStatus[node.fm.status] += 1;
    for (const status of Object.keys(own.byStatus) as NodeStatus[]) {
      into.byStatus[status] += own.byStatus[status];
    }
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
