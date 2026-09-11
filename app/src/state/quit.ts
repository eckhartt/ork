/**
 * Closing the window, in the order the specification puts it in.
 *
 * "UI close/quit flushes all drafts and pending UI state and waits for
 * acknowledgements. Any failure or unresolved conflicting copy keeps the window
 * open with Retry or explicit Quit and discard unsaved changes. Discard applies
 * to remaining in-memory state only and does not undo acknowledged graph/SQLite
 * writes. Successful closure ends the terminal shell and disconnects
 * subscriptions, not the daemon" (specification `01M21RJYQP`, decision 7).
 *
 * The sibling of `repos/close.ts`, one scope up. A repository close flushes one
 * registration and can be refused by it; this flushes **every** registration
 * this window is holding a draft for, plus the window's own pending view state,
 * and can be refused by any of them. That difference is the whole ticket: the
 * old handshake was written when a window showed one repository, and a quit
 * that saved only the selected one would drop text typed in the others without
 * ever saying so.
 *
 * Three properties are worth naming because they are easy to get backwards:
 *
 *   * **Every blocker is collected, not the first.** A repository close reports
 *     one problem because the reader is closing one repository. A quit is the
 *     whole window, and a reader who fixes the one thing they were shown only
 *     to be refused again has been told half the truth twice.
 *   * **The arrangement is flushed even when a draft blocked the quit.** The
 *     quit is not going to happen, but the tabs and panes are still worth
 *     storing, and storing them costs one round trip that was going out anyway.
 *   * **Discard is not a save and not an undo.** It drops what is left in
 *     memory — drafts, recovery copies, pending view snapshots — and cannot
 *     reach anything the daemon has already acknowledged.
 *
 * Everything is injected, so what a quit does can be pinned without a daemon, a
 * chassis or a DOM. `QuitBanner.tsx` is the wiring and the choice it offers.
 */

/** One thing standing in the way of the window going. */
export interface QuitBlocker {
  /** The repository holding it, or null for the window's own arrangement. */
  registration: string | null;
  /** What to tell the reader, in the words the store already uses. */
  reason: string;
}

/** Whether the window may go, and everything in the way if it may not. */
export type QuitVerdict = { ok: true } | { ok: false; blockers: readonly QuitBlocker[] };

/** What a quit needs of the stores. */
export interface QuitSteps {
  /** Save every draft in every open repository, and settle. Never rejects. */
  flushDrafts: () => Promise<void>;
  /** Every registration this window holds a draft for. */
  scopes: () => readonly string[];
  /** What is still unsaved in one of them afterwards, or null. */
  unsavedIn: (registration: string) => string | null;
  /** Send every pending view snapshot and preference; true when all landed. */
  flushView: () => Promise<boolean>;
  /** Why the arrangement did not land, where the scheduler has a reason. */
  viewError: () => string | null;
  /**
   * Give the session back: unsubscribe everything and close it.
   *
   * The "disconnects subscriptions, not the daemon" half, done deliberately
   * rather than left to the socket dying with the process. It runs only after
   * everything is stored, and it can never turn a good quit into a refused one
   * — a session that could not be closed is one the daemon expires on its own.
   */
  disconnect: () => Promise<void>;
}

/** What a discard reaches. Deliberately nothing that talks to a daemon. */
export interface DiscardSteps {
  scopes: () => readonly string[];
  /** Drop one repository's drafts and recovery copies. */
  forgetDrafts: (registration: string) => void;
  /** Drop the view snapshots and preference patches still queued. */
  discardPendingSaves: () => void;
}

/**
 * Flush the window, and answer whether it may go.
 *
 * Drafts first, because text is what a reader would mind losing most and there
 * is no reason to make it wait behind a viewport — the same order
 * `repos/close.ts` uses for one repository.
 */
export async function flushForQuit(steps: QuitSteps): Promise<QuitVerdict> {
  await steps.flushDrafts();
  const blockers: QuitBlocker[] = [];
  for (const registration of steps.scopes()) {
    const reason = steps.unsavedIn(registration);
    if (reason !== null) blockers.push({ registration, reason });
  }
  const stored = await steps.flushView();
  if (!stored) {
    blockers.push({
      registration: null,
      reason: steps.viewError() ?? 'the window arrangement is not stored',
    });
  }
  if (blockers.length > 0) return { ok: false, blockers };
  // Only now, and never in a way that can refuse the quit: everything the
  // reader typed is acknowledged, and a session the daemon has to expire on its
  // own costs a minute of bookkeeping rather than a byte of their work.
  try {
    await steps.disconnect();
  } catch {
    /* the socket is already gone, which is the same outcome by another road */
  }
  return { ok: true };
}

/**
 * The reader chose Quit and discard: drop what is left in memory.
 *
 * What this cannot do is the point of it. Every save that was acknowledged left
 * these stores at the acknowledgement, so there is nothing here to un-write;
 * what goes is text that never reached the daemon and view state that never
 * left the queue.
 */
export function discardForQuit(steps: DiscardSteps): void {
  for (const registration of steps.scopes()) steps.forgetDrafts(registration);
  steps.discardPendingSaves();
}

// ── what the window is showing about a quit ─────────────────────────────

/**
 * A refused quit, as a module-scope store.
 *
 * Module scope rather than React state for the reason the draft store is: the
 * ask arrives from the chassis at whatever page is up, and the answer has to
 * outlive every navigation the reader makes while deciding what to do about it.
 */
export interface QuitState {
  /** Everything in the way of the last quit, or empty when nothing is. */
  blockers: readonly QuitBlocker[];
  /** True while a flush is out, so the banner can say the Retry is working. */
  flushing: boolean;
}

const NOTHING: QuitState = { blockers: [], flushing: false };
let state: QuitState = NOTHING;
const listeners = new Set<() => void>();

function publish(next: QuitState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function subscribeQuit(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function quitState(): QuitState {
  return state;
}

/** A flush ask is out. The banner stays up while it runs, saying so. */
export function noteQuitFlushing(): void {
  publish({ blockers: state.blockers, flushing: true });
}

/** The quit was refused, and this is everything in the way of it. */
export function noteQuitBlocked(blockers: readonly QuitBlocker[]): void {
  publish({ blockers, flushing: false });
}

/** Nothing is in the way any more — the window is going, or the reader is. */
export function clearQuitBlocked(): void {
  publish(NOTHING);
}

/** Forget it. Tests only: a module-scope store outlives a test file. */
export function resetQuit(): void {
  publish(NOTHING);
}
