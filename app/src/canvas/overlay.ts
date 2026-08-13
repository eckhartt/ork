import type { Edge } from '@xyflow/react';
import type { ComposedEdge } from './compose.js';
import type { TreeEdge } from './treeLayout.js';

/**
 * What the canvas draws relations as, and — in tree mode — what happens to the
 * drawing when someone asks about one card.
 *
 * Pure, and separate from the canvas, because the interesting half is a set
 * membership question that a rendered component makes very hard to ask: which
 * cards are lit, which edges came up, and which of them were lifted above the
 * cards. All three are tested here as data.
 */

// Static edge styling only — the spike's second finding: dash-offset
// animation repaints the world in WKWebView. Relation kinds are colors.
export const EDGE_STYLE: Record<string, { stroke: string; strokeWidth: number; dash?: string }> = {
  relates: { stroke: 'oklch(0.5 0.02 260)', strokeWidth: 1 },
  implements: { stroke: 'oklch(0.65 0.14 250)', strokeWidth: 1.5 },
  supersedes: { stroke: 'oklch(0.62 0.15 320)', strokeWidth: 1.5, dash: '6 3' },
  blocks: { stroke: 'oklch(0.6 0.19 25)', strokeWidth: 2 },
};

/**
 * A relation that ends inside something collapsed: same colour, dashed, counted.
 *
 * Denser than it looks like it needs to be, on purpose. The anchor sits exactly
 * on the node outline — measured, not assumed — but a dash pattern can put its
 * gap at the very end of the path, and a 5px gap zoomed 4x reads as an edge
 * stopping 20px short in mid-air. More on than off keeps the ending legible.
 */
export const LIFTED_DASH = '4 3';

/**
 * The tree skeleton: containment, drawn as a line.
 *
 * Ink rather than one of the kind colours above, because it is not a relation
 * and must not be read as one. It is also the one thing on a tree canvas that
 * never changes strength — the relations move around it.
 */
export const TREE_EDGE_STYLE = { stroke: 'oklch(0.5 0.015 260)', strokeWidth: 1.5 } as const;

/**
 * How much of a relation is left when nothing is asking about it.
 *
 * Tree mode draws every relation all the time, which is the honest thing to do
 * and would be unreadable at full strength: on a real map the relations
 * outnumber the tree edges and cross it everywhere. Muted, they read as texture
 * — you can see that this part of the map is tangled and that part is not —
 * and the node under the pointer brings its own back to full.
 */
export const RELATION_MUTED = 0.22;

/**
 * How much of a card is left when the spotlight is on something else.
 *
 * Chosen to keep a title *barely* legible rather than to erase it: the point of
 * the spotlight is to answer "what does this one touch" without throwing away
 * the reader's sense of where they are on the map. A faded card still has a
 * shape, a colour and a readable-if-you-look title, so the answer arrives
 * without the surroundings having to be rebuilt from memory afterwards.
 */
export const SPOTLIGHT_DIM = 0.25;

/**
 * Where a lit relation is drawn: above every card.
 *
 * xyflow renders edges under nodes, which is right at rest and wrong the moment
 * a card is faded — a relation the reader asked to see would be clipped behind
 * the very cards the spotlight just pushed into the background. Above 1000
 * because that is `SELECTED_NODE_Z`: a selected card is lifted to 1000, and
 * hovering a *different* card must still draw its relations over that one.
 *
 * Only ever set on a lit relation. At rest every edge is back under the cards,
 * which is where the nested drawing keeps all of them, always.
 */
export const SPOTLIGHT_EDGE_Z = 1001;

/**
 * The cards the spotlight leaves lit: the one being asked about, and every card
 * one of its relations reaches.
 *
 * Null means nothing is being asked about, which is the resting state and the
 * only state nested mode ever has — and null is not the same as an empty set. A
 * card with no relations at all lights exactly itself and fades the rest; that
 * is a true answer ("this one touches nothing") and an empty set would be the
 * false one.
 */
export function spotlightOf(
  edges: readonly ComposedEdge[],
  emphasised: string | null,
): ReadonlySet<string> | null {
  if (emphasised === null) return null;
  const lit = new Set<string>([emphasised]);
  for (const edge of edges) {
    if (edge.source === emphasised) lit.add(edge.target);
    else if (edge.target === emphasised) lit.add(edge.source);
  }
  return lit;
}

export interface OverlayInput {
  /** Containment, as lines. Empty in nested mode, where the boxes say it. */
  structure: readonly TreeEdge[];
  edges: readonly ComposedEdge[];
  /** The relation a popover is currently standing over, drawn thicker. */
  pickedEdge: string | null;
  /** Tree mode: relations are an overlay, and rest muted beneath the cards. */
  overlay: boolean;
  /** The card being pointed at or selected. Always null when `overlay` is off. */
  emphasised: string | null;
}

/**
 * Every edge the canvas hands xyflow, in paint order.
 *
 * Structure first, so the relations drawn after it land on top of it. A lit
 * relation goes further still — above the cards — and takes its kind label with
 * it; see `SPOTLIGHT_EDGE_Z`.
 */
export function flowEdgesOf(input: OverlayInput): Edge[] {
  const { structure, edges, pickedEdge, overlay, emphasised } = input;
  const out: Edge[] = structure.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'floating' as const,
    style: TREE_EDGE_STYLE,
  }));
  for (const edge of edges) {
    const style = EDGE_STYLE[edge.kind] ?? EDGE_STYLE.relates!;
    const picked = edge.id === pickedEdge;
    // Always full strength in nested mode. In tree mode, only for the relations
    // of whatever is being pointed at or is selected — with nothing chosen, the
    // whole overlay rests muted.
    const strong = !overlay || edge.source === emphasised || edge.target === emphasised;
    // Lifting is the overlay's business alone. Nested mode keeps every edge
    // under the cards, exactly as it always has.
    const lifted = strong && overlay;
    out.push({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'floating' as const,
      // The label goes with the strength. A kind name over every relation on a
      // muted overlay is a second drawing competing with the first, and the
      // colour already says which kind it is.
      data: strong
        ? { label: edge.count > 1 ? `${edge.kind} ×${edge.count}` : edge.kind, ...(lifted ? { elevated: true } : {}) }
        : {},
      ...(lifted ? { zIndex: SPOTLIGHT_EDGE_Z } : {}),
      style: {
        stroke: style.stroke,
        strokeWidth: picked ? style.strokeWidth + 2 : style.strokeWidth,
        strokeDasharray: edge.lifted ? LIFTED_DASH : style.dash,
        ...(strong ? {} : { opacity: RELATION_MUTED }),
      },
    });
  }
  return out;
}
