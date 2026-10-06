import { isRemoteKey, refOfKey } from '../remote/keys.js';
import { selectedRepo, type ReposState } from '../repos/repos.js';
import type { TerminalShell } from './terminalShell.js';

/**
 * Which chassis command the terminal pane asks for its shell, and with what
 * (ticket `01M44WRW8H`; specification `01M44SZ5ZZ` §8).
 *
 * - **A window on the local service** asks `terminal_endpoint` with the
 *   selected checkout, exactly as before: launch checkout, else that, else
 *   the user's home.
 * - **A window on migrated graphs** asks `direct_terminal_endpoint` with the
 *   graph on screen — service and graph IDs — and the checkout this window
 *   opened it from, which is only ever a path from this device's own
 *   association records (`directWindow.ts`); never anything a graph reply
 *   carried. The chassis gives back the shell that is already running if
 *   there is one, and otherwise checks that association itself before a new
 *   shell starts there. No association is an explicit unavailable result —
 *   never a shell in the home directory, and never anything on the service.
 */

export interface TerminalAsk {
  command: 'terminal_endpoint' | 'direct_terminal_endpoint';
  args: Record<string, unknown>;
}

export interface TerminalAskInput {
  direct?: boolean;
  repo: { path: string | null };
  repos: ReposState;
}

export function terminalAsk(ork: TerminalAskInput, shell: TerminalShell): TerminalAsk {
  if (ork.direct !== true) {
    return { command: 'terminal_endpoint', args: { selected: ork.repo.path, shell } };
  }
  const selected = selectedRepo(ork.repos);
  const ref = selected?.registration ? refOfKey(selected.registration) : null;
  const checkout =
    ref !== null && selected !== null && selected.path !== '' && !isRemoteKey(selected.path) ? selected.path : null;
  return {
    command: 'direct_terminal_endpoint',
    args: {
      graph: ref === null ? null : { serviceId: ref.serviceId, graphId: ref.graphId },
      checkout,
      shell,
    },
  };
}

/** The native unavailable code the chassis answers with (`native_actions.rs`). */
export const ORK_NATIVE_UNAVAILABLE = 'ORK_NATIVE_UNAVAILABLE';

/** What the pane says when the chassis would not give it a shell. */
export function terminalTrouble(err: unknown): { unavailable: boolean; message: string } {
  if (err instanceof Error) return { unavailable: false, message: err.message };
  if (typeof err === 'object' && err !== null) {
    const e = err as { code?: unknown; message?: unknown };
    const message = typeof e.message === 'string' ? e.message : JSON.stringify(err);
    return { unavailable: e.code === ORK_NATIVE_UNAVAILABLE, message };
  }
  return { unavailable: false, message: String(err) };
}
