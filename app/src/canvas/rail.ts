import { ROOT, shortId } from '../data/graph.js';
import {
  matchNodes,
  sameFilter,
  type FilterState,
  type NeighbourhoodHops,
} from './filter.js';
import type { RailMode } from './railPrefs.js';
import { subtreeIds, type GraphTree } from './tree.js';
import type { NodeFacets } from './wayfinder.js';

/**
 * The filter rail's arithmetic: everything the rail decides that is not
 * drawing. Pure functions over `FilterState`, so the applied cluster, the
 * collapse threshold and the counts are all testable without a DOM — and so
 * the cluster can only ever be a projection of the filter state, never a
 * second stored list drifting beside it.
 */

// ── geometry ─────────────────────────────────────────────────────────────

/** The rail's two widths. The strip is the rail, collapsed — not a new surface. */
export const RAIL_WIDTH = 216;
export const STRIP_WIDTH = 52;

/**
 * The collapse thresholds, measured against the CANVAS REGION's width — the
 * split pane narrows that region when the panel opens, and the rail must
 * answer to the space the canvas actually has, not to the window.
 *
 * Two numbers rather than one because collapsing hands the region the
 * difference between the rail's widths (164px): a single threshold would
 * collapse, widen the region past itself, expand, and oscillate. The gap
 * between the two is wider than what collapsing reclaims, so no width can
 * flap — `rail.test.ts` proves it for every width.
 *
 * Calibrated against the design's 640px narrow frame: a 640px window with the
 * wide rail leaves a 424px region, which is below the collapse line.
 */
export const COLLAPSE_BELOW = 440;
export const EXPAND_ABOVE = 620;

/**
 * Whether the rail should be the strip, given the region's width and what the
 * rail currently is. A transition function rather than a predicate because
 * the honest answer depends on where you are: the region is measured beside
 * whichever rail is showing.
 */
export function railCollapsedNext(regionWidth: number, collapsed: boolean): boolean {
  return collapsed ? regionWidth < EXPAND_ABOVE : regionWidth < COLLAPSE_BELOW;
}

/**
 * Whether the rail is its strip: the manual mode composed AROUND the
 * hysteresis rather than instead of it.
 *
 * `collapsed` pins; `auto` defers to whatever the widths above worked out, to
 * the letter — so today's behaviour is not re-derived here, it is passed
 * through. That is the whole of the manual toggle's arithmetic, and keeping it
 * one `||` is what lets `railCollapsedNext` stay the single, pure account of
 * how width decides.
 *
 * The page feeds this answer back into `railCollapsedNext` as "what the rail
 * currently is", which is the honest reading: the region really is measured
 * beside whichever shape is on screen. That is also what keeps unpinning from
 * flickering — the auto state always holds a legal transition from the shape
 * the reader is actually looking at, so letting go of the pin lands on it.
 */
export function railIsStrip(mode: RailMode, autoCollapsed: boolean): boolean {
  return mode === 'collapsed' || autoCollapsed;
}

// ── the count anchor ─────────────────────────────────────────────────────

export interface CountAnchor {
  /** Nodes on the canvas — the big number. */
  shown: number;
  /** Nodes there are, filters or not. */
  total: number;
  /** The second line, always shown — equal numbers still show both. */
  sub: string;
  /** True when a narrowing left nothing: the number goes danger-coloured. */
  missing: boolean;
}

export function countAnchor(shown: number, total: number, narrowed: boolean): CountAnchor {
  return {
    shown,
    total,
    sub: `of ${total} node${total === 1 ? '' : 's'}`,
    missing: narrowed && shown === 0,
  };
}

// ── the applied cluster ──────────────────────────────────────────────────

export type AppliedChipKind =
  | 'frontier'
  | 'needsMe'
  | 'touched'
  | 'hideArchived'
  | 'hideType'
  | 'status'
  | 'type'
  | 'search'
  | 'neighbourhood'
  | 'focus';

export interface AppliedChip {
  kind: AppliedChipKind;
  /** Unique across the cluster: the React key and the dismiss route. */
  key: string;
  /** A muted lead-in — the focus and neighbourhood chips have one. */
  prefix?: string;
  label: string;
  /**
   * Draw the label muted: it is an identifier standing in for a name, not a
   * name. Only the anchor chip sets it, and only when the graph has no title
   * to give — see `appliedChips`.
   */
  muted?: boolean;
  /** For `hideType`: which type this chip re-reveals when dismissed. */
  value?: string;
}

/**
 * What a facet's trigger and chip say: `status: any`, `status: <the one name>`,
 * or `status: <how many>`. The one place the selection is summarised, so the
 * trigger and the chip cannot phrase it differently.
 */
export function facetLabel(name: string, selected: ReadonlySet<string>): string {
  if (selected.size === 0) return `${name}: any`;
  if (selected.size === 1) return `${name}: ${[...selected][0]}`;
  return `${name}: ${selected.size}`;
}

