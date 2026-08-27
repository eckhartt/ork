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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useNavigate } from '@tanstack/react-router';
import type { CameraChannel } from '../canvas/camera.js';
import { canvasNavigation } from '../pages/canvasSearch.js';
import {
  activeTab,
  createTabStore,
  initialTabs,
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
 */
export function TabsProvider({ at, children }: { at: CanvasLocation; children: ReactNode }) {
  const [store] = useState(() => createTabStore(initialTabs(at)));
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
