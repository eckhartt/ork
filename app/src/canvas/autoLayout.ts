import type { ElkNode } from 'elkjs/lib/elk-api.js';
import { ROOT } from '../data/graph.js';
import {
  CONTAINER_PADDING,
  cardSize,
  chipCount,
  containerPaddingFor,
  type XY,
} from './geometry.js';
import type { ComposedEdge } from './compose.js';
import { quotientDependencies } from './quotient.js';
import type { GraphTree } from './tree.js';
import type { MetaChip, NodeFacets } from './wayfinder.js';

/**
 * The padding ELK is told about must be the padding we actually draw. If the
 * two disagree, ELK sizes every container to a different box than the one on
 * screen and spaces siblings to the wrong outline, so containers overlap by
 * exactly the difference. A test pins them together.
 */
function paddingSpec(padding: { top: number; left: number; bottom: number; right: number }): string {
  return `[top=${padding.top},left=${padding.left},bottom=${padding.bottom},right=${padding.right}]`;
}

const PADDING = paddingSpec(CONTAINER_PADDING);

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
  /**
   * Whether relations that cross container boundaries get a say. Off, ELK is
   * handed one bounded problem per container and never sees them; on, it is
   * handed one problem and every relation is in it. The benchmark measures
   * what that costs.
   */
  hierarchical: boolean;
  /**
   * Whether ELK is asked to honour the order we emit. On in production — it is
   * the whole of stage 1 — and a knob only so the benchmark can tell a cost of
   * hierarchy apart from a cost of the two combined.
   */
  modelOrder: boolean;
  /**
   * Whether relations buried inside containers get to order the containers.
   * They are aggregated onto the top-level areas they join and handed to ELK
   * as edges between those areas — see `quotient.ts`. Interiors are laid out
   * exactly as before.
   */
  rollUp: boolean;
}

export const DEFAULT_TUNING: LayoutTuning = {
  separateComponents: true,
  hierarchical: false,
  modelOrder: true,
  rollUp: true,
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
    'elk.layered.considerModelOrder.strategy': tuning.modelOrder ? 'NODES_AND_EDGES' : 'NONE',
    'elk.separateConnectedComponents': String(tuning.separateComponents),
  };
}

/**
 * `hierarchyHandling` is set on the root and nowhere else. Its default is
 * INHERIT, so every container below takes the root's answer — and a root left
 * on INHERIT means SEPARATE_CHILDREN, which is the per-container independent
 * runs we get without it. Setting it at each level as well would say the same
 * thing twice and invite the two copies to disagree.
 */
function rootLayoutOptions(tuning: LayoutTuning): Record<string, string> {
  const options = layoutOptions(tuning);
  if (tuning.hierarchical) options['elk.hierarchyHandling'] = 'INCLUDE_CHILDREN';
  return options;
}

export interface ElkGraphInput {
  tree: GraphTree;
  visible: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  edges: readonly ComposedEdge[];
  /**
   * Relations per node whose far end the filter removed. Those cards draw a
   * chip the engine has to leave room for, and the count is a fact about the
   * current view rather than about the node, so it cannot be read off the
   * snapshot here. Absent means an unfiltered canvas, where no card has one.
   */
  hiddenRelations?: ReadonlyMap<string, number>;
  /**
   * Config-driven meta chips per node, for the same reason and with the same
   * consequence: they sit in the same badge strip, and a card the engine sized
   * short is a card the row beneath it is drawn on top of. Which keys get one is
   * in the repo's config, so this cannot be read off the snapshot here either.
   */
  chips?: ReadonlyMap<string, readonly MetaChip[]>;
  /**
   * Planning facets per node. Only the "needs you" chip costs room, and whether
   * a card draws it is a function of the repo's config now — so, like the two
   * above, it is handed in rather than worked out here.
   */
  facets?: ReadonlyMap<string, NodeFacets>;
  /** Benchmark seam. Production always takes the defaults. */
  tuning?: Partial<LayoutTuning>;
}

/**
 * Which node's edge list an edge belongs in: the lowest common ancestor of its
 * two endpoints. ELK requires that, and it is also the whole mechanism behind
 * relation-aware layout — an edge sitting in the root's list is an edge the
 * root's own layout run has to account for, which is how two nodes in different
 * containers finally pull on each other.
 *
 * Depths are known for every node, and the tree is shallow, so this is a couple
 * of steps up each side rather than anything that needs precomputing.
 */
function lowestCommonAncestor(
  tree: GraphTree,
  depthOf: ReadonlyMap<string, number>,
  a: string,
  b: string,
): string {
  let left = a;
  let right = b;
  let leftDepth = depthOf.get(left) ?? 0;
  let rightDepth = depthOf.get(right) ?? 0;
  while (leftDepth > rightDepth) {
    left = tree.parentOf.get(left) ?? ROOT;
    leftDepth -= 1;
  }
  while (rightDepth > leftDepth) {
    right = tree.parentOf.get(right) ?? ROOT;
    rightDepth -= 1;
  }
  while (left !== right && leftDepth > 0) {
    left = tree.parentOf.get(left) ?? ROOT;
    right = tree.parentOf.get(right) ?? ROOT;
    leftDepth -= 1;
  }
  return left === right ? left : ROOT;
}

