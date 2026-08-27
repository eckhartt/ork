/**
 * The recent repos list as the page reads it, and the small decisions that hang
 * off it: where the selection sits, what a keypress means, and which entries
 * can be opened at all.
 *
 * The shape mirrors `app/src-tauri/src/recents.rs`. The chassis is the only
 * writer — the page reads through `recent_repos` and edits through
 * `remove_recent` — so everything here is data in, data out, and what the list
 * does can be pinned without a chassis or a DOM.
 */

export interface RecentRepo {
  /** Canonical, and the exact value an open hands back to the chassis. */
  path: string;
  name: string;
  lastOpened: string;
  /** Nothing answers to the path any more. Such an entry stays on the list and
   *  refuses to open: the repo may be on a volume that is not mounted, and
   *  dropping it silently would read as having lost it. */
  missing: boolean;
}

/** Nothing selected — what an empty list has instead of a first entry. */
export const NO_SELECTION = -1;

/**
 * Where the selection lands in a list of `count` entries. The first entry is
 * the preselected one, so Return opens the most recent repo without a click,
 * and a list that has shrunk under the selection keeps it in range.
 */
export function clampSelection(count: number, index: number): number {
  if (count === 0) return NO_SELECTION;
  return Math.min(Math.max(index, 0), count - 1);
}

/** The selection `step` entries along, stopping at either end. */
export function moveSelection(count: number, index: number, step: number): number {
  return clampSelection(count, Math.max(index, 0) + step);
}

/** What a keypress on the welcome page means for the list. */
export type RecentsIntent = 'open' | 'previous' | 'next';

export function recentsIntent(key: string): RecentsIntent | null {
  if (key === 'Enter') return 'open';
  if (key === 'ArrowUp') return 'previous';
  if (key === 'ArrowDown') return 'next';
  return null;
}

/** The modifier state an event carries, as much of it as the list reads. */
export interface Modifiers {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
}

/**
 * Whether this open should spawn a workspace rather than replace this window's
 * repo (decision `01M11DYFC3`, rule 5).
 *
 * Plain is replace, because that is the habit a single-window app taught and
 * the one most opens still want. Cmd, Ctrl or Shift spawns — the same three
 * that open a link in a new window everywhere else — and so does a right
 * click, which the caller passes as `spawns` outright.
 */
export function spawnsWorkspace(modifiers: Modifiers): boolean {
  return Boolean(modifiers.metaKey || modifiers.ctrlKey || modifiers.shiftKey);
}

/**
 * The entry an open at `index` acts on, or null. A missing path has nothing to
 * open, and refusing here — rather than at the click — is what keeps the greyed
 * row and the Return key telling the same story.
 */
export function openable(repos: readonly RecentRepo[], index: number): RecentRepo | null {
  const entry = repos[index];
  return entry === undefined || entry.missing ? null : entry;
}

/** Whether the list is still holding `path` — the error zone offers removal
 *  only for a failed open it can actually remove. */
export function isRecent(repos: readonly RecentRepo[], path: string): boolean {
  return repos.some((repo) => repo.path === path);
}
