/**
 * The tab list, to and from the document local state stores.
 *
 * This used to be a `sessionStorage` reader and writer, and the lifetime that
 * came with it: a window that reloaded kept its tabs, and an app that
 * restarted opened one tab at the boot route. Local state ends that
 * (specification `01M21RJYQP`, decision 6) — the tab list is durable now, per
 * *registration*, and it comes back after a quit.
 *
 * What is left here is the conversion, and only the conversion: this module
 * turns the store's state into the core serializer's document and back. The
 * strictness lives in `@ork/core`'s `viewState`, which is what the daemon
 * validates with; the transport lives in `state/arrangement.ts`. Keeping the
 * three apart is what stops the page and the daemon disagreeing about a shape
 * — there is one definition of it and both sides call it.
 *
 * What comes back is deliberately less than what went out, and each exclusion
 * is a thing you were in the *middle* of rather than a thing you arranged:
 *
 * - the camera **lock** is dropped — "on restart/reload, camera locks reset
 *   off" (decision 7), and a lock that survived would be a canvas that had
 *   mysteriously stopped following its focus;
 * - the pending camera **request** is dropped, because it is a move that was
 *   asked for in a drawing that no longer exists;
 * - `filter.edits` restarts at zero, because it counts gestures made this
 *   session — a restored counter would be a filter gesture nobody made, and
 *   the canvas would frame it.
 *
 * The **viewport** does come back, so switching between restored tabs still
 * puts each one where it was. The active tab's own viewport is not re-applied
 * on load: a restart frames the focus through the existing initial-load camera
 * contract, and "inactive saved viewports apply when selected" is the other
 * half of that same rule.
 */

import { SNAPSHOT_VERSION, type StoredFilter, type TabSnapshot } from '@ork/core/types';
import {
  DEFAULT_HOPS,
  NO_FILTER,
  TOUCHED_WINDOWS,
  type FilterState,
  type Neighbourhood,
  type NeighbourhoodHops,
} from '../canvas/filter.js';
import { initialTabs, newTab, type CanvasLocation, type Tab, type TabsState } from './tabs.js';

function storeFilter(predicates: FilterState): StoredFilter {
  return {
    // Sorted, so a filter that keeps the same nodes is the same document — and
    // a document that has not changed is a save that does not go out. Sets do
    // not survive JSON at all, which is why these are arrays.
    statuses: [...predicates.statuses].sort(),
    types: [...predicates.types].sort(),
    needsMe: predicates.needsMe,
    frontier: predicates.frontier,
    touchedWithin: predicates.touchedWithin,
    text: predicates.text,
    neighbourhood: predicates.neighbourhood
      ? { anchor: predicates.neighbourhood.anchor, hops: predicates.neighbourhood.hops }
      : null,
  };
}

/** The store's state as the document that will be stored. */
export function toSnapshot(state: TabsState): TabSnapshot {
  return {
    v: SNAPSHOT_VERSION,
    tabs: state.tabs.map((tab) => ({
      id: tab.id,
      focus: tab.focus,
      sel: tab.sel,
      mode: tab.mode,
      viewport: tab.viewport,
      filter: storeFilter(tab.filter.predicates),
    })),
    activeId: state.activeId,
    mru: [...state.recent],
  };
}

/**
 * A stored depth, narrowed to one the stepper offers.
 *
 * The anchor decides whether there is an axis at all; a depth outside the
 * stepper's range is a document a hand or a later build wrote, and the default
 * is a better answer to "how near" than throwing the ask away. The *shape* was
 * already refused at the persistence boundary — this is the last narrowing,
 * from a whole number to the three the control can draw.
 */
function readNeighbourhood(stored: StoredFilter['neighbourhood']): Neighbourhood | null {
  if (stored === null) return null;
  const hops: NeighbourhoodHops =
    stored.hops === 1 || stored.hops === 2 || stored.hops === 3 ? stored.hops : DEFAULT_HOPS;
  return { anchor: stored.anchor, hops };
}

function readFilter(stored: StoredFilter): FilterState {
  return {
    ...NO_FILTER,
    statuses: new Set(stored.statuses),
    types: new Set(stored.types),
    needsMe: stored.needsMe,
    frontier: stored.frontier,
    // Only the three the control offers survive: a stored 14 is not a window
    // any gesture could have set, and `any` is the honest reading.
    touchedWithin: TOUCHED_WINDOWS.find((days) => days === stored.touchedWithin) ?? null,
    text: stored.text,
    neighbourhood: readNeighbourhood(stored.neighbourhood),
  };
}

/**
 * The tab list this window opens with: the stored one, or one fresh tab at
 * `at`.
 *
 * A snapshot that could not be read is `null` here — refused at the
 * persistence boundary and preserved in the row — and one fresh tab is what a
 * window with nothing stored gets, which is the same window either way.
 */
export function fromSnapshot(snapshot: TabSnapshot | null, at: CanvasLocation): TabsState {
  if (snapshot === null || snapshot.tabs.length === 0) return initialTabs(at);
  const tabs: Tab[] = snapshot.tabs.map((stored) => ({
    ...newTab(stored.id, { focus: stored.focus, sel: stored.sel, mode: stored.mode }),
    filter: { predicates: readFilter(stored.filter), edits: 0 },
    viewport: stored.viewport,
  }));
  const ids = new Set(tabs.map((tab) => tab.id));
  const activeId = ids.has(snapshot.activeId) ? snapshot.activeId : tabs[0]!.id;
  const recent = snapshot.mru.filter((id) => ids.has(id) && id !== activeId);
  // `seq` restarts: camera serials only have to be unique among the requests
  // alive at one moment, and no request survives a restart.
  return { tabs, activeId, recent, seq: 0 };
}