/** Distance from ROOT, which is 0. Parents come first, so one pass does it. */
function depths(tree: GraphTree): Map<string, number> {
  const out = new Map<string, number>([[ROOT, 0]]);
  for (const snap of tree.ordered) {
    const parent = tree.parentOf.get(snap.fm.id) ?? ROOT;
    out.set(snap.fm.id, (out.get(parent) ?? 0) + 1);
  }
  return out;
}

/**
 * The ELK mirror of the rendered tree.
 *
 * Where an edge is placed decides whether it counts. ELK lays out each
 * container as its own problem, so an edge handed to a container is an edge
 * that container's layout can act on and an edge handed to nobody is invisible.
 * Hierarchical mode promotes every relation to the lowest common ancestor of
 * its endpoints, which for most cross-container relations is the root — one
 * problem containing every relation, instead of one bounded problem per
 * container containing only the relations that happen to stay inside it.
 *
 * Children and edges are emitted in id order at every level. That order is what
 * model order preserves, so it has to be a property of this function rather
 * than a habit of the two callers upstream: `buildTree` and `composeEdges` both
 * happen to sort today, and neither knows that layout stability now rests on it.
 */
export function buildElkGraph(input: ElkGraphInput): ElkNode {
  const { tree, visible, collapsed, edges, hiddenRelations, chips, facets } = input;
  const tuning = { ...DEFAULT_TUNING, ...input.tuning };
  const options = layoutOptions(tuning);
  const depthOf = tuning.hierarchical ? depths(tree) : null;

  const byContainer = new Map<string, ComposedEdge[]>();
  for (const edge of edges) {
    const parent = tree.parentOf.get(edge.source);
    if (!parent) continue;
    const container = depthOf
      ? lowestCommonAncestor(tree, depthOf, edge.source, edge.target)
      : parent === tree.parentOf.get(edge.target)
        ? parent
        : null;
    if (!container) continue;
    const list = byContainer.get(container);
    if (list) list.push(edge);
    else byContainer.set(container, [edge]);
  }
  for (const list of byContainer.values()) list.sort((a, b) => a.id.localeCompare(b.id));

  const childIds = (id: string): string[] =>
    (collapsed.has(id) ? [] : (tree.childrenOf.get(id) ?? []))
      .filter((c) => visible.has(c.fm.id))
      .map((c) => c.fm.id)
      .sort();

  // Nodes first, edges after. An edge naming a node that was never emitted is
  // not a bad layout, it is an exception out of the worker — and the canvas
  // answers that by logging a warning and never updating a position again, so
  // it must not be reachable by any collapse state.
  const emitted = new Map<string, ElkNode>();
  const build = (id: string): ElkNode => {
    const children = childIds(id);
    const node: ElkNode = { id, layoutOptions: options };
    emitted.set(id, node);
    if (children.length === 0) {
      const snap = tree.byId.get(id);
      const size = snap
        ? cardSize(snap, {
            hiddenRelations: hiddenRelations?.get(id),
            metaChips: chips?.get(id)?.length,
            needsMe: facets?.get(id)?.needsMe,
          })
        : { width: 240, height: 96 };
      node.width = size.width;
      node.height = size.height;
      return node;
    }
    // A container draws a header inside its own top edge, and how tall that
    // header is depends on the title and on how many rows of chips sit under
    // it. Told per container rather than through the shared options, because a
    // padding that is right for the average header is wrong for the loaded
    // ones — and wrong here means ELK placing the first row of children
    // underneath the header.
    const snap = tree.byId.get(id);
    if (snap) {
      const strip = chipCount(snap, {
        hiddenRelations: hiddenRelations?.get(id),
        metaChips: chips?.get(id)?.length,
        needsMe: facets?.get(id)?.needsMe,
      });
      node.layoutOptions = {
        ...options,
        'elk.padding': paddingSpec(containerPaddingFor(snap.fm.title, strip)),
      };
    }
    node.children = children.map(build);
    return node;
  };

  const root: ElkNode = {
    id: ROOT,
    layoutOptions: rootLayoutOptions(tuning),
    children: childIds(ROOT).map(build),
    edges: [],
  };

  for (const [container, list] of byContainer) {
    const holder = container === ROOT ? root : emitted.get(container);
    // A container whose children are hidden is drawn as a card, and a card has
    // no interior to hold anything.
    if (!holder || (holder !== root && !holder.children)) continue;
    for (const edge of list) {
      if (!isDrawn(edge.source, root, emitted) || !isDrawn(edge.target, root, emitted)) continue;
      holder.edges = holder.edges ?? [];
      holder.edges.push({ id: edge.id, sources: [edge.source], targets: [edge.target] });
    }
  }

  // The roll-up, last, so it can see the real edges it must not duplicate. A
  // relation buried two levels inside one area and two levels inside another is
  // invisible to every layout run there is; aggregated onto the pair of areas
  // it joins, it becomes an edge in the run that places them. Fed to the
  // engine, never drawn — the canvas draws the relations that exist.
  if (tuning.rollUp) {
    const already = new Set(root.edges!.map((e) => `${e.sources[0]} ${e.targets[0]}`));
    for (const { from, to } of quotientDependencies(tree, edges, visible)) {
      // Two top-level nodes that relate directly already pull on each other.
      // Saying it twice would pull twice as hard for no reason.
      if (already.has(`${from} ${to}`)) continue;
      root.edges!.push({ id: `area:${from}>${to}`, sources: [from], targets: [to] });
    }
  }
  return root;
}

function isDrawn(id: string, root: ElkNode, emitted: ReadonlyMap<string, ElkNode>): boolean {
  return id === root.id || emitted.has(id);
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
