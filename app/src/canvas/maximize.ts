import type { CSSProperties } from 'react';

/**
 * Maximize, as decisions rather than as CSS.
 *
 * Four regions share the workspace — the terminal, the canvas, the node panel
 * and the activity feed — and any one of them can be given the whole of it for
 * a while. The rules that make that safe are all here, away from the page that
 * wires them up, because every one of them is a question about state and none
 * of them is a question about the DOM: which pane is maximized after a click,
 * what a region that is not the maximized one gets, whether Escape belongs to
 * this feature at all, and what happens to a maximize whose pane goes away.
 *
 * Two things are deliberately NOT in here.
 *
 * Widths are not: maximizing writes no width, no height and no preference
 * anywhere, which is the whole of why restoring puts back the exact
 * arrangement the reader had. There is nothing to put back — the split row is
 * still sized by `terminalWidth` and `panelWidth` the entire time, and the
 * maximized pane is drawn over the top of that sizing rather than instead of
 * it.
 *
 * And mounting is not. `PaneLayout` has three members and none of them means
 * "unmounted": a hidden region keeps its whole React subtree, because the
 * things living in those subtrees — a shell and its socket, xyflow's provider
 * and the camera's latch, an editor's unsaved draft, a fetched activity log —
 * are exactly what a reader expects to still be there when they come back.
 */

/** The four regions, and the vocabulary the whole feature is phrased in. */
export type MaximizePane = 'terminal' | 'panel' | 'canvas' | 'activity';

/** Which pane has the workspace, or null when the split row is itself. */
export type Maximized = MaximizePane | null;

/**
 * The domain, spelled out — `maximize.test.ts` walks it, so a fifth pane
 * cannot be added without every rule below being asked about it.
 */
export const MAXIMIZE_PANES = [
  'terminal',
  'panel',
  'canvas',
  'activity',
] as const satisfies readonly MaximizePane[];

/**
 * A click on any of the four buttons.
 *
 * Maximizing B while A is maximized SWAPS, in one state change: there is no
 * intermediate restore, so nothing flashes back to the split arrangement on
 * the way past. Clicking the pane that already has the workspace restores.
 */
export function toggleMaximize(current: Maximized, pane: MaximizePane): Maximized {
  return current === pane ? null : pane;
}

/**
 * Closing a pane restores first.
 *
 * The alternative — closing into a still-maximized state — leaves the row
 * given over to something that is no longer on screen, and the next thing the
 * reader opens would come back maximized without anyone asking for it. A
 * maximize is a way of looking at something that is open; it does not outlive
 * it.
 */
export function closingPane(maximized: Maximized, closed: MaximizePane): Maximized {
  return maximized === closed ? null : maximized;
}

/** Which panes are on screen at all. The canvas always is, so it is not here. */
export interface PanesOpen {
  terminal: boolean;
  /** A node is selected — the panel closes only with its selection. */
  panel: boolean;
  activity: boolean;
}

/**
 * The maximize that is actually in force, given what is open.
 *
 * `closingPane` covers every close the reader performs; this covers the ones
 * they do not. A selected node can leave the graph under a maximized panel (a
 * CLI write, a sync pull), and a pane that is not there cannot be given the
 * workspace — the row would be handed to nothing at all. Deriving the answer
 * rather than reacting to it is what makes that unreachable instead of merely
 * unlikely: there is no state in which the effective maximize names a pane
 * that is not on screen.
 */
export function effectiveMaximized(maximized: Maximized, open: PanesOpen): Maximized {
  if (maximized === null || maximized === 'canvas') return maximized;
  return open[maximized] ? maximized : null;
}

/**
 * What a region is doing in this arrangement.
 *
 * `hidden` is a box, not a mount: see the header. `resting` is the region's
 * ordinary self — the width the divider left it — and the reason restoring is
 * exact is that `resting` is what every region is again the moment the state
 * goes back to null.
 */
export type PaneLayout = 'resting' | 'fills' | 'hidden';

export function paneLayout(pane: MaximizePane, maximized: Maximized): PaneLayout {
  if (maximized === null) return 'resting';
  return maximized === pane ? 'fills' : 'hidden';
}

/**
 * No box at all, and every React subtree inside it still mounted.
 *
 * `display: none` rather than a zero width: a region kept at zero width is
 * still a flex item with borders, minimums and a scroll position, and the
 * three regions that would be doing that all have minimum widths that would
 * fight the maximized one for the row.
 */
