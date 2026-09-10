import { useSyncExternalStore } from 'react';

/**
 * Follow ATC: whether this window moves itself when the fleet moves.
 *
 * **Application-wide, in memory, and on by default.** "Follow ATC is
 * application-wide, defaults on for a new UI lifetime, and remains in memory
 * across repository switches and daemon reconnect" (specification
 * `01M21RJYQP`, decision 8). Three properties, and each is a decision that was
 * made differently before this ticket:
 *
 * - **Application-wide**, so it is module scope rather than page state. It used
 *   to be per repository, keyed into `sessionStorage` beside the terminal's
 *   open flag — which made "follow atc" mean something different depending on
 *   which canvas happened to be in front, in a window that now navigates
 *   *between* repositories on atc's say-so. A control that stops the fleet
 *   moving this window has to mean the window.
 * - **In memory**, so it is not persisted at all. It survives a repository
 *   switch because it never lived in the repository, and it survives a daemon
 *   reconnect because a socket dropping is not a decision the reader made. It
 *   dies with the window, which is what "a new UI lifetime" says.
 * - **On by default**, and the default is the absence of a record rather than
 *   a stored `true`: nothing can make a window mysteriously start following,
 *   because there is nothing to read.
 *
 * The store is deliberately tiny and deliberately not a React context. The
 * navigation driver reads it at delivery from outside the tree, the rail reads
 * it through `useFollowEnabled`, and both see the same value because there is
 * only one.
 */
export class FollowStore {
  private enabled = true;
  private readonly listeners = new Set<() => void>();
  /** Called after every change — how the debounce learns it must cancel. */
  private readonly watchers = new Set<(on: boolean) => void>();

  get on(): boolean {
    return this.enabled;
  }

  set(on: boolean): void {
    if (this.enabled === on) return;
    this.enabled = on;
    for (const watch of [...this.watchers]) watch(on);
    for (const listener of [...this.listeners]) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Watch for changes from outside React.
   *
   * "The UI … cancels a pending follow when Follow turns off" (decision 8):
   * the debounce cannot poll the toggle, because the whole point of a pending
   * follow is that nothing is running while it waits. It has to be told.
   */
  watch(on: (enabled: boolean) => void): () => void {
    this.watchers.add(on);
    return () => this.watchers.delete(on);
  }
}

/**
 * The window's one answer. Module scope on purpose: a store created inside a
 * component would be destroyed by the repository switch it exists to outlive.
 */
export const followStore = new FollowStore();

/** The toggle, for the control that draws it. */
export function useFollowEnabled(): boolean {
  return useSyncExternalStore(
    followStore.subscribe,
    () => followStore.on,
    () => followStore.on,
  );
}
