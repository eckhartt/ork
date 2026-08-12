import type { GraphSnapshot, NodeSnapshot } from '@ork/core/types';
import type { Node } from '@xyflow/react';
import { ROOT } from '../data/graph.js';
import {
  CONTAINER_MIN_SIZE,
  CONTAINER_PADDING,
  boundsOf,
  cardSize,
  type CardChrome,
  type Rect,
  type Size,
  type XY,
} from './geometry.js';
import type { GraphTree, StatusCounts } from './tree.js';
import { NO_CHIPS, type MetaChip } from './wayfinder.js';

export interface OrkNodeData extends Record<string, unknown> {
  snap: NodeSnapshot;
  /**
   * Descendants at every depth — the badge a collapsed card shows. Counted on
   * the filtered view, so it is exactly what expanding this card reveals.
   */
  counts: StatusCounts;
  collapsed: boolean;
  container: boolean;
  /**
   * On screen to hold a match rather than as one: xyflow cannot place a child
   * without its parent, so a filter drags containers along. Drawn as context.
   */
  context: boolean;
  /** Descendants the filter removed — the rest of what `counts` would not say. */
  hiddenDescendants: number;
  /** Relations whose far end the filter removed, counted on this end. */
  hiddenRelations: number;
  /**
   * The `meta:` chips this node's type asked for. Resolved against the repo's
   * config upstream and carried here rather than looked up in the card, so the
   * chips the box was sized for are the chips the card draws.
   */
  chips: readonly MetaChip[];
}

export type OrkCardNode = Node<OrkNodeData, 'ork'>;
export type OrkGroupNode = Node<OrkNodeData, 'orkGroup'>;
export type OrkFlowNode = OrkCardNode | OrkGroupNode;

/**
 * Absolute canvas coordinates for every node. xyflow keeps the nesting
 * internally; the camera reasons in screen space, so it needs the parent
 * offsets accumulated. Parents precede children in the array, so one forward
 * pass is enough.
 */
export function absolutePositionsOf(nodes: readonly OrkFlowNode[]): Map<string, XY> {
  const out = new Map<string, XY>();
  for (const node of nodes) {
    const base = (node.parentId ? out.get(node.parentId) : null) ?? { x: 0, y: 0 };
    out.set(node.id, { x: base.x + node.position.x, y: base.y + node.position.y });
  }
  return out;
}

export interface ComposeInput {
  tree: GraphTree;
  visible: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  counts: ReadonlyMap<string, StatusCounts>;
  positions: ReadonlyMap<string, XY>;
  selectedId: string | null;
  // The three below describe what a filter took away, and all three are absent
  // in the canvas's resting state — an unfiltered composition should not have
  // to say "nothing, nothing, and nothing".
  /** Kept only to hold a match; empty when no predicate is narrowing. */
  contextOnly?: ReadonlySet<string>;
  /** Descendants the filter removed, per node. */
  hiddenDescendants?: ReadonlyMap<string, number>;
  /** Relations the filter took the far end of, per node. */
  hiddenRelations?: ReadonlyMap<string, number>;
  /**
   * Config-driven meta chips, per node. Sparse: a repo that declares no `chips:`
   * on any type hands in an empty map, and every card composes exactly as it did
   * before the field existed.
   */
  chips?: ReadonlyMap<string, readonly MetaChip[]>;
}

const NONE: ReadonlySet<string> = new Set();
const NO_COUNTS: ReadonlyMap<string, number> = new Map();
const NO_CHIP_MAP: ReadonlyMap<string, readonly MetaChip[]> = new Map();

/**
 * The flow node array. Order is `tree.ordered` filtered to what renders, which
 * satisfies xyflow's rule that a parent appears before any of its children.
 * Container sizes are left to `withContainerSizes`.
 *
 * Every position comes from the layout engine, so a node the engine has not
 * reached yet is left out rather than dropped at the origin: it appears when
 * the next layout lands, a frame or so later. A child of such a node goes with
 * it — see below.
 */
export function composeNodes(input: ComposeInput): OrkFlowNode[] {
  const { tree, visible, collapsed, counts, positions, selectedId } = input;
  const contextOnly = input.contextOnly ?? NONE;
  const hiddenDescendants = input.hiddenDescendants ?? NO_COUNTS;
  const hiddenRelations = input.hiddenRelations ?? NO_COUNTS;
  const chips = input.chips ?? NO_CHIP_MAP;
  const out: OrkFlowNode[] = [];
  /** Emitted so far. `tree.ordered` is parents-first, so a parent is decided
   *  before any of its children are considered. */
  const emitted = new Set<string>();
  for (const snap of tree.ordered) {
    const id = snap.fm.id;
    if (!visible.has(id) || !positions.has(id)) continue;
    const parent = tree.parentOf.get(id)!;
    // A position is relative to the parent, so a child whose parent is absent
    // has nothing to be relative to: xyflow reads its position as absolute and
    // renders it outside every container, at coordinates that mean nothing.
    // This is reachable whenever the graph changes faster than the layout —
    // reparent a node onto one created since the last run and the child has a
    // position while its new parent does not. Hold the child back too; both
    // arrive together on the next layout.
    if (parent !== ROOT && !emitted.has(parent)) continue;
    const hasVisibleChildren =
      !collapsed.has(id) && (tree.childrenOf.get(id) ?? []).some((c) => visible.has(c.fm.id));
    const data: OrkNodeData = {
      snap,
      counts: counts.get(id) ?? { total: 0, byStatus: { idea: 0, active: 0, done: 0, archived: 0 } },
      collapsed: collapsed.has(id),
      container: hasVisibleChildren,
      context: contextOnly.has(id),
      hiddenDescendants: hiddenDescendants.get(id) ?? 0,
      hiddenRelations: hiddenRelations.get(id) ?? 0,
      chips: chips.get(id) ?? NO_CHIPS,
    };
    const node = {
      id,
      type: hasVisibleChildren ? ('orkGroup' as const) : ('ork' as const),
      position: positions.get(id) ?? { x: 0, y: 0 },
      data,
      selected: id === selectedId,
      ...(parent === ROOT ? {} : { parentId: parent }),
    };
    emitted.add(id);
    out.push(node as OrkFlowNode);
  }
  return withContainerSizes(out);
}

