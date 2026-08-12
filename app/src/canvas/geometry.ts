import type { NodeSnapshot } from '@ork/core/types';
import { facetsOf } from './wayfinder.js';

export interface XY {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends XY, Size {}

/** Card width is fixed (`w-60` on NodeCard); heights are estimated, never measured. */
export const NODE_WIDTH = 240;

/**
 * A container's usable interior starts inside this padding. `top` is the
 * deepest because a nested group hangs its title chip above its own box.
 */
export const CONTAINER_PADDING = { top: 36, right: 20, bottom: 20, left: 20 } as const;

export const CONTAINER_MIN_SIZE: Size = { width: NODE_WIDTH + 40, height: 96 };

/** Type, status and the header's own chips — one row, whatever is in it. */
const CARD_HEADER = 46;
/** `text-sm leading-snug` on a card this wide. */
const TITLE_LINE = 20;
const TITLE_CHARS_PER_LINE = 30;
/** One row of the wrapping badge strip under the title. */
const CHIP_ROW = 24;
/**
 * Chips per row before the strip wraps. The strip is `flex-wrap` in a card
 * ~211px wide inside its padding and border, and the chips run 55–95px, so two
 * always fit and three sometimes do — assuming two is the estimate that rounds
 * up.
 *
 * "Two always fit" used to be an observation about chips whose text this file
 * could see. A config-driven meta chip carries whatever a repo puts in `meta:`,
 * so NodeCard caps one at `max-w-24` (96px) and two capped chips come to 196px
 * — still inside 211. That cap is what keeps this number true, and it is the
 * reason it exists.
 */
const CHIPS_PER_ROW = 2;

/**
 * What a card draws on top of its own content. Filter chrome is not in the
 * snapshot — it is a fact about the current view — so it has to be handed in,
 * and every caller that lays out or sizes a filtered card must hand it in or
 * the estimate silently under-counts.
 */
export interface CardChrome {
  /** Relations whose far end the filter removed: one chip in the badge strip. */
  hiddenRelations?: number;
  /**
   * Meta chips this card's type asked for and this node carries — one each in
   * the same strip. Handed in for the same reason as the count above: which
   * keys get a chip is in the repo's config, not in the snapshot, so nothing
   * here can work it out on its own.
   */
  metaChips?: number;
}

/**
 * Layout has to be deterministic and computable off-screen, so card heights are
 * estimated from content rather than measured. Over-estimating costs whitespace;
 * under-estimating costs overlap, so the estimate rounds up.
 *
 * Two things have to stay true here, and both have been false: the title is
 * rendered in full, so the line count cannot be capped — a capped estimate put
 * a six-line title in a three-line box and the row below it overlapped, because
 * the shortfall outgrew the 48px ELK leaves between siblings. And the badge
 * strip appears for filter chrome as well as for the node's own state, so a
 * card carrying only an "outside this view" chip still has the strip. That one
 * costs containment rather than spacing: a container is sized from these same
 * numbers, so a card estimated short pokes out through the bottom of its group.
 *
 * The card's hidden-descendant chip is deliberately not here. It renders inside
 * the header row rather than under it, so it costs no height.
 */
export function cardSize(snap: NodeSnapshot, chrome: CardChrome = {}): Size {
  const titleLines = Math.max(1, Math.ceil(snap.fm.title.length / TITLE_CHARS_PER_LINE));
  // Derived from the node rather than handed in, unlike everything in `chrome`:
  // "needs a person and could start today" is a fact about the graph, so every
  // caller that has the snapshot already has this — and none of them can forget
  // to pass it.
  const chips =
    (snap.derived.blocked ? 1 : 0) +
    (snap.derived.superseded ? 1 : 0) +
    (snap.fm.bindings?.pr ? 1 : 0) +
    (facetsOf(snap).needsMe ? 1 : 0) +
    (chrome.metaChips ?? 0) +
    ((chrome.hiddenRelations ?? 0) > 0 ? 1 : 0);
  const strip = Math.ceil(chips / CHIPS_PER_ROW) * CHIP_ROW;
  return { width: NODE_WIDTH, height: CARD_HEADER + titleLines * TITLE_LINE + strip };
}

export function boundsOf(rects: Iterable<Rect>): Rect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  if (minX === Infinity) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Grow a rect around its centre to at least this size. Focusing a single leaf
 * card would otherwise zoom until nothing but that card is on screen; focus is
 * a camera move, and a camera that shows no surroundings has lost the plot.
 */
export function expandTo(rect: Rect, minWidth: number, minHeight: number): Rect {
  const width = Math.max(rect.width, minWidth);
  const height = Math.max(rect.height, minHeight);
  return {
    x: rect.x - (width - rect.width) / 2,
    y: rect.y - (height - rect.height) / 2,
    width,
    height,
  };
}
