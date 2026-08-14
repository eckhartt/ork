import type { NodeSnapshot } from '@ork/core/types';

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
 * A container's header, drawn inside its own top edge: a row of type, status
 * and chips, and the title on a line of its own underneath.
 *
 * The header used to hang *above* the box as a single flex row, and that is how
 * a node that gained children came to lose its title. `truncate` gives a flex
 * item `min-width: 0`, so the title was the one thing in that row that could
 * shrink, and every badge and chip beside it took its width first. Measured on
 * the rendered DOM: a container carrying a status badge, two meta chips and an
 * "outside this view" chip drew its title 0px wide, and the strip's last chip
 * painted 126px past the box's right border.
 *
 * Inside the box the header is bounded by the one thing that cannot be
 * overrun — the box itself — and the title gets a line nothing competes for.
 * The cost is vertical, and it is the whole reason the two constants below are
 * derived rather than written down twice: what the header draws, the top
 * padding has to reserve, or ELK lays the first row of children out underneath
 * it.
 */

/** `text-sm leading-snug` — the line a leaf card draws its own title on. */
const CONTAINER_TITLE_LINE = 20;

/**
 * Characters per title line, at the *narrowest* a container is ever drawn.
 *
 * The narrowest is `CONTAINER_MIN_SIZE.width`, whose header interior is 258px —
 * about 35 characters of `text-sm`. Thirty is the deliberate under-count: a
 * wider container fits more per line, never fewer, so rounding the estimate
 * down here can only ever reserve a second line for a title that turned out to
 * need one line. That is the safe direction. The unsafe one draws a header
 * taller than the padding that was reserved for it.
 */
const CONTAINER_TITLE_CHARS = 30;

/**
 * The title stops at two lines, and `line-clamp-2` is what stops it — an
 * allowance of ~70 characters at the narrowest, more in any real container.
 * Past that the header would cost more vertical space than the children it is
 * labelling, and every ancestor pays it again.
 */
const CONTAINER_TITLE_MAX_LINES = 2;

/**
 * Everything in the header that is neither the title nor the chip strip: the
 * header's own padding, the identity row of type and status, and the gap under
 * it.
 */
const CONTAINER_HEADER_CHROME = 32;

/** One row of the container's wrapping chip strip, and the gap above the strip. */
const CONTAINER_CHIP_ROW = 20;
const CONTAINER_CHIP_GAP = 2;

/** Between the bottom of the header and the top of the first child. */
const CONTAINER_HEADER_GAP = 8;

/** How many lines `GroupCard` draws the title on, and reserves room for. */
export function containerTitleLines(title: string): number {
  return Math.min(
    CONTAINER_TITLE_MAX_LINES,
    Math.max(1, Math.ceil(title.length / CONTAINER_TITLE_CHARS)),
  );
}

/**
 * The drawn height of a container's header. The single source of truth: the
 * card sets its header to exactly this, and `containerPaddingFor` reserves
 * exactly this. Two constants that had to agree would be two constants that
 * eventually did not.
 *
 * It varies with the chips as well as with the title now. The strip used to be
 * one clipped row, which is what put "claimed cl…" at the box edge; it wraps
 * within the same two-row budget a card's strip has, and a header that wraps to
 * a second row is a header ELK has to be told about — hence the count, all the
 * way through `containerPaddingFor` and into the per-container padding.
 */
export function containerHeaderHeight(title: string, chips = 0): number {
  const rows = chipLayout(chips).rows;
  const strip = rows === 0 ? 0 : CONTAINER_CHIP_GAP + rows * CONTAINER_CHIP_ROW;
  return CONTAINER_HEADER_CHROME + containerTitleLines(title) * CONTAINER_TITLE_LINE + strip;
}

/**
 * A container's usable interior starts inside this padding. `top` covers the
 * header a container with a one-line title draws; a container whose title takes
 * two gets the deeper padding from `containerPaddingFor` instead, and ELK is
 * told per container which one it is.
 */
export const CONTAINER_PADDING = {
  top: CONTAINER_HEADER_CHROME + CONTAINER_TITLE_LINE + CONTAINER_HEADER_GAP,
  right: 20,
  bottom: 20,
  left: 20,
} as const;

/** The padding ELK must be told for one container, given the header it draws. */
export function containerPaddingFor(
  title: string,
  chips = 0,
): { top: number; right: number; bottom: number; left: number } {
  return { ...CONTAINER_PADDING, top: containerHeaderHeight(title, chips) + CONTAINER_HEADER_GAP };
}

export const CONTAINER_MIN_SIZE: Size = { width: NODE_WIDTH + 40, height: 96 };

/** Type, status and the header's own chips — one row, whatever is in it. */
const CARD_HEADER = 46;
/** `text-sm leading-snug` on a card this wide. */
const TITLE_LINE = 20;
const TITLE_CHARS_PER_LINE = 30;
/** One row of the wrapping badge strip under the title. */
const CHIP_ROW = 24;
/**
 * The widest a meta chip may draw. A config-driven chip carries whatever a repo
 * puts in `meta:`, and one wide enough to push a two-chip row onto three is a
 * card drawn taller than the box measured for it — so the card caps it here.
 *
 * Exported because `CHIPS_PER_ROW` is derived from it, and the two used to be
 * joined only by a comment: this file said "96px", the card said `max-w-24`,
 * and nothing checked. `chipsFitOneRow` below is that check.
 */
export const CHIP_MAX_WIDTH = 96;

/** `gap-1` between chips in the strip. */
const CHIP_GAP = 4;

/**
 * A card's interior: `w-60` less `px-3` on both sides, the right border, and
 * the left accent bar at its widest (5px, on a frontier card). The narrowest
 * interior any card has, which is the one the chip arithmetic has to hold in.
 */
