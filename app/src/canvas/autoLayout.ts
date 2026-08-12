import type { ElkNode } from 'elkjs/lib/elk-api.js';
import { ROOT } from '../data/graph.js';
import { CONTAINER_PADDING, cardSize, type XY } from './geometry.js';
import type { ComposedEdge } from './compose.js';
import type { GraphTree } from './tree.js';

/**
 * The padding ELK is told about must be the padding we actually draw. If the
 * two disagree, ELK sizes every container to a different box than the one on
 * screen and spaces siblings to the wrong outline, so containers overlap by
 * exactly the difference. A test pins them together.
 */
const PADDING = `[top=${CONTAINER_PADDING.top},left=${CONTAINER_PADDING.left},bottom=${CONTAINER_PADDING.bottom},right=${CONTAINER_PADDING.right}]`;

/**
 * Same graph in, same layout out. Nothing stores positions any more, so this is
 * the only thing keeping the picture stable: a layout that wandered between
 * runs would reshuffle the canvas on every reload with nothing to blame.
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