/**
 * The applied cluster, derived. A projection of the filter state and nothing
 * else — the pre-engaged defaults appear too, because they genuinely drop
 * nodes and the cluster is the single truth for what is filtering the graph.
 * Dismissing a pre-engaged chip is the one-click reveal.
 *
 * The focus chip renders only here and only when something is focused;
 * `focusTitle` is the canvas saying so. It comes last, as the design draws it.
 *
 * `anchorTitle` is the same arrangement for the neighbourhood: the state holds
 * an id and only the canvas has the graph to name it in, so the canvas passes
 * the title down the way it passes the focus's. Both default to null so a
 * caller with no graph to hand — every test of the arithmetic below — can
 * still ask what a filter state projects to.
 */
export function appliedChips(
  state: FilterState,
  focusTitle: string | null,
  anchorTitle: string | null = null,
): AppliedChip[] {
  const chips: AppliedChip[] = [];
  if (state.hideArchived) {
    chips.push({ kind: 'hideArchived', key: 'hide-archived', label: 'hide archived' });
  }
  // Sorted so the same state always reads the same, like `writeVisibility`.
  for (const type of [...state.hiddenTypes].sort()) {
    chips.push({ kind: 'hideType', key: `hide-${type}`, value: type, label: `hide ${type}` });
  }
  if (state.frontier) chips.push({ kind: 'frontier', key: 'frontier', label: 'frontier' });
  if (state.needsMe) chips.push({ kind: 'needsMe', key: 'needs-you', label: 'needs you' });
  if (state.touchedWithin !== null) {
    chips.push({
      kind: 'touched',
      key: 'touched',
      label: `touched: ${state.touchedWithin}d`,
    });
  }
  if (state.statuses.size > 0) {
    chips.push({ kind: 'status', key: 'status', label: facetLabel('status', state.statuses) });
  }
  if (state.types.size > 0) {
    chips.push({ kind: 'type', key: 'type', label: facetLabel('type', state.types) });
  }
  if (state.text.trim().length > 0) {
    chips.push({ kind: 'search', key: 'search', label: `search: “${state.text.trim()}”` });
  }
  // Before the focus chip and after every other narrowing, because that is
  // what it is: an axis of `tab.filter`, composed as an intersection with the
  // rest (`01m12qxf1r` §4). Focus stays last — it is canvas state rather than
  // a filter, and it keeps its own dismiss.
  //
  // Driven by the STATE, never by the title. An anchor whose node has gone —
  // deleted, or pulled out from under the reader by a sync — still filters the
  // canvas, hard: N1's walk keeps nothing, so the count reads `0 of 311`. A
  // chip that hid itself for want of a title would leave that reader an empty
  // canvas and no way back. The short id stands in, muted, so the chip reads as
  // an identifier doing a name's job rather than as a node called `01m12qxf`.
  //
  // The tab strip's row-ambiguity rule does not transfer: it asks whether
  // ANOTHER tab in the row shares this title, and there is only ever one anchor.
  if (state.neighbourhood) {
    const { anchor } = state.neighbourhood;
    chips.push({
      kind: 'neighbourhood',
      key: 'neighbourhood',
      prefix: 'near',
      label: anchorTitle ?? shortId(anchor),
      muted: anchorTitle === null,
    });
  }
  if (focusTitle !== null) {
    chips.push({ kind: 'focus', key: 'focus', prefix: 'focused', label: focusTitle });
  }
  return chips;
}

/**
 * What dismissing a chip does to the filter: exactly the one narrowing goes,
 * nothing else moves. The focus chip clears the root — `applyFilter` turns
 * that back into "subtree mode off", so unfocusing rides the same path as
 * every other dismiss.
 */
export function dismissChip(state: FilterState, chip: AppliedChip): FilterState {
  switch (chip.kind) {
    case 'frontier':
      return { ...state, frontier: false };
    case 'needsMe':
      return { ...state, needsMe: false };
    case 'touched':
      return { ...state, touchedWithin: null };
    case 'hideArchived':
      return { ...state, hideArchived: false };
    case 'hideType': {
      const hiddenTypes = new Set(state.hiddenTypes);
      if (chip.value !== undefined) hiddenTypes.delete(chip.value);
      return { ...state, hiddenTypes };
    }
    case 'status':
      return { ...state, statuses: new Set() };
    case 'type':
      return { ...state, types: new Set() };
    case 'search':
      return { ...state, text: '' };
    // The × on the anchor chip, and the whole of clearing an anchor: the axis
    // goes to null, which is off. Here rather than only in the rail's markup
    // so `clear all` and the chip cannot come to disagree — `hasPredicates`
    // has counted this axis since N1, so the moment an anchor is set the
    // cluster offers a clear, and until now nothing drew the chip that clear
    // was about.
    case 'neighbourhood':
      return { ...state, neighbourhood: null };
    case 'focus':
      return { ...state, root: ROOT };
  }
}