export const HIDDEN_PANE: CSSProperties = { display: 'none' };

/**
 * The maximized region takes the row the others have vacated. Its own width
 * constraints lift for the duration — they describe a split, and there is no
 * split while this is on.
 */
export const FILLING_PANE: CSSProperties = { width: '100%', minWidth: 0, maxWidth: 'none' };

/** The two styles the page applies verbatim; `resting` is the region's own. */
export const PANE_STYLE: Record<Exclude<PaneLayout, 'resting'>, CSSProperties> = {
  fills: FILLING_PANE,
  hidden: HIDDEN_PANE,
};

/**
 * The maximize state, as a value the camera's refit string can carry.
 *
 * Every transition — into a maximize, out of one, and between two — changes
 * this, which is what makes the canvas re-frame whatever it was showing in the
 * region that exists now. It is a token rather than a size for the same reason
 * the rest of that string is: the region's real geometry belongs to the DOM,
 * and all the camera needs to know is that it is different.
 */
export function maximizeToken(maximized: Maximized): string {
  return maximized === null ? 'split' : `max:${maximized}`;
}

/** As much of a keydown as the decision depends on. */
export interface EscapeChord {
  key: string;
  /**
   * Whether something else has already answered this keystroke. The menus and
   * popovers that close on Escape — the rail's, the canvas's prompts, the
   * panel's kebab — call `preventDefault` when they do, which is the whole of
   * the contract that stops one Escape both closing a menu and restoring the
   * layout behind it.
   */
  defaultPrevented: boolean;
  /** Whether the keystroke landed in something that takes typing. */
  typing: boolean;
}

/**
 * Whether this Escape restores the layout.
 *
 * The terminal is excluded outright, and that is the ruling rather than a
 * limitation: xterm listens on a hidden textarea, and Escape in a shell is the
 * shell's — vim's, a pager's, a readline's. A maximized terminal is restored
 * from its own button, and its tooltip says so.
 *
 * The other three restore, unless the keystroke was already spoken for: a menu
 * or prompt that closed on it (`defaultPrevented`), or a surface that takes
 * typing — the search box, a title being renamed, the body editor.
 */
export function restoresOnEscape(chord: EscapeChord, maximized: Maximized): boolean {
  if (chord.key !== 'Escape') return false;
  if (maximized === null || maximized === 'terminal') return false;
  return !chord.defaultPrevented && !chord.typing;
}

/** As much of an event target as `takesTyping` depends on. */
export interface TypingTarget {
  tagName?: string;
  isContentEditable?: boolean;
}

/**
 * Whether a keystroke landed in something that takes typing.
 *
 * `TEXTAREA` is the one that matters most and is the least obvious: xterm's
 * keyboard surface is a hidden textarea, so this is also the second half of
 * the terminal exclusion above — Escape typed at a shell inside a maximized
 * PANEL is still the shell's.
 */
export function takesTyping(target: TypingTarget | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable === true) return true;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA';
}

/**
 * What each button says, in both of its states.
 *
 * Every one of them names the pane rather than the gesture: four buttons that
 * all said "maximize" would be four buttons a reader has to work out from
 * where they happen to be sitting. The restore wording promises the
 * arrangement back, because that is the property that makes the feature safe
 * to press.
 */
export const MAXIMIZE_TITLE: Record<MaximizePane, { maximize: string; restore: string }> = {
  terminal: {
    maximize:
      'maximize the terminal — it fills the workspace; click again to restore (esc stays the shell’s)',
    restore: 'restore the split — the terminal goes back to its own width, nothing else moves',
  },
  panel: {
    maximize: 'maximize this node — it fills the workspace; esc or click again restores',
    restore: 'restore the split — the panel goes back to its own width, nothing else moves',
  },
  canvas: {
    maximize:
      'maximize the canvas — the terminal, the node panel and the activity feed step aside; esc or click again restores',
    restore: 'restore the panes you had open, at the widths you had them',
  },
  activity: {
    maximize: 'maximize the activity feed — it fills the workspace; esc or click again restores',
    restore: 'restore the feed to its drawer along the bottom',
  },
};

/** The title for this pane's button, reading the live state back. */
export function maximizeTitle(pane: MaximizePane, maximized: Maximized): string {
  const titles = MAXIMIZE_TITLE[pane];
  return maximized === pane ? titles.restore : titles.maximize;
}
