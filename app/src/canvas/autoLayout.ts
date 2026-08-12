import type { ElkNode } from 'elkjs/lib/elk-api.js';
import { ROOT } from '../data/graph.js';
import {
  CONTAINER_PADDING,
  CONTAINER_SLACK,
  boundsOf,
  cardSize,
  type Rect,
  type Size,
  type XY,
} from './geometry.js';
import type { ComposedEdge } from './compose.js';
import type { GraphTree } from './tree.js';

/** Vertical air between a container's placed nodes and freshly filled ones. */
const GAP_FILL_MARGIN = 70;

/**
 * The padding ELK is told about must be the padding we actually render, drag
 * slack included — otherwise ELK sizes every container smaller than it ends up
 * being drawn and spaces siblings to the wrong boxes, so an auto-arrange leaves
 * containers overlapping by exactly the slack.
 */
const PADDING = `[top=${CONTAINER_PADDING.top},left=${CONTAINER_PADDING.left},bottom=${
  CONTAINER_PADDING.bottom + CONTAINER_SLACK
},right=${CONTAINER_PADDING.right + CONTAINER_SLACK}]`;

/**
 * Same graph in, same layout out — a layout that wandered between runs would
 * turn every load into a commit on the data branch.
 */
const LAYOUT_OPTIONS: Record<string, string> = {
  'elk.algorithm': 'layered',
  'elk.direction': 'DOWN',
  'elk.layered.spacing.nodeNodeBetweenLayers': '70',
  'elk.spacing.nodeNode': '48',
  'elk.padding': PADDING,
  'elk.randomSeed': '1',
};

export interface ElkGraphInput {
  tree: GraphTree;
  visible: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  edges: readonly ComposedEdge[];
}

/**
 * The ELK mirror of the rendered tree. Only edges whose endpoints are siblings
 * are handed over — ELK places an edge in its endpoints' common container, and
 * making cross-level relations pull on the layout is a separate piece of work
 * (relation-aware layout), deliberately not done here.
 */
export function buildElkGraph(input: ElkGraphInput): ElkNode {
  const { tree, visible, collapsed, edges } = input;
  const bySource = new Map<string, ComposedEdge[]>();
  for (const edge of edges) {
    const parent = tree.parentOf.get(edge.source);
    if (!parent || parent !== tree.parentOf.get(edge.target)) continue;
    const list = bySource.get(parent);
    if (list) list.push(edge);
    else bySource.set(parent, [edge]);
  }

  const build = (id: string): ElkNode => {
    const children = collapsed.has(id)
      ? []
      : (tree.childrenOf.get(id) ?? []).filter((c) => visible.has(c.fm.id));
    const node: ElkNode = { id, layoutOptions: LAYOUT_OPTIONS };
    if (children.length === 0) {
      const snap = tree.byId.get(id);
      const size = snap ? cardSize(snap) : { width: 240, height: 96 };
      node.width = size.width;
      node.height = size.height;
      return node;
    }
    node.children = children.map((child) => build(child.fm.id));
    node.edges = (bySource.get(id) ?? []).map((edge) => ({
      id: edge.id,
      sources: [edge.source],
      targets: [edge.target],
    }));
    return node;
  };

  const top = (tree.childrenOf.get(ROOT) ?? []).filter((c) => visible.has(c.fm.id));
  return {
    id: ROOT,
    layoutOptions: LAYOUT_OPTIONS,
    children: top.map((child) => build(child.fm.id)),
    edges: (bySource.get(ROOT) ?? []).map((edge) => ({
      id: edge.id,
      sources: [edge.source],
      targets: [edge.target],
    })),
  };
}

/**
 * The part of an ELK result we keep. Positions come back relative to the
 * parent — already the storage model — and everything else ELK stamps on the
 * graph (edge routes, its own object bookkeeping) is discarded, which is what
 * makes the persisted output stable run to run.
 */
export function collectPositions(laid: ElkNode): Record<string, XY> {
  const out: Record<string, XY> = {};
  const walk = (node: ElkNode) => {
    for (const child of node.children ?? []) {
      out[child.id] = { x: Math.round(child.x ?? 0), y: Math.round(child.y ?? 0) };
      walk(child);
    }
  };
  walk(laid);
  return out;
}

export interface GapFillInput {
  tree: GraphTree;
  visible: ReadonlySet<string>;
  /** Positions a human placed (or a previous gap-fill committed). */
  stored: ReadonlyMap<string, XY>;
  /** What ELK proposed for the whole tree. */
  auto: ReadonlyMap<string, XY>;
  sizes: ReadonlyMap<string, Size>;
}

/**
 * Auto-layout fills gaps; it never moves a node someone placed. Within a
 * container that already holds placed nodes, the never-placed ones keep ELK's
 * arrangement among themselves and move as one rigid block to sit clear below
 * the placed bounding box — so a new node lands somewhere sensible without
 * disturbing the arrangement around it.
 *
 * Returns positions for the never-placed nodes only.
 */
export function gapFill(input: GapFillInput): Map<string, XY> {
  const { tree, visible, stored, auto, sizes } = input;
  const filled = new Map<string, XY>();
  const parents = [ROOT, ...tree.ordered.map((n) => n.fm.id)];
  for (const parent of parents) {
    const children = (tree.childrenOf.get(parent) ?? []).filter((c) => visible.has(c.fm.id));
    if (children.length === 0) continue;

    const unplaced = children.filter((c) => !stored.has(c.fm.id) && auto.has(c.fm.id));
    if (unplaced.length === 0) continue;
    const placed = children.filter((c) => stored.has(c.fm.id));
    if (placed.length === 0) {
      for (const child of unplaced) filled.set(child.fm.id, auto.get(child.fm.id)!);
      continue;
    }

    const rectsFor = (list: typeof children, from: ReadonlyMap<string, XY>): Rect[] =>
      list.map((child) => {
        const p = from.get(child.fm.id)!;
        const s = sizes.get(child.fm.id) ?? cardSize(child);
        return { x: p.x, y: p.y, width: s.width, height: s.height };
      });

    const placedBounds = boundsOf(rectsFor(placed, stored))!;
    const autoBounds = boundsOf(rectsFor(unplaced, auto))!;
    const dx = placedBounds.x - autoBounds.x;
    const dy = placedBounds.y + placedBounds.height + GAP_FILL_MARGIN - autoBounds.y;
    for (const child of unplaced) {
      const p = auto.get(child.fm.id)!;
      filled.set(child.fm.id, { x: Math.round(p.x + dx), y: Math.round(p.y + dy) });
    }
  }
  return filled;
}
