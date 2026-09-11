/**
 * Whether the activity drawer is open: one boolean in the `layout/` document,
 * beside `view`, `visibility` and `split`, written only through the page's
 * single `useCanvasPrefs` instance — never a second writer.
 *
 * The drawer's height is deliberately NOT stored: it is fixed. The split
 * pane's divider machinery is the precedent for making it draggable, but a
 * feed of one-row entries reads the same at any height that fits a screenful,
 * so the drag surface (and its persistence key) would be cost without a
 * question it answers.
 */

/** Closed until asked for — and closed again whenever the stored state is unreadable. */
export const DEFAULT_ACTIVITY_OPEN = false;

/** The key our object sits under, so the rest of the file stays somebody else's. */
