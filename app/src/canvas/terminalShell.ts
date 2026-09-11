/**
 * What the terminal pane's shell is: the login shell alone, or the login shell
 * running one tmux session named `ork` — created the first time, attached to
 * every time after, and alive across app restarts.
 *
 * The app's own copy of the vocabulary, mirrored from core's `TerminalShell`
 * the way `railPrefs.ts` mirrors the rail mode: the daemon stores it, this
 * file names it, and `prefsWiring.test.ts` keeps the two in agreement.
 */

export type TerminalShell = 'plain' | 'tmux';

export const DEFAULT_TERMINAL_SHELL: TerminalShell = 'plain';

export function toggleTerminalShell(shell: TerminalShell): TerminalShell {
  return shell === 'tmux' ? 'plain' : 'tmux';
}

/**
 * What the header's button will do — the consequence, because the two
 * directions are not symmetric. Leaving tmux detaches and the session keeps
 * running; leaving a plain shell ends it.
 */
export function terminalShellTitle(current: TerminalShell): string {
  return current === 'tmux'
    ? 'back to a plain shell — detaches; the tmux session `ork` keeps running'
    : 'run the shell inside tmux (session `ork`) — restarts this shell';
}

/** The word the page hands the chassis for a mode, and what comes back. */
export function readTerminalShell(value: unknown): TerminalShell | null {
  return value === 'plain' || value === 'tmux' ? value : null;
}
