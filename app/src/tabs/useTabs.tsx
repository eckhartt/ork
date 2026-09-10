/**
 * The tab store's React binding — a provider, a subscription, and the two
 * projections the page reads: the active tab, and its camera.
 *
 * Thin on purpose. What a tab is and how it changes is `tabs.ts`, which knows
 * nothing about React; this file is the part that cannot be tested by calling
 * a function, so there is as little of it as possible.
 */

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useNavigate } from '@tanstack/react-router';
import type { CameraChannel } from '../canvas/camera.js';
import { currentRepo } from '../launch/repoScope.js';
import { canvasNavigation } from '../pages/canvasSearch.js';
import { fromSnapshot, toSnapshot } from './persist.js';
import { restoredView, saveTabs } from '../state/arrangement.js';
import { tabStoreFor } from './registry.js';
import {
  activeTab,
  createTabStore,
  locationOf,
  reconcile,
  type CanvasLocation,
  type Tab,
  type TabStore,
  type TabsState,
} from './tabs.js';

const TabsContext = createContext<TabStore | null>(null);

/**
 * The window's tabs.
 *
 * Mounted in the shell rather than in the page: the tab strip belongs under
 * the header, above the outlet, and a store created inside the page would be
 * torn down by the very navigations it is supposed to survive.
 *
 * `at` is the location the first tab opens on, read once. Seeding from the URL
 * rather than from the root is what keeps a deep link from painting the wrong
 * canvas for a commit — see `initialTabs`.
 *
 * Where this window's tabs come FROM is `persist.ts`: a reload of the same
 * window gets its tab list back, and a fresh app gets one tab at `at`. The
 * read is in the lazy initializer for the same reason the seed is — the store
 * has to be right on the first render, or the window paints a canvas it is
 * about to replace.
 */
export function TabsProvider({ at, children }: { at: CanvasLocation; children: ReactNode }) {
  // One store per registration, held outside React by `registry.ts`. A window
  // switches between the repositories it has open without reloading, so the
  // store of the repository being switched *to* has to be the one its reader
  // left — and a store created here would be torn down by that switch
  // (specification `01M21RJYQP`, decision 7).
  const repo = currentRepo();
  // Seeded from what local state held for THIS registration, read by the
  // connection before the repository was ever selected — so the first render
  // is the reader's own arrangement rather than a fresh tab that is about to
  // be replaced. A repository with nothing stored, or whose stored snapshot
  // was refused, gets one tab at `at`.
  const store = tabStoreFor(repo ?? '', at, () =>
    createTabStore(fromSnapshot(repo === null ? null : (restoredView(repo)?.tabs ?? null), at)),
  );

  /**
   * Write the list back on every change a restart would be able to see.
   *
   * Subscribed rather than driven from the gestures, so there is one writer
   * and nothing to forget: a transition added later persists by existing. The
   * cost of that is being called for changes that are not persisted at all —
   * a camera request raised and settled, a lock toggled — so the guard is the
   * serialized document itself. Comparing what would be WRITTEN is the only
   * comparison that cannot drift from what `toSnapshot` actually keeps, and it
   * is what keeps a divider drag (which raises a `region-refit` per frame)
   * from queueing a save per frame.
   *
   * The first call is deliberately NOT saved: the seed above is what was just
   * read back, and writing it out again would be a window telling the daemon
   * what the daemon told it. What goes out is what the reader changed.
   */
  useEffect(() => {
    if (repo === null) return;
    let written = JSON.stringify(toSnapshot(store.getState()));
    return store.subscribe(() => {
      const snapshot = toSnapshot(store.getState());
      const next = JSON.stringify(snapshot);
      if (next === written) return;
      written = next;
      saveTabs(repo, snapshot);
    });
  }, [store, repo]);

  return <TabsContext.Provider value={store}>{children}</TabsContext.Provider>;
}

/** The store itself — every gesture that writes a tab goes through this. */
export function useTabStore(): TabStore {
  const store = useContext(TabsContext);
  if (!store) throw new Error('no TabsProvider above this component');
  return store;
}

/** Every tab, and which is active. Re-renders on any change to any of them. */
export function useTabsState(): TabsState {
  const store = useTabStore();
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

/** The tab on screen. What the canvas and the panel are a picture of. */
export function useActiveTab(): Tab {
  return activeTab(useTabsState());
}

/**
 * The active tab's camera, in the shape every consumer already takes.
 *
 * The three methods come straight off the store, which binds them to whatever
 * tab is active at the moment they are CALLED. That is what keeps their
 * identity stable for the life of the window — `raise` is called from effects,
 * and one that changed whenever the lock or the tab did would re-run them.
 */
export function useTabCamera(): CameraChannel {
  const store = useTabStore();
  const { camera } = useActiveTab();
  return useMemo(
    () => ({
      request: camera.request,
      locked: camera.locked,
      raise: store.raiseCamera,
      settle: store.settleCamera,
      setLocked: store.setCameraLock,
    }),
    [camera.request, camera.locked, store],
  );
}

/**
 * Keep the address bar and the active tab in agreement.
 *
 * Both sides move. The reader clicks a card, and the tab moves; the reader
 * hits back or follows a breadcrumb `<Link>`, and the URL moves. `reconcile`
 * decides which happened by remembering the last location the two agreed on,
 * and this hook does the one thing it names.
 *
 * A LAYOUT effect, not an ordinary one. An adopt re-renders the page — for the
 * commit before it, the canvas is still drawn at the old location — and an
 * effect that ran after paint would show that commit. Running before paint
 * makes the correction invisible, which is what "the URL mirrors the active
 * tab" has to look like.
 */
export function useUrlMirror(url: CanvasLocation): void {
  const store = useTabStore();
  const navigate = useNavigate();
  const here = locationOf(useActiveTab());
  /** The last location the URL and the tab were known to agree on. */
  const mirrored = useRef<CanvasLocation | null>(null);

  useLayoutEffect(() => {
    const step = reconcile(mirrored.current, url, here);
    if (step.kind === 'idle') {
      // Still worth recording: the two agree, and this is the agreement the
      // next reconcile measures a divergence against.
      mirrored.current = url;
      return;
    }
    mirrored.current = step.at;
    if (step.kind === 'adopt') {
      store.goTo(step.at);
    } else {
      const nav = canvasNavigation(step.at.focus, { sel: step.at.sel, mode: step.at.mode });
      void navigate({ to: nav.to, params: nav.params, search: nav.search });
    }
    // The fields rather than the objects: both are rebuilt every render.
  }, [url.focus, url.sel, url.mode, here.focus, here.sel, here.mode, store, navigate]);
}
