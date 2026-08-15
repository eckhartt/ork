/**
 * The split between the terminal pane and the canvas: where its divider sits.
 *
 * The node panel's idiom, mirrored to the other side of the canvas. The row is
 * `rail | terminal | canvas | node panel`, and both panes are regions of a
 * divided window rather than overlays: nothing floats over the canvas and
 * nothing animates. The chosen width is a fact about how someone likes to work
 * here, so it persists in `layout/` beside `split`, `view` and `activity`,
 * written only through the page's single `useCanvasPrefs` instance.
 *
 * Its own constants and its own key, deliberately. A terminal is sized by
 * columns of monospace text and a panel by prose and a form; that they happen
 * to open at similar widths today is a coincidence, and sharing a constant
 * would turn the next adjustment to one into a silent adjustment to the other.
 *
 * `MIN_CANVAS_WIDTH` is the exception and is imported rather than redeclared:
 * it is a fact about the canvas, not about whatever is beside it, and two
 * different floors for the same region would mean the answer to "how narrow
 * may the canvas get" depended on which divider you happened to drag.
 */

import { MIN_CANVAS_WIDTH } from './splitPane.js';

/**
 * What the pane measures until someone drags the divider.
 *
 * Eighty columns, which is the width almost everything that prints to a
 * terminal still assumes. At the pane's 12px monospace a column is ~7.22px, so
 * eighty of them is ~578px; the host's horizontal padding adds 16 and xterm's
 * scrollbar the rest. 600 is the smallest round number that opens on a
 * standard-width shell rather than one that wraps `git log --oneline`.
 */
export const DEFAULT_TERMINAL_WIDTH = 600;

/**
 * Where a drag stops. ~42 columns: cramped, and still enough to read a build
 * error or watch a test run, which is what a deliberately-narrowed terminal is
 * for. Below this the wrapping makes output worse than not having it, and the
 * divider itself gets hard to grab.
 */
export const MIN_TERMINAL_WIDTH = 320;

/** The key our object sits under, so the rest of the file stays somebody else's. */
const TERMINAL_KEY = 'terminal';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The terminal width a stored layout asks for.
 *
 * Every unreadable shape answers with the default rather than throwing, for
 * the same reason `readPanelWidth` does: this file is on a branch a person can
 * edit and a merge can conflict over, and none of that is worth a canvas that
 * will not open. A readable number is still clamped up to the minimum — a
 * stored sliver would open as a pane too narrow to grab the divider of.
 */
export function readTerminalWidth(stored: unknown): number {
  if (!isRecord(stored)) return DEFAULT_TERMINAL_WIDTH;
  const terminal = stored[TERMINAL_KEY];
  if (!isRecord(terminal)) return DEFAULT_TERMINAL_WIDTH;
  const width = terminal.width;
  if (typeof width !== 'number' || !Number.isFinite(width)) return DEFAULT_TERMINAL_WIDTH;
  return Math.max(MIN_TERMINAL_WIDTH, Math.round(width));
}

/**
 * The layout file to write back, with this width in it. Everything already in
 * the file is carried across untouched — a writer that replaced the document
 * with its own one key would delete the rest of it a save at a time.
 *
 * Only the width. Whether the pane is OPEN is not stored here: that lives in
 * session storage, because the shell survives the reload the chassis does on
 * every repo switch and the pane has to come back with it. Committing it to
 * the data branch would also make "I opened a terminal once" a commit.
 */
export function writeTerminalWidth(stored: unknown, width: number): Record<string, unknown> {
  return { ...(isRecord(stored) ? stored : {}), [TERMINAL_KEY]: { width: Math.round(width) } };
}

/**
 * Where a divider drag may actually put the terminal's edge, inside a run
 * `total` px wide.
 *
 * `total` is the width this pane shares with the canvas — the whole split row
 * LESS the node panel when one is open. That subtraction is what keeps the
 * three-region row honest: each divider only ever bargains with the canvas
 * over the space the other pane has left, so neither drag can push the canvas
 * under its floor by not knowing about the other.
 *
 * Pure, because this is the whole of the drag's arithmetic and the part worth
 * a test: the pane never narrows past its minimum, never widens past what
 * leaves the canvas its own — and when the row is too narrow for both
 * minimums, the pane keeps its floor. One readable region beside a squeezed
 * one beats two unusable halves.
 */
export function clampTerminalWidth(desired: number, total: number): number {
  const widest = Math.max(MIN_TERMINAL_WIDTH, total - MIN_CANVAS_WIDTH);
  return Math.min(Math.max(Math.round(desired), MIN_TERMINAL_WIDTH), widest);
}
