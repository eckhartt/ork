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
const ACTIVITY_KEY = 'activity';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The open state a stored layout asks for. Every unreadable shape answers
 * with the default rather than throwing, for the same reason `readView` does:
 * the file lives on a branch a person can edit and a merge can conflict over,
 * and none of that is worth a canvas that will not open.
 */
export function readActivityOpen(stored: unknown): boolean {
  if (!isRecord(stored)) return DEFAULT_ACTIVITY_OPEN;
  const activity = stored[ACTIVITY_KEY];
  if (!isRecord(activity)) return DEFAULT_ACTIVITY_OPEN;
  return activity.open === true;
}

/**
 * The layout file to write back, with this state in it. Everything already in
 * the file is carried across untouched, like `writeView` — a writer that
 * replaced the document with its own one key would delete the rest of it a
 * save at a time.
 */
export function writeActivityOpen(stored: unknown, open: boolean): Record<string, unknown> {
  return { ...(isRecord(stored) ? stored : {}), [ACTIVITY_KEY]: { open } };
}
