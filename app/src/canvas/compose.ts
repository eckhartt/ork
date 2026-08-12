import type { GraphSnapshot, NodeSnapshot } from '@ork/core';
import type { Node } from '@xyflow/react';
import { ROOT } from '../data/graph.js';
import {
  CONTAINER_MIN_SIZE,
  CONTAINER_PADDING,
  CONTAINER_SLACK,
  NODE_WIDTH,
  boundsOf,
  cardSize,
  type Rect,
  type Size,
  type XY,
} from './geometry.js';
import { originFor } from './layout.js';
import type { GraphTree, StatusCounts } from './tree.js';

export interface OrkNodeData extends Record<string, unknown> {
  snap: NodeSnapshot;
  /** Descendants at every depth — the badge a collapsed card shows. */
  counts: StatusCounts;
  collapsed: boolean;
  container: boolean;
  /** Outside the isolated subtree: static opacity, never a transition. */
  dimmed: boolean;
}

export type OrkCardNode = Node<OrkNodeData, 'ork'>;
export type OrkGroupNode = Node<OrkNodeData, 'orkGroup'>;
export type OrkFlowNode = OrkCardNode | OrkGroupNode;

const FALLBACK_GAP = 48;

/** Wrap one container's children into rows, returning the size that holds them. */
function packRow(
  children: readonly NodeSnapshot[],
  sizes: Map<string, Size>,
  positions: Map<string, XY>,
  origin: XY,
): Size {
  const columns = Math.max(1, Math.ceil(Math.sqrt(children.length * 1.6)));
  let x = origin.x;
  let y = origin.y;
  let rowHeight = 0;
  let right = origin.x;
  children.forEach((child, index) => {
    if (index > 0 && index % columns === 0) {
      y += rowHeight + FALLBACK_GAP;
      x = origin.x;
      rowHeight = 0;
    }
    const size = sizes.get(child.fm.id) ?? cardSize(child);
    positions.set(child.fm.id, { x, y });
    x += size.width + FALLBACK_GAP;
    right = Math.max(right, x - FALLBACK_GAP);
    rowHeight = Math.max(rowHeight, size.height);
  });
  return {
    width: Math.max(CONTAINER_MIN_SIZE.width, right + CONTAINER_PADDING.right + CONTAINER_SLACK),
    height: Math.max(
      CONTAINER_MIN_SIZE.height,
      y + rowHeight + CONTAINER_PADDING.bottom + CONTAINER_SLACK,
    ),
  };
}

/**
 * Deterministic placement for nodes nothing has placed yet: what renders in the
 * moment before the layout worker answers, and all that renders if it never
 * does. Packed innermost-first so each container occupies a cell the size it
 * actually turned out to be — a fixed grid step would have big groups sitting
 * on top of each other.
 */
export function fallbackLayout(
  tree: GraphTree,
  visible: ReadonlySet<string>,
  collapsed: ReadonlySet<string>,
): Map<string, XY> {
  const positions = new Map<string, XY>();
  const sizes = new Map<string, Size>();
  for (let i = tree.ordered.length - 1; i >= 0; i -= 1) {
    const parent = tree.ordered[i]!;
    const id = parent.fm.id;
    if (!visible.has(id)) continue;
    const children = collapsed.has(id)
      ? []
      : (tree.childrenOf.get(id) ?? []).filter((c) => visible.has(c.fm.id));
    sizes.set(
      id,
      children.length === 0
        ? cardSize(parent)
        : packRow(children, sizes, positions, originFor(id)),
    );
  }
  packRow(
    (tree.childrenOf.get(ROOT) ?? []).filter((c) => visible.has(c.fm.id)),
    sizes,
    positions,
    originFor(ROOT),
  );
  return positions;
}

/**
 * Where each visible node is drawn, in order of authority: where it was placed
 * — meaning a human dragged it there, or an explicit auto-arrange put it there,
 * the only two things that count as intent — then where auto-layout currently
 * flows it, then the fallback pack.
 *
 * Only the first of those is ever written to the layout file. The other two are
 * recomputed every load, so they re-flow as the graph grows instead of
 * accreting into the data branch as though someone had meant them.
 */
