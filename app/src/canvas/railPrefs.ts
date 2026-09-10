/**
 * How the filter rail decides its shape, remembered: one string in the
 * `layout/` document, beside `view`, `activity`, `visibility` and the two split
 * widths, written only through the page's single `useCanvasPrefs` instance —
 * never a second writer.
 *
 * There are two modes and there is deliberately no third:
 *
 * - `auto` is what the rail has always done — the canvas region's width
 *   decides, with the hysteresis in `railCollapsedNext`.
 * - `collapsed` pins the rail to its 52px strip whatever the width says.
 *
 * No `expanded`. A strip on a genuinely narrow region is not the rail being
 * unhelpful, it is the rail protecting the canvas; pinning it open there would
 * crush the thing the rail is a control for. So the manual gesture can only
 * ever ask for *less* rail than the width would give, which is why one boolean
 * of state composes cleanly with the hysteresis instead of fighting it.
 */

/** The width decides, as it always has — what an untouched canvas comes back as. */
export const DEFAULT_RAIL_MODE: RailMode = 'auto';

export type RailMode = 'auto' | 'collapsed';

/** The key our object sits under, so the rest of the file stays somebody else's. */
/**
 * What the toggle does. A named flip rather than a ternary at the call site,
 * so the two modes stay a closed set that a third one would have to be added
 * to here — where the comment about why there is no third one lives.
 */
export function toggleRailMode(mode: RailMode): RailMode {
  return mode === 'collapsed' ? 'auto' : 'collapsed';
}
