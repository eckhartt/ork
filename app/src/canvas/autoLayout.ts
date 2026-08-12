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
 * The knobs the benchmark drives both sides of. Everything else about the
 * layout is fixed; these are the ones a measurement decided, and the harness in
 * `bench/` needs to be able to ask for the losing side to keep showing its work.
 */
export interface LayoutTuning {
  /**
   * ELK lays out disconnected components apart and packs them afterwards. It
   * draws tighter, and it is also a churn source: one new edge joining two
   * components repacks the whole canvas. Measured, and it earns its place —
   * see the benchmark.
   */
  separateComponents: boolean;
}

export const DEFAULT_TUNING: LayoutTuning = {
  separateComponents: true,
};

/**
 * Same graph in, same layout out. Nothing stores positions any more, so this is
 * the only thing keeping the picture stable: a layout that wandered between
 * runs would reshuffle the canvas on every reload with nothing to blame.
 *
 * Model order is the other half of that. Determinism alone only promises the
 * same graph lays out the same way twice; it says nothing about a graph that
 * gained a node. `considerModelOrder` makes ELK treat the order we emit as the
 * order it should keep, and because we emit in id order and ids are
 * creation-ordered, a new node sorts last and lands last instead of shuffling
 * its elders. It is the only stability lever left once positions are never
 * stored — ELK's interactive mode wants the previous coordinates back.
 */
function layoutOptions(tuning: LayoutTuning): Record<string, string> {
  return {
    'elk.algorithm': 'layered',
    'elk.direction': 'DOWN',
    'elk.layered.spacing.nodeNodeBetweenLayers': '70',
    'elk.spacing.nodeNode': '48',
    'elk.padding': PADDING,
    'elk.randomSeed': '1',
    'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    'elk.separateConnectedComponents': String(tuning.separateComponents),
  };
}

export interface ElkGraphInput {
  tree: GraphTree;
  visible: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  edges: readonly ComposedEdge[];
  /** Benchmark seam. Production always takes the defaults. */
  tuning?: Partial<LayoutTuning>;
}

/**
 * The ELK mirror of the rendered tree. Only edges whose endpoints are siblings
 * are handed over — ELK places an edge in its endpoints' common container, and
 * making cross-level relations pull on the layout is a separate piece of work
 * (relation-aware layout), deliberately not done here.
 *
 * Children and edges are emitted in id order at every level. That order is what
 * model order preserves, so it has to be a property of this function rather
 * than a habit of the two callers upstream: `buildTree` and `composeEdges` both
 * happen to sort today, and neither knows that layout stability now rests on it.
 */
export function buildElkGraph(input: ElkGraphInput): ElkNode {
  const { tree, visible, collapsed, edges } = input;
  const tuning = { ...DEFAULT_TUNING, ...input.tuning };
  const options = layoutOptions(tuning);

  const byContainer = new Map<string, ComposedEdge[]>();
  for (const edge of edges) {
    const parent = tree.parentOf.get(edge.source);
    if (!parent || parent !== tree.parentOf.get(edge.target)) continue;
    const list = byContainer.get(parent);
    if (list) list.push(edge);
    else byContainer.set(parent, [edge]);
  }
  for (const list of byContainer.values()) list.sort((a, b) => a.id.localeCompare(b.id));

  const childIds = (id: string): string[] =>
    (collapsed.has(id) ? [] : (tree.childrenOf.get(id) ?? []))
      .filter((c) => visible.has(c.fm.id))
      .map((c) => c.fm.id)
      .sort();

  const elkEdges = (id: string) =>
    (byContainer.get(id) ?? []).map((edge) => ({
      id: edge.id,
      sources: [edge.source],
      targets: [edge.target],
    }));

  const build = (id: string): ElkNode => {
    const children = childIds(id);
    const node: ElkNode = { id, layoutOptions: options };
    if (children.length === 0) {
      const snap = tree.byId.get(id);
      const size = snap ? cardSize(snap) : { width: 240, height: 96 };
      node.width = size.width;
      node.height = size.height;
      return node;
    }
    node.children = children.map(build);
    node.edges = elkEdges(id);
    return node;
  };

  return {
    id: ROOT,
    layoutOptions: options,
    children: childIds(ROOT).map(build),
    edges: elkEdges(ROOT),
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