export function effectivePositions(
  tree: GraphTree,
  visible: ReadonlySet<string>,
  collapsed: ReadonlySet<string>,
  placed: ReadonlyMap<string, XY>,
  auto: ReadonlyMap<string, XY> = new Map(),
): Map<string, XY> {
  const missing = [...visible].some((id) => !placed.has(id) && !auto.has(id));
  const fallback = missing ? fallbackLayout(tree, visible, collapsed) : null;
  const out = new Map<string, XY>();
  for (const node of tree.ordered) {
    const id = node.fm.id;
    if (!visible.has(id)) continue;
    out.set(id, placed.get(id) ?? auto.get(id) ?? fallback?.get(id) ?? { x: 0, y: 0 });
  }
  return out;
}

/**
 * Whether two position maps say the same thing. An auto-layout result that has
 * not changed keeps its identity, so the effect that produced it does not see a
 * new object and run again.
 */
export function samePositions(a: ReadonlyMap<string, XY>, b: ReadonlyMap<string, XY>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, p] of a) {
    const q = b.get(id);
    if (!q || q.x !== p.x || q.y !== p.y) return false;
  }
  return true;
}

export interface ComposeInput {
  tree: GraphTree;
  visible: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  counts: ReadonlyMap<string, StatusCounts>;
  positions: ReadonlyMap<string, XY>;
  selectedId: string | null;
  /** Nodes outside the isolated subtree; empty when isolate is off. */
  dimmed: ReadonlySet<string>;
}

/**
 * The flow node array. Order is `tree.ordered` filtered to what renders, which
 * satisfies xyflow's rule that a parent appears before any of its children.
 * Container sizes are left to `withContainerSizes`.
 */
export function composeNodes(input: ComposeInput): OrkFlowNode[] {
  const { tree, visible, collapsed, counts, positions, selectedId, dimmed } = input;
  const out: OrkFlowNode[] = [];
  for (const snap of tree.ordered) {
    const id = snap.fm.id;
    if (!visible.has(id)) continue;
    const parent = tree.parentOf.get(id)!;
    const hasVisibleChildren =
      !collapsed.has(id) && (tree.childrenOf.get(id) ?? []).some((c) => visible.has(c.fm.id));
    const data: OrkNodeData = {
      snap,
      counts: counts.get(id) ?? { total: 0, byStatus: { idea: 0, active: 0, done: 0, archived: 0 } },
      collapsed: collapsed.has(id),
      container: hasVisibleChildren,
      dimmed: dimmed.has(id),
    };
    const node = {
      id,
      type: hasVisibleChildren ? ('orkGroup' as const) : ('ork' as const),
      position: positions.get(id) ?? { x: 0, y: 0 },
      data,
      selected: id === selectedId,
      ...(parent === ROOT ? {} : { parentId: parent, extent: 'parent' as const }),
    };
    out.push(node as OrkFlowNode);
  }
  return withContainerSizes(out);
}

function styleSize(node: OrkFlowNode): Size | null {
  const { width, height } = node.style ?? {};
  return typeof width === 'number' && typeof height === 'number' ? { width, height } : null;
}

/** Each node's box, whether it came from the card estimate or a derived container. */
export function sizesOf(nodes: readonly OrkFlowNode[]): Map<string, Size> {
  return new Map(nodes.map((node) => [node.id, styleSize(node) ?? cardSize(node.data.snap)]));
}

/**
 * Container sizes are derived from what they hold rather than stored, so they
 * stay right as children move — including mid-drag, which is what lets a child
 * dragged toward the edge push the box outward instead of hitting `extent`.
 *
 * Reads the live array, so it is the one implementation for both the rebuild
 * and the drag path. Nodes are returned untouched unless their size changed.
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
      sizes.set(node.id, cardSize(node.data.snap));
      continue;
    }
    const rects: Rect[] = (childrenOf.get(node.id) ?? []).map((child) => {
      const size = sizes.get(child.id) ?? cardSize(child.data.snap);
      return { x: child.position.x, y: child.position.y, ...size };
    });
    // Measured from the container's own origin, not from the child bounding
    // box: children keep their stored coordinates, the box grows to hold them.
    const bounds = boundsOf(rects);
    const size: Size = bounds
      ? {
          width: Math.max(
            CONTAINER_MIN_SIZE.width,
            bounds.x + bounds.width + CONTAINER_PADDING.right + CONTAINER_SLACK,
          ),
          height: Math.max(
            CONTAINER_MIN_SIZE.height,
            bounds.y + bounds.height + CONTAINER_PADDING.bottom + CONTAINER_SLACK,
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
      const key = `${source} ${edge.type} ${target}`;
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
