import { ROOT } from '../data/graph.js';
import { NO_FILTER, type FilterState } from './filter.js';

/**
 * Default visibility, and how one canvas deviates from it.
 *
 * Two axes start hidden on the canvas: types the repo's config marks
 * `hiddenByDefault`, and archived nodes. Both are ordinary filters that start
 * engaged — pre-engaged toggles, not a second visibility system — so honest
 * counts and one-click reveal come from the projection doing its ordinary job.
 *
 * What `layout/` persists is the DEVIATION from that default, never the
 * absolute state. The difference matters exactly once: when the config
 * changes. A canvas whose owner never touched a toggle stores nothing, so a
 * repo that starts hiding a type hides it on that canvas immediately — the
 * config wins everywhere it was not deliberately overridden. A stored
 * absolute state would freeze the default of the day it was written.
 */

/**
 * The canvas's default for the flag axis: archived starts hidden.
 *
 * A per-surface constant beside the toggle rather than a config key, by
 * ruling: archived is a per-node flag, not a type, so its default belongs to
 * each surface. Revealed archived nodes still render dimmed — the card reads
 * `derived.archived` no matter what this says.
 */
export const DEFAULT_HIDE_ARCHIVED = true;

export interface VisibilityDeviations {
  /**
   * Hidden-by-default types this canvas shows. Only a type the config
   * currently hides can carry a toggle, so a deviation is always a reveal —
   * and an entry for a type the config no longer hides is inert rather than
   * misread as "hide", which is how a config change wins on touched canvases
   * too: withdrawing the default withdraws the toggle and the deviation with
   * it.
   */
  reveal: ReadonlySet<string>;
  /** True when this canvas shows archived — the flag toggle, deviated. */
  showArchived: boolean;
}

export const NO_DEVIATIONS: VisibilityDeviations = {
  reveal: new Set(),
  showArchived: false,
};

export function sameVisibility(a: VisibilityDeviations, b: VisibilityDeviations): boolean {
  return (
    a.showArchived === b.showArchived &&
    a.reveal.size === b.reveal.size &&
    [...a.reveal].every((type) => b.reveal.has(type))
  );
}

/**
 * The types this canvas hides right now: the config's hidden-by-default list
 * minus what the owner revealed here. A revealed type the config no longer
 * hides subtracts nothing — the deviation went inert with the toggle.
 */
export function hiddenTypesFor(
  defaults: readonly string[],
  deviations: VisibilityDeviations,
): Set<string> {
  return new Set(defaults.filter((type) => !deviations.reveal.has(type)));
}

/** Whether this canvas hides archived right now: the default, deviated or not. */
export function hideArchivedFor(deviations: VisibilityDeviations): boolean {
  return deviations.showArchived ? !DEFAULT_HIDE_ARCHIVED : DEFAULT_HIDE_ARCHIVED;
}

/**
 * The inverse: the deviations that make the live toggles come out as given.
 * What the canvas persists after a click — computed against the current
 * defaults, so a type no longer hidden by default cannot leave a deviation
 * behind, and stale entries clean themselves up on the next save.
 */
export function deviationsFrom(
  defaults: readonly string[],
  hiddenTypes: ReadonlySet<string>,
  hideArchived: boolean,
): VisibilityDeviations {
  return {
    reveal: new Set(defaults.filter((type) => !hiddenTypes.has(type))),
    showArchived: hideArchived !== DEFAULT_HIDE_ARCHIVED,
  };
}

/**
 * The canvas's resting state: every filter off except the pre-engaged ones.
 * What the clear button returns to — clearing removes *your* narrowings, and
 * the default look is not yours — and what a fresh canvas starts at.
 */
export function restingFilter(defaults: readonly string[]): FilterState {
  return {
    ...NO_FILTER,
    hiddenTypes: new Set(defaults),
    hideArchived: DEFAULT_HIDE_ARCHIVED,
    root: ROOT,
  };
}
