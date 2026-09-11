/**
 * The terminal pane's decisions, away from its wiring.
 *
 * Everything here is a pure function of what happened and what is on screen,
 * because the parts of this feature that are easy to get wrong are exactly the
 * parts that are hard to reach through a DOM: which keystroke means what, what
 * a control frame from the chassis is asking for, and whether the pane should
 * be open at all. The component next door owns xterm, a socket and three
 * effects, and none of that belongs in a test.
 */

import { repoScopedKey } from '../launch/repoScope.js';
import { readTerminalShell, type TerminalShell } from './terminalShell.js';

/**
 * Unacknowledged bytes past which the page's acknowledgement goes out without
 * waiting for the end of the task.
 *
 * The chassis stops draining the PTY at 128KB unacknowledged (see
 * `terminal/flow.rs`), so this is the safety valve on the other end: a single
 * write big enough to matter must not sit waiting on a timer while the shell
 * is held back for it.
 */
export const ACK_CHUNK = 32 * 1024;

/** What the pane remembers it was open under. Never used bare on the desktop:
 *  `terminalOpenKey` scopes it to the repo. */
export const TERMINAL_OPEN_KEY = 'ork:terminal:open';

/**
 * The key for one repo's answer.
 *
 * Scoped because the store outlives the repo in it. `sessionStorage` survives
 * the navigation `reload_root` does on every repo switch, so an unscoped key
 * would carry one repo's open pane into the next one — and the pane would
 * come back open over a shell that is not the shell it was opened for.
 */
export function terminalOpenKey(repo: string | null): string {
  return repoScopedKey(TERMINAL_OPEN_KEY, repo);
}

/**
 * What Ctrl+` should do, given what is on screen.
 *
 * Three outcomes rather than two, and the third is the whole point. A toggle
 * that closed the pane on the second press would make "put the keyboard back
 * on the canvas" cost you the terminal you were reading, and the reason to
 * have a shell beside a graph is to look at both. So the key moves the
 * KEYBOARD, and the pane is closed the way everything else is closed: from its
 * own button, or from the rail.
 */
export type TerminalIntent =
  /** Closed: open it, and put the keyboard in it. */
  | 'open'
  /** Open but somebody else has the keyboard: take it. */
  | 'focus'
  /** Open and holding the keyboard: give it back to the canvas, stay open. */
  | 'release';

/** As much of a keyboard event as the decision actually depends on. */
export interface TerminalChord {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/** As much of the pane as the decision actually depends on. */
export interface TerminalFocus {
  open: boolean;
  focused: boolean;
}

/**
 * The intent behind a keystroke, or `null` when it was not for us.
 *
 * `code` as well as `key`: a layout where the backquote key is not a backquote
 * still has a `Backquote` in that physical position, and this shortcut is
 * about the key next to the 1. Shift is not consulted — Ctrl+Shift+` means the
 * same thing here and refusing it would only produce a dead keystroke.
 *
 * Meta and Alt ARE consulted, and must be absent: Cmd+` is macOS's
 * cycle-windows and Alt+` belongs to whoever bound it. Taking either would be
 * this pane stealing a key it does not own.
 */
export function terminalShortcut(chord: TerminalChord, pane: TerminalFocus): TerminalIntent | null {
  if (!chord.ctrlKey || chord.metaKey || chord.altKey) return null;
  if (chord.key !== '`' && chord.code !== 'Backquote') return null;
  if (!pane.open) return 'open';
  return pane.focused ? 'release' : 'focus';
}

/** A text frame from the chassis, once we know which kind it is. */
export type TerminalFrame =
  /** The shell is gone, and this is what it said on the way out. */
  | { kind: 'exit'; note: string }
  /**
   * A fresh shell is in the same slot: reset the screen and carry on. `shell`
   * is what it is — the chassis's answer, `plain` when tmux was asked for and
   * not found — and `note` the one line saying so, or null when the shell is
   * what was asked. Both null from a chassis that predates the distinction.
   */
  | { kind: 'respawned'; shell: TerminalShell | null; note: string | null }
  /** Something a later chassis says and this page does not know about. */
  | { kind: 'unknown' };

/** What the pane says when the chassis will not say. */
const GONE = 'the shell is gone';

/**
 * Read a control frame.
 *
 * Total, and never throws: this runs on every text frame off a socket, and an
 * unparseable one is a reason to ignore a message, not to take down the pane
 * that is displaying somebody's shell. An unknown frame is `unknown` rather
 * than an error for the same reason the chassis ignores unknown controls — the
 * two halves reload independently and neither should lose a session over the
 * other being newer.
 */
export function readTerminalFrame(text: string): TerminalFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unknown' };
  }
  if (typeof parsed !== 'object' || parsed === null) return { kind: 'unknown' };
  const frame = parsed as { exit?: { note?: unknown }; respawned?: unknown };
  if (frame.exit !== undefined && frame.exit !== null) {
    const note = frame.exit.note;
    return { kind: 'exit', note: typeof note === 'string' && note !== '' ? note : GONE };
  }
  if (frame.respawned !== undefined && frame.respawned !== null) {
    const body =
      typeof frame.respawned === 'object' ? (frame.respawned as { shell?: unknown; note?: unknown }) : {};
    const note = body.note;
    return {
      kind: 'respawned',
      shell: readTerminalShell(body.shell),
      note: typeof note === 'string' && note !== '' ? note : null,
    };
  }
  return { kind: 'unknown' };
}

/**
 * Whether the pane should be open on this load.
 *
 * Shut unless this session said otherwise. The stored answer is the one the
 * reload has to preserve: the shell lives in the chassis and survives the
 * reload the app does on every repo switch, so a pane that had to be reopened
 * by hand afterwards would make a surviving shell look like a lost one.
 *
 * Takes the store rather than reaching for `sessionStorage`, so the two
 * answers that matter — no store at all, and a store that throws — are
 * reachable from a test instead of only from a locked-down webview.
 */
export function readTerminalOpen(
  store: Pick<Storage, 'getItem'> | undefined | null,
  repo: string | null,
): boolean {
  try {
    return store?.getItem(terminalOpenKey(repo)) === 'open';
  } catch {
    return false;
  }
}

/** Remember the pane's state for the next load of this session. */
export function writeTerminalOpen(
  store: Pick<Storage, 'setItem'> | undefined | null,
  repo: string | null,
  open: boolean,
): void {
  try {
    store?.setItem(terminalOpenKey(repo), open ? 'open' : 'shut');
  } catch {
    // A webview with storage denied still gets a terminal; it just forgets
    // whether the pane was open. Never worth an exception mid-render.
  }
}
