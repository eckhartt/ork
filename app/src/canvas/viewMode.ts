/**
 * How a canvas draws the containment tree, and which way the tree runs.
 *
 * Presentation only. `parent:` is still frontmatter, positions are still never
 * stored, and nothing here changes a document — the whole of this file is one
 * small object that lives in `layout/`, beside whatever else a canvas comes to
 * remember about itself. A view mode is a fact about how someone likes to look
 * at the graph, which is exactly what that directory is for.
 */

/**
 * `nested` draws containment as boxes inside boxes; `tree` draws it as edges
 * between plain cards, laid out flat. They are two renderings of one graph, not
 * two graphs — the projection, the filters and the writer are shared, and the
 * only thing that changes is what reaches the layout engine.
 */
export type ViewMode = 'nested' | 'tree';

/**
 * Which way a tree grows. ELK's own names, because they are what goes into
 * `elk.direction` and a second vocabulary in between would be one more place
 * for the two to disagree.
 *
 * `RIGHT` is the default, and it is the direction that came out of the
 * measurement rather than out of a preference: cards are a fixed 240px wide, so
 * a sibling set grows along the cross axis at 240px-plus-spacing each. Downward,
 * twenty siblings is a 5000px row and the reader scrolls sideways to see one
 * generation. Rightward, the same twenty stack vertically — which is the scroll
 * direction a pointer already has — and depth, which is shallow in every real
 * map, is what spends the screen's width.
 */
export type TreeDirection = 'RIGHT' | 'DOWN';

export interface CanvasView {
  mode: ViewMode;
  direction: TreeDirection;
}

export const DEFAULT_VIEW: CanvasView = { mode: 'nested', direction: 'RIGHT' };

/**
 * The canvas this app draws. There is exactly one today, and the layout store
 * is keyed by canvas id anyway, so naming it here is what keeps the second one
 * from being a migration.
 */
export const CANVAS_ID = 'main';

/** The key our object sits under, so the rest of the file stays somebody else's. */
const VIEW_KEY = 'view';

const MODES: readonly ViewMode[] = ['nested', 'tree'];
const DIRECTIONS: readonly TreeDirection[] = ['RIGHT', 'DOWN'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The view a stored layout asks for.
 *
 * Every unreadable shape answers with the default rather than throwing: this
 * file is on a git branch that a person can edit, a merge can conflict over and
 * an older build can have written, and none of those are worth a canvas that
 * refuses to open. A mode nobody recognises means "draw it the ordinary way",
 * which is the one answer that is never wrong.
 */
export function readView(stored: unknown): CanvasView {
  if (!isRecord(stored)) return DEFAULT_VIEW;
  const view = stored[VIEW_KEY];
  if (!isRecord(view)) return DEFAULT_VIEW;
  const mode = MODES.find((candidate) => candidate === view.mode) ?? DEFAULT_VIEW.mode;
  const direction =
    DIRECTIONS.find((candidate) => candidate === view.direction) ?? DEFAULT_VIEW.direction;
  return { mode, direction };
}

/**
 * The layout file to write back, with this view in it.
 *
 * Everything already in the file is carried across untouched. Canvas state is
 * going to accumulate — what is open, where the camera was — and a writer that
 * replaced the document with its own one key would delete whatever it did not
 * happen to know about, one save at a time and with a commit each.
 */
export function writeView(stored: unknown, view: CanvasView): Record<string, unknown> {
  return { ...(isRecord(stored) ? stored : {}), [VIEW_KEY]: { ...view } };
}

export function sameView(a: CanvasView, b: CanvasView): boolean {
  return a.mode === b.mode && a.direction === b.direction;
}
