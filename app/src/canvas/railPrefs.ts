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
const RAIL_KEY = 'rail';

const MODES: readonly RailMode[] = ['auto', 'collapsed'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The mode a stored layout asks for. Every unreadable shape answers with the
 * default rather than throwing, for the same reason `readView` does: the file
 * lives on a branch a person can edit, a merge can conflict over and an older
 * build can have written, and none of that is worth a canvas that will not
 * open. A mode nobody recognises means "let the width decide", which is the
 * one answer that is never wrong.
 */
export function readRailMode(stored: unknown): RailMode {
  if (!isRecord(stored)) return DEFAULT_RAIL_MODE;
  const rail = stored[RAIL_KEY];
  if (!isRecord(rail)) return DEFAULT_RAIL_MODE;
  return MODES.find((candidate) => candidate === rail.mode) ?? DEFAULT_RAIL_MODE;
}

/**
 * The layout file to write back, with this mode in it. Everything already in
 * the file is carried across untouched, like `writeView` — a writer that
 * replaced the document with its own one key would delete the rest of it a save
 * at a time, with a commit each.
 */
export function writeRailMode(stored: unknown, mode: RailMode): Record<string, unknown> {
  return { ...(isRecord(stored) ? stored : {}), [RAIL_KEY]: { mode } };
}

/**
 * What the toggle does. A named flip rather than a ternary at the call site,
 * so the two modes stay a closed set that a third one would have to be added
 * to here — where the comment about why there is no third one lives.
 */
export function toggleRailMode(mode: RailMode): RailMode {
  return mode === 'collapsed' ? 'auto' : 'collapsed';
}
