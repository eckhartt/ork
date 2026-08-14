import type { ElkNode } from 'elkjs/lib/elk-api.js';
import { ROOT } from '../data/graph.js';
import { cardSize } from './geometry.js';
import type { GraphTree } from './tree.js';
import type { MetaChip, NodeFacets } from './wayfinder.js';
import type { TreeDirection } from './viewMode.js';

/**
 * Containment as a drawing of edges rather than a drawing of boxes.
 *
 * The whole of tree mode is here and it is deliberately small: one flat layered
 * graph, whose nodes are every card on screen and whose edges are the
 * parent/child pairs between them. Nothing nests, so there are no container
 * boxes to size, no padding to keep in step with a header, and no containment
 * invariant to hold — the three things nested layout spends most of its
 * complexity on simply do not arise. `autoLayout.ts` keeps all of it for nested
 * mode; none of it is reached from here.
 *
 * Relations are not in this file at all. They are drawn over the result and
 * never handed to the engine: a layout that let "blocks" pull on placement
 * produces positions that are half containment and half dependency, which is
 * the false-proximity trap the relation-layout research documented and the
 * frozen decision rejected. What is fed in here is `fm.parent` and nothing else.
 */

/**
 * A parent/child pair, in the shape both ELK and xyflow want.
 *
 * These are structure, not relations. They carry no kind, they are not in the
 * document, and no `edgeTypes:` config can produce or suppress one — which is
 * why building them keeps layout as edge-kind-blind as it has always been. The
 * rule that matters is about *relation kinds* reaching the engine; the tree
 * these edges spell out is the same containment ELK was already laying out
 * when it was drawing boxes.
 */
export interface TreeEdge {
  id: string;
  /** The parent. Edges run parent → child, which is what makes depth a layer. */
  source: string;
  target: string;
}

/**
 * The structure edges among what is on screen.
 *
 * Only nodes that render get one, and `visible` has already resolved collapse:
 * a collapsed node is visible and its descendants are not, so the subtree under
 * it loses its cards and its edges together, with nothing here having to know
 * that collapse exists.
 *
 * Emitted in id order, and sorted again at the end, because model order is what
 * keeps the picture still between edits and model order is exactly the order
 * this function emits in. `tree.ordered` is already sorted within each level;
 * the final sort is what makes that a property of this function rather than a
 * habit of its caller.
 */
export function treeEdgesOf(tree: GraphTree, visible: ReadonlySet<string>): TreeEdge[] {
  const out: TreeEdge[] = [];
  for (const snap of tree.ordered) {
    const id = snap.fm.id;
    if (!visible.has(id)) continue;
    const parent = tree.parentOf.get(id) ?? ROOT;
    // A top-level node has no edge to draw: ROOT is a sentinel, not a card.
    if (parent === ROOT || !visible.has(parent)) continue;
    out.push({ id: `tree:${parent}>${id}`, source: parent, target: id });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The knobs that are still knobs in tree mode. Hierarchy and the roll-up are
 * both about containers, and there are none here, so the two that survive are
 * the two the benchmark drives.
 */
export interface TreeTuning {
  /** See `autoLayout.ts` — same lever, same reason, and on for the same reason. */
  modelOrder: boolean;
  separateComponents: boolean;
}

export const DEFAULT_TREE_TUNING: TreeTuning = {
  modelOrder: true,
  separateComponents: true,
};

/** Between one generation and the next, along the direction of growth. */
const LAYER_SPACING = 70;

/** Between siblings, across it. The same gap nested mode puts between cards. */
const SIBLING_SPACING = 48;

/**
 * Between one top-level tree and the next.
 *
 * Wider than the sibling gap, and that ordering is the point rather than the
 * number. Every top-level node is its own connected component here — nothing
 * joins two trees, because relations are not in this graph — so without this,
 * ELK's default packing puts unrelated trees 20px apart while siblings of one
 * parent sit 48px apart, and the drawing says the opposite of what is true.
 * Nested mode never had the problem: its top-level components are containers
 * with a border around them, which does the separating.
 */
const COMPONENT_SPACING = 80;

function layoutOptions(direction: TreeDirection, tuning: TreeTuning): Record<string, string> {
  return {
    'elk.algorithm': 'layered',
    'elk.direction': direction,
    'elk.layered.spacing.nodeNodeBetweenLayers': String(LAYER_SPACING),
    'elk.spacing.nodeNode': String(SIBLING_SPACING),
    'elk.spacing.componentComponent': String(COMPONENT_SPACING),
    'elk.randomSeed': '1',
    // The same stability lever as nested mode, for the same reason: positions
    // are never stored, so the order we emit in is the only thing standing
    // between a new node and a reshuffled canvas. Ids are creation-ordered, so
    // a new sibling sorts last and lands last.
    'elk.layered.considerModelOrder.strategy': tuning.modelOrder ? 'NODES_AND_EDGES' : 'NONE',
    'elk.separateConnectedComponents': String(tuning.separateComponents),
  };
}

export interface TreeGraphInput {
  tree: GraphTree;
  visible: ReadonlySet<string>;
  direction: TreeDirection;
  /** Relations the filter took the far end of: one more chip to leave room for. */
  hiddenRelations?: ReadonlyMap<string, number>;
  /** The repo's configured `meta:` chips, per node — same reason. */
  chips?: ReadonlyMap<string, readonly MetaChip[]>;
  /** Planning facets, per node: the "needs you" chip is another row to leave
   *  room for, and takeability is the config's answer rather than one this
   *  file could work out. */
  facets?: ReadonlyMap<string, NodeFacets>;
  /** Benchmark seam. Production always takes the defaults. */
  tuning?: Partial<TreeTuning>;
}

/**
 * The flat ELK mirror of a tree-mode canvas.
 *
 * Every visible node is a child of the root and every node is a leaf card, so
 * there is one size rule and it is `cardSize` — the same function the card is
 * drawn from, taking the same chrome. A parent in this mode is not a container
 * that has to be measured from what it holds; it is a card like any other, with
 * edges coming out of it.
 *
 * Emission is sorted at both levels for the reason the options above give.
 */
export function buildTreeElkGraph(input: TreeGraphInput): ElkNode {
  const { tree, visible, direction, hiddenRelations, chips, facets } = input;
  const tuning = { ...DEFAULT_TREE_TUNING, ...input.tuning };
  const options = layoutOptions(direction, tuning);

  const ids = [...visible].filter((id) => tree.byId.has(id)).sort();
  const children: ElkNode[] = ids.map((id) => {
    const size = cardSize(tree.byId.get(id)!, {
      hiddenRelations: hiddenRelations?.get(id),
      metaChips: chips?.get(id)?.length,
      needsMe: facets?.get(id)?.needsMe,
    });
    return { id, width: size.width, height: size.height, layoutOptions: options };
  });

  const emitted = new Set(ids);
  return {
    id: ROOT,
    layoutOptions: options,
    children,
    // `treeEdgesOf` only ever names visible nodes, and `children` is the visible
    // set — but an edge naming a node that was never emitted comes back out of
    // the worker as an exception rather than a bad layout, and the canvas
    // answers an exception by never moving a card again. Cheap to make
    // unreachable rather than merely unlikely.
    edges: treeEdgesOf(tree, visible)
      .filter((edge) => emitted.has(edge.source) && emitted.has(edge.target))
      .map((edge) => ({ id: edge.id, sources: [edge.source], targets: [edge.target] })),
  };
}
