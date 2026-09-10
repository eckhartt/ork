/**
 * How a canvas draws the containment tree, and which way the tree runs.
 *
 * Presentation only. `parent:` is still frontmatter, positions are still never
 * stored, and nothing here changes a document: a view mode is stored in this
 * machine's local state, as one field of a repository's graph presentation
 * (`state/arrangement.ts`). It used to live in a `layout/` document on the
 * data branch, which meant toggling it was a commit — "presentation changes
 * produce no Git commits" (specification `01M21RJYQP`, decision 7) ended that.
 *
 * What is left here is the vocabulary and the defaults. Reading and writing
 * are `@ork/core`'s `viewState`, which the daemon validates with.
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

export function sameView(a: CanvasView, b: CanvasView): boolean {
  return a.mode === b.mode && a.direction === b.direction;
}