const CARD_INTERIOR = NODE_WIDTH - 12 - 12 - 5 - 1;

/**
 * Chips per row before the strip wraps. The strip is `flex-wrap`, and the
 * chips run 55–96px, so two always fit and three sometimes do — assuming two is
 * the estimate that rounds up, which is the safe direction: a third chip that
 * did fit costs a row of whitespace, where a second one that did not would cost
 * an overlap.
 *
 * Two *always* fitting is the half that must be true rather than generous, and
 * it is true because of the cap above. `chipsFitOneRow` pins it.
 */
const CHIPS_PER_ROW = 2;

/**
 * Whether `CHIPS_PER_ROW` chips, each as wide as the cap allows, still fit on
 * one row of a card. The premise the strip estimate rests on: if this is ever
 * false, a two-chip card draws two rows where the estimate left one.
 *
 * A container's header interior is wider than a card's (258px at the narrowest
 * container there is), so a number that holds here holds there — which is why
 * both strips share the one `CHIPS_PER_ROW`.
 */
export function chipsFitOneRow(count: number): boolean {
  return count * CHIP_MAX_WIDTH + (count - 1) * CHIP_GAP <= CARD_INTERIOR;
}

/**
 * The most rows of chips any strip draws. Past this the strip would be taller
 * than the card it labels, and on a container it would push the children down
 * by more than the header is worth.
 */
export const CHIP_ROWS_MAX = 2;

/** What a strip does with the chips it was given. */
export interface ChipLayout {
  /** How many are drawn, in order — the first `shown` of them. */
  shown: number;
  /** How many are not. Zero draws no overflow chip; more than zero draws `+n`. */
  overflow: number;
  /** Rows the strip occupies, which is what the estimate reserves. */
  rows: number;
}

/**
 * How a strip of `count` chips lays out inside its two-row budget.
 *
 * The rule this encodes is honesty about what is not shown. Clipping the strip
 * at the box edge was the state the field test rejected — a chip cut to
 * "claimed cl…" hides the value *and* the fact that there is more behind it.
 * So the strip never runs past its budget, and when the budget cannot hold
 * everything the last position goes to a `+n` chip that says how much is
 * missing. It is the same language as "3/12" on a status badge and "⇢ n
 * outside" on a filtered relation: the canvas is allowed to draw less than
 * there is, and is not allowed to imply that less is all there is.
 *
 * One function for both sides, as always here: the card slices its chips by
 * `shown` and the estimate reserves `rows`, so what is drawn is what was
 * counted. Which chips fall off is decided by the order they are drawn in —
 * the node's own state first, then the repo's configured chips, then the
 * filter's chrome — so the first thing to go is the least about the node.
 */
export function chipLayout(count: number): ChipLayout {
  if (count <= 0) return { shown: 0, overflow: 0, rows: 0 };
  const budget = CHIPS_PER_ROW * CHIP_ROWS_MAX;
  if (count <= budget) {
    return { shown: count, overflow: 0, rows: Math.ceil(count / CHIPS_PER_ROW) };
  }
  // The overflow chip occupies a position itself, so it displaces one more.
  const shown = budget - 1;
  return { shown, overflow: count - shown, rows: CHIP_ROWS_MAX };
}

/**
 * How many chips a strip carries.
 *
 * Split out of `cardSize` because the container header has a strip of its own
 * now, and because ELK has to know the count before anything is drawn.
 *
 * There is one count because there is one strip. A container header used to
 * draw the node's state and its configured keys but not its supersession or its
 * PR binding — a leftover from when the header was a single cramped row with
 * nothing to spare. A node that is superseded is superseded whether or not
 * something is filed under it, and dropping the fact for exactly the nodes that
 * gained children is the same dishonesty as a chip clipped in half. The
 * overflow budget pays for the room, and drawing order keeps state chips ahead
 * of configured ones, so supersession never falls into the `+n`.
 *
 * Not a parameter, deliberately. A flag both callers had to keep passing the
 * same value to is a flag they would eventually disagree about; with no flag
 * the two strips cannot drift apart at all.
 */
export function chipCount(snap: NodeSnapshot, chrome: CardChrome = {}): number {
  return (
    (chrome.needsMe ? 1 : 0) +
    (snap.derived.blocked ? 1 : 0) +
    (snap.derived.superseded ? 1 : 0) +
    (snap.fm.bindings?.pr ? 1 : 0) +
    (chrome.metaChips ?? 0) +
    ((chrome.hiddenRelations ?? 0) > 0 ? 1 : 0)
  );
}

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
  /**
   * Whether this card draws the "needs you" chip. Handed in since takeability
   * became a function of the config: which types are actionable and which
   * status names mean `todo` are declared in `config.yml`, so this file cannot
   * derive it from a snapshot any more — and a caller that forgets it sizes the
   * card one row short. `compose.ts` reads it off the composed facets, which is
   * the same object the card draws from.
   */
  needsMe?: boolean;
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
 *
 * The strip is bounded now, where it used to grow a row per pair of chips: past
 * two rows the card degrades to a `+n` chip rather than getting taller, so a
 * node the repo gave six chips to is the same height as one it gave four.
 */
export function cardSize(snap: NodeSnapshot, chrome: CardChrome = {}): Size {
  const titleLines = Math.max(1, Math.ceil(snap.fm.title.length / TITLE_CHARS_PER_LINE));
  // The count comes off the node as well as out of `chrome`: "needs a person
  // and could start today" is a fact about the graph, so every caller that has
  // the snapshot already has it — and none of them can forget to pass it.
  const strip = chipLayout(chipCount(snap, chrome)).rows * CHIP_ROW;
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