function styleSize(node: OrkFlowNode): Size | null {
  const { width, height } = node.style ?? {};
  return typeof width === 'number' && typeof height === 'number' ? { width, height } : null;
}

/**
 * The filter chrome this card is drawing, in the shape the size estimate wants.
 * Read off the composed data rather than recomputed, so the box and the card
 * cannot disagree about what is on it.
 */
function chromeOf(node: OrkFlowNode): CardChrome {
  return { hiddenRelations: node.data.hiddenRelations, metaChips: node.data.chips.length };
}

/** Each node's box, whether it came from the card estimate or a derived container. */
export function sizesOf(nodes: readonly OrkFlowNode[]): Map<string, Size> {
  return new Map(
    nodes.map((node) => [node.id, styleSize(node) ?? cardSize(node.data.snap, chromeOf(node))]),
  );
}

/**
 * Container sizes are derived from what they hold rather than taken from the
 * layout engine's own boxes. The two agree — the padding handed to the engine is
 * the padding drawn here, and a test pins that — so deriving keeps the rendered
 * array the single source for geometry. Nodes are returned untouched unless
 * their size changed.
 */
export function withContainerSizes(nodes: readonly OrkFlowNode[]): OrkFlowNode[] {
  const childrenOf = new Map<string, OrkFlowNode[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const list = childrenOf.get(node.parentId);
    if (list) list.push(node);
    else childrenOf.set(node.parentId, [node]);
  }
  const sizes = new Map<string, Size>();
  const out = [...nodes];
  // Parents precede children in the array, so reverse order measures the
  // deepest boxes first and every parent sees final child sizes.
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const node = out[i]!;
    if (node.type !== 'orkGroup') {
      sizes.set(node.id, cardSize(node.data.snap, chromeOf(node)));
      continue;
    }
    const rects: Rect[] = (childrenOf.get(node.id) ?? []).map((child) => {
      const size = sizes.get(child.id) ?? cardSize(child.data.snap, chromeOf(child));
      return { x: child.position.x, y: child.position.y, ...size };
    });
    // Measured from the container's own origin, not from the child bounding
    // box: children keep the coordinates the engine gave them, and the box is
    // whatever holds them.
    const bounds = boundsOf(rects);
    const size: Size = bounds
      ? {
          width: Math.max(
            CONTAINER_MIN_SIZE.width,
            bounds.x + bounds.width + CONTAINER_PADDING.right,
          ),
          height: Math.max(
            CONTAINER_MIN_SIZE.height,
            bounds.y + bounds.height + CONTAINER_PADDING.bottom,
          ),
        }
      : CONTAINER_MIN_SIZE;
    sizes.set(node.id, size);
    const current = styleSize(node);
    if (!current || current.width !== size.width || current.height !== size.height) {
      out[i] = { ...node, style: { ...node.style, width: size.width, height: size.height } };
    }
  }
  return out;
}

export interface ComposedEdge {
  id: string;
  source: string;
  target: string;
  kind: string;
  /** How many underlying graph edges this one stands for. */
  count: number;
  /** True when either endpoint is a stand-in for a hidden node. */
  lifted: boolean;
}

/**
 * Graph edges projected onto what is actually rendered. An edge into a
 * collapsed subtree lifts onto the collapsed ancestor instead of vanishing;
 * several edges that lift onto the same pair merge and carry a count. An edge
 * whose endpoints both lift onto the same card has nothing left to show and is
 * dropped.
 */
export function composeEdges(
  snapshot: GraphSnapshot,
  representative: ReadonlyMap<string, string>,
): ComposedEdge[] {
  const merged = new Map<string, ComposedEdge>();
  const sources = [...snapshot.nodes].sort((a, b) => a.fm.id.localeCompare(b.fm.id));
  for (const node of sources) {
    for (const edge of node.fm.edges ?? []) {
      const source = representative.get(node.fm.id);
      const target = representative.get(edge.to);
      if (!source || !target || source === target) continue;
      const key = `${source}|${edge.type}|${target}`;
      const lifted = source !== node.fm.id || target !== edge.to;
      const existing = merged.get(key);
      if (existing) {
        existing.count += 1;
        existing.lifted = existing.lifted || lifted;
      } else {
        merged.set(key, { id: key, source, target, kind: edge.type, count: 1, lifted });
      }
    }
  }
  return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
}
