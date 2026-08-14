import type { ClientOp, OrkConfig } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import { absolutePositionsOf, sizesOf, type ComposedEdge, type OrkFlowNode } from './compose.js';
import type { Rect, XY } from './geometry.js';
import { ancestorsOf, type GraphTree } from './tree.js';

/**
 * Every canvas gesture that writes ends here, as the op name and argument list
 * `rpc` already takes. Keeping the mapping pure — no React, no xyflow — is what
 * makes the interesting half of "the canvas is a writer" testable: the guards
 * below are the difference between a gesture that reparents and one that asks
 * the daemon to build a cycle.
 */
export interface Mutation {
  op: ClientOp;
  args: unknown[];
}

// ── the taxonomy, always from the live config ────────────────────────────

/**
 * Node types a person may create. Session records are app-generated
 * (`humanAuthored: false`), so offering them would be offering a write the
 * store refuses. Declaration order is the taxonomy's own order and is kept.
 */
export function creatableTypes(config: OrkConfig): string[] {
  return Object.entries(config.types)
    .filter(([, rule]) => rule?.humanAuthored !== false)
    .map(([name]) => name);
}

/**
 * Node types a filter may select, which is every declared type rather than
 * every creatable one: session records cannot be written by hand, but they are
 * on the canvas like anything else and hiding them is a reasonable thing to
 * want. Same declaration order.
 */
export function filterableTypes(config: OrkConfig): string[] {
  return Object.keys(config.types);
}

/** Relation kinds, straight from config — the canvas never names its own. */
export function edgeKinds(config: OrkConfig): string[] {
  return [...config.edgeTypes];
}

// ── create ───────────────────────────────────────────────────────────────

export interface CreateDraft {
  type: string;
  title: string;
  /** The container the gesture happened in; null or ROOT means top level. */
  parent: string | null;
}

/**
 * A create is only worth sending once it has a type and a title. Status is left
 * off deliberately: the store starts a node at its type's first declared
 * status, and a default repeated here would be a second place to change — and
 * one that could not be right for every type anyway, now that each declares its
 * own words.
 */
export function createMutation(draft: CreateDraft): Mutation | null {
  const title = draft.title.trim();
  if (!title || !draft.type) return null;
  const parent = draft.parent && draft.parent !== ROOT ? draft.parent : null;
  return {
    op: 'create',
    args: [{ type: draft.type, title, ...(parent ? { parent } : {}) }],
  };
}

// ── connect ──────────────────────────────────────────────────────────────

/**
 * An edge is stored on its source node, so this is a patch of `source`, not a
 * new object. A node relating to itself is the one shape refused here rather
 * than server-side: the drag that produces it is always a slip.
 *
 * A duplicate is *not* refused here — the store owns that rule (ORK_DUPLICATE)
 * and the error belongs on screen, not in a client-side pre-filter.
 */
export function connectMutation(source: string, target: string, kind: string): Mutation | null {
  if (!source || !target || source === target || !kind) return null;
  return { op: 'addEdge', args: [source, { to: target, type: kind }] };
}

// ── disconnect ───────────────────────────────────────────────────────────

/**
 * Why the drawn line cannot be removed as-is, or null when it can be.
 *
 * `composeEdges` draws in representative space: several relations that end
 * inside the same collapsed group merge into one line, and a line touching a
 * collapsed group names the group rather than the node inside it. Neither shape
 * names one relation, and with no undo, guessing which one the click meant is
 * the wrong kind of confident.
 */
export function edgeRemovalBlock(edge: ComposedEdge): string | null {
  if (edge.count > 1) {
    return `This line stands for ${edge.count} ${edge.kind} relations. Expand the groups to remove one.`;
  }
  if (edge.lifted) {
    return 'This line ends inside a collapsed group. Expand it to remove the relation.';
  }
  return null;
}

/**
 * Removal targets the concrete relation the line is drawn from. Safe only
 * because `edgeRemovalBlock` has ruled out the composed shapes: for an
 * unlifted, uncounted edge, `source` and `target` are the real node ids.
 */
