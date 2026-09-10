/**
 * The split between the canvas and the node panel: where the divider sits.
 *
 * The panel is not an overlay — the window is divided, canvas left, focused
 * node right, and the divider between them is draggable. The chosen width is a
 * fact about how someone likes to read this map, so it persists in `layout/`
 * beside the view mode. Stored absolute rather than as a deviation: unlike
 * visibility there is no config default underneath for a stored value to
 * shadow, so the `view` key is the precedent here, not `visibility`.
 */

/**
 * What the panel measures until someone drags the divider — the 26rem the
 * fixed panel always was, so an untouched layout looks exactly like it did.
 */
export const DEFAULT_PANEL_WIDTH = 416;

/**
 * Where a drag stops. Below ~320px the panel's own content breaks before the
 * layout does — the frontmatter table truncates into noise and the editor
 * wraps every sentence — and below ~480px the canvas region is a keyhole, too
 * narrow to frame even one card with its surroundings. Both are judgement
 * calls, sized to the panel's real content and the 240px card grid.
 */
export const MIN_PANEL_WIDTH = 320;
export const MIN_CANVAS_WIDTH = 480;

/** The key our object sits under, so the rest of the file stays somebody else's. */
/**
 * Where a divider drag may actually put the panel edge, inside a row `total`
 * px wide. Pure, because this is the whole of the drag's arithmetic and the
 * part worth a test: the panel never narrows past its minimum, never widens
 * past what leaves the canvas its own — and when the window is too narrow for
 * both minimums, the panel keeps its floor. One readable region beside a
 * squeezed one beats two unusable halves.
 */
export function clampPanelWidth(desired: number, total: number): number {
  const widest = Math.max(MIN_PANEL_WIDTH, total - MIN_CANVAS_WIDTH);
  return Math.min(Math.max(Math.round(desired), MIN_PANEL_WIDTH), widest);
}