/**
 * The stepper: the same anchor, a different reach.
 *
 * A transition rather than an inline spread at the button, for the reason the
 * dismisses above are: the rail's arithmetic is testable by calling it, and
 * "the anchor survives a step" is the claim worth pinning. Without an anchor
 * there is nothing to be near, so a step is a no-op — the stepper does not
 * draw then, and this says the same thing rather than inventing an anchor.
 *
 * It does not arm the filter edit. Nothing in this file does: `applyFilter`
 * arms once, at the rail's single entry, because every path out of the rail is
 * a filter gesture.
 */
export function setHops(state: FilterState, hops: NeighbourhoodHops): FilterState {
  if (!state.neighbourhood) return state;
  return { ...state, neighbourhood: { ...state.neighbourhood, hops } };
}

/**
 * What `clear all` returns to: the RESTING state — every narrowing the user
 * made goes, and the repo's pre-engaged defaults come back. "Resets every
 * filter" means *your* filters; a clear that silently stripped the config's
 * hidden-by-default types would be a reveal nobody asked for. Focus survives:
 * it is canvas state, not a filter, and it keeps its own dismiss.
 */
export function clearAllFilters(state: FilterState, resting: FilterState): FilterState {
  return { ...resting, root: state.root };
}

/**
 * Whether `clear all` has anything to do: the state differs from resting in
 * something other than focus. At rest — pre-engaged chips showing, nothing
 * narrowed — the cluster offers no clear, exactly like today's bar.
 */
export function anythingToClear(state: FilterState, resting: FilterState): boolean {
  return !sameFilter(state, clearAllFilters(state, resting));
}

/** Chips the horizontal strip shows in full before folding into `+n more`. */
export const STRIP_CHIP_LIMIT = 3;

/**
 * The horizontal placement's overflow: beyond the limit, the remainder folds
 * into one `+n more` chip that opens the full list. The vertical rail never
 * calls this — chips simply stack there.
 */
export function overflowChips<T>(
  chips: readonly T[],
  limit: number = STRIP_CHIP_LIMIT,
): { lead: T[]; rest: T[] } {
  if (chips.length <= limit) return { lead: [...chips], rest: [] };
  return { lead: chips.slice(0, limit), rest: chips.slice(limit) };
}

// ── group toggling ───────────────────────────────────────────────────────

/**
 * A group header's `all`: selects every name in the group, and — when they
 * are all already selected — clears them instead, so the header is a toggle
 * rather than a one-way door. Selections outside the group are untouched.
 */
export function toggleGroupAll(
  selected: ReadonlySet<string>,
  names: readonly string[],
): Set<string> {
  const next = new Set(selected);
  const whole = names.length > 0 && names.every((name) => next.has(name));
  for (const name of names) {
    if (whole) next.delete(name);
    else next.add(name);
  }
  return next;
}

// ── dropdown counts ──────────────────────────────────────────────────────

export interface FacetCounts {
  /** Per status name: nodes that clicking that name would keep. */
  status: ReadonlyMap<string, number>;
  /** Per type name: nodes that clicking that type would keep. */
  type: ReadonlyMap<string, number>;
}

export const NO_FACET_COUNTS: FacetCounts = { status: new Map(), type: new Map() };

/**
 * The dropdowns' counts, PREDICTIVE: each facet is counted against every
 * *other* active filter — its own selection removed — so the number beside a
 * name says what clicking it would show. That makes a hidden-by-default type
 * honestly read 0 while its hide toggle is engaged: including a type the same
 * intersection excludes selects nothing, and the count says so.
 *
 * Two scans of the scope, no more. Callers memoize on (tree, state, facets),
 * which change per broadcast or per filter edit — never per render.
 */
export function facetCounts(
  tree: GraphTree,
  state: FilterState,
  facets: ReadonlyMap<string, NodeFacets>,
  /**
   * The instant the recency window is measured back from — the same argument
   * `projectTree` takes, so a count and the drawing it predicts are answering
   * the question at one moment rather than at two.
   */
  now: number = Date.now(),
): FacetCounts {
  const root = state.root !== ROOT && tree.byId.has(state.root) ? state.root : ROOT;
  const scope: ReadonlySet<string> =
    root === ROOT ? new Set(tree.byId.keys()) : subtreeIds(tree, root);

  const status = new Map<string, number>();
  for (const id of matchNodes(tree, { ...state, statuses: new Set() }, facets, scope, now)) {
    const name = tree.byId.get(id)!.fm.status;
    status.set(name, (status.get(name) ?? 0) + 1);
  }
  const type = new Map<string, number>();
  for (const id of matchNodes(tree, { ...state, types: new Set() }, facets, scope, now)) {
    const name = tree.byId.get(id)!.fm.type;
    type.set(name, (type.get(name) ?? 0) + 1);
  }
  return { status, type };
}