export function removeEdgeMutation(edge: ComposedEdge): Mutation | null {
  if (edgeRemovalBlock(edge)) return null;
  return { op: 'removeEdge', args: [edge.source, { to: edge.target, type: edge.kind }] };
}

// ── reparent ─────────────────────────────────────────────────────────────

/**
 * Where a node goes. `target` is the node that is to hold it, or null for the
 * top level; `null` back means the move writes nothing — it is already there,
 * or the destination cannot hold it.
 *
 * The cycle guard is not the store's ORK_CYCLE made redundant: a drop onto a
 * node's own descendant is a normal mis-aim, and refusing it silently is
 * kinder than a round trip that comes back an error.
 */
export function reparentMutation(
  id: string,
  target: string | null,
  tree: GraphTree,
): Mutation | null {
  const parent = target && target !== ROOT ? target : null;
  if (parent === id) return null;
  // ROOT is how the tree spells "top level"; null is how the store spells it.
  const current = tree.parentOf.get(id);
  if ((current === undefined || current === ROOT ? null : current) === parent) return null;
  if (parent && ancestorsOf(tree, parent).includes(id)) return null;
  return { op: 'setParent', args: [id, parent] };
}

/**
 * What a *drag* is allowed to mean, which is narrower than what a move can be:
 * a drop that lands on open canvas commits nothing at all.
 *
 * Detaching a node to the top level is a real operation, but it is not this
 * gesture's to perform. A drag that misses the container it was aimed at looks
 * exactly like a drag onto open canvas, and with no undo in the graph the far
 * cheaper mistake is the one that does nothing. Detaching lives in the context
 * menu instead, where it has to be chosen by name.
 */
export function dropMutation(id: string, target: string | null, tree: GraphTree): Mutation | null {
  if (!target || target === ROOT) return null;
  return reparentMutation(id, target, tree);
}

/**
 * A drag shorter than this is a click that wobbled. Reparenting on it would
 * mean a card that jumps out of its group because a hand moved two pixels
 * during a select — and there is no undo.
 */
export const DRAG_SLOP = 12;

export function isDeliberateDrag(from: XY, to: XY): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) >= DRAG_SLOP;
}

export interface NodeBox {
  id: string;
  /** Absolute canvas coordinates — see `absolutePositionsOf`. */
  rect: Rect;
}

/**
 * The boxes a drop is tested against, taken from the rendered array rather than
 * from the layout engine's own output. What the pointer landed in has to be
 * what the eye landed in, and the rendered array is the only thing both agree
 * on — containers in it are sized to what they hold, not to what ELK returned.
 */
export function boxesOf(nodes: readonly OrkFlowNode[]): NodeBox[] {
  const absolute = absolutePositionsOf(nodes);
  const sizes = sizesOf(nodes);
  return nodes.flatMap((node) => {
    const at = absolute.get(node.id);
    const size = sizes.get(node.id);
    return at && size ? [{ id: node.id, rect: { ...at, ...size } }] : [];
  });
}

/**
 * Which node a point lands in: the innermost one, or null for open canvas.
 *
 * Innermost is read off area rather than tree depth, which the containment
 * invariant makes equivalent — every child box is drawn inside its parent's —
 * and which needs no second structure to stay in step with the rendered array.
 *
 * `excluded` carries the dragged card and its whole subtree. The card is under
 * the cursor at the moment of the drop, and a subtree cannot become its own
 * container.
 */
export function nodeAt(
  point: XY,
  boxes: readonly NodeBox[],
  excluded: ReadonlySet<string> = new Set(),
): string | null {
  let best: NodeBox | null = null;
  let bestArea = Infinity;
  for (const box of boxes) {
    if (excluded.has(box.id)) continue;
    const { x, y, width, height } = box.rect;
    if (point.x < x || point.y < y || point.x > x + width || point.y > y + height) continue;
    const area = width * height;
    if (area < bestArea) {
      best = box;
      bestArea = area;
    }
  }
  return best?.id ?? null;
}
