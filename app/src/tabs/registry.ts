/**
 * One tab store per registration, held outside React.
 *
 * A window shows one repository at a time and switches between the ones it has
 * open; the store of the repository that is *not* on screen has to survive that
 * — "drafts and tab lists are keyed by registration and node in memory and
 * outlive canvas mounting" (specification `01M21RJYQP`, decision 7). A store
 * created inside the page would be torn down by the very switch it is supposed
 * to survive, so the registry is module scope, the way the draft store next
 * door is.
 *
 * Keyed by registration, which is also what makes the aliasing hazard
 * impossible: two independent clones can hold nodes with the same IDs, and a
 * tab list keyed by anything they share would put one repository's focus in the
 * other's canvas.
 *
 * A closed repository keeps its store. Reopening it is meant to bring the
 * reader back to what they were looking at, and the cost of remembering is one
 * small object per repository opened in this window's lifetime. Durable
 * restoration across restarts is the next ticket's (`01M21W86W9`); this is the
 * window's own memory.
 */

import { restoredView } from '../state/arrangement.js';
import { fromSnapshot } from './persist.js';
import { createTabStore, initialTabs, type CanvasLocation, type TabStore } from './tabs.js';

const stores = new Map<string, TabStore>();

/**
 * This registration's tab store, made at `at` the first time it is asked for.
 *
 * `seed` is how a store is given something other than one fresh tab — the
 * reader of a persisted list hands it in, and everything else lets it default.
 * It is consulted only on creation: a store that exists is the truth about
 * where its reader is, and re-seeding it would throw that away on every switch.
 */
export function tabStoreFor(
  registration: string,
  at: CanvasLocation,
  seed?: () => TabStore,
): TabStore {
  const existing = stores.get(registration);
  if (existing !== undefined) return existing;
  const store = seed?.() ?? createTabStore(initialTabs(at));
  stores.set(registration, store);
  return store;
}

/** Whether this registration already has a store — a test's question, and the
 *  seeding decision's. */
export function hasTabStore(registration: string): boolean {
  return stores.has(registration);
}

/** Forget one registration's store. Nothing in the app calls this: a closed
 *  repository keeps its tabs for a reopen. It is here so a test can start from
 *  a known registry rather than from whatever ran before it. */
export function dropTabStore(registration: string): void {
  stores.delete(registration);
}

/** Forget every store. Tests only, for the same reason. */
export function clearTabStores(): void {
  stores.clear();
}

/**
 * This registration's tab store, seeded from what local state held for it.
 *
 * The one way a tab store is made, and it has to be: a store made without this
 * seed is a repository that has forgotten its tabs, and whichever caller made
 * it first wins. Before the follow ticket only the provider made stores, and
 * the seed lived there; the navigation driver now makes one for a repository
 * the reader has never selected — following atc into it — and a plain
 * `tabStoreFor` there would have quietly replaced the reader's restored
 * arrangement with one fresh tab.
 *
 * `at` is where the first tab opens for a repository with nothing stored. The
 * provider reads it off the URL; a driver navigating into a repository nobody
 * has looked at yet has no URL to read and passes the root.
 */
export function repositoryTabStore(registration: string, at: CanvasLocation): TabStore {
  return tabStoreFor(registration, at, () =>
    createTabStore(fromSnapshot(restoredView(registration)?.tabs ?? null, at)),
  );
}
