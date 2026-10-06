import { useState } from 'react';
import {
  Navigate,
  Outlet,
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useRouter,
} from '@tanstack/react-router';
import { BuildStamp } from './data/build.js';
import { useOrk } from './data/connection.js';
import { CanvasPage } from './pages/CanvasPage.js';
import { validateCanvasSearch } from './pages/canvasSearch.js';
import { useDraftTransport } from './editor/drafts.js';
import { UnsavedDrafts } from './editor/UnsavedDrafts.js';
import { OfflineBanner } from './launch/OfflineBanner.js';
import { RemoteStatus } from './remote/RemoteStatus.js';
import { locationFromUrl } from './tabs/tabs.js';
import { TabStrip } from './tabs/TabStrip.js';
import { TabsProvider } from './tabs/useTabs.js';
import { SaveBanner } from './state/SaveBanner.js';
import { ROOT } from './data/graph.js';

/**
 * Routing rule (design doc §Build sequence 3): the URL addresses a location
 * in the graph — focused node, selection — because viewer deep links need
 * it. Arrangement (panes, tabs) lives in local stores, never here.
 * Hash history: no server rewrites inside the Tauri webview.
 *
 * With tabs (decision `01m11eymwk`) the URL MIRRORS the active tab rather than
 * owning it: the tab store holds the focus, selection and mode of every tab,
 * and the one on screen is the one the address bar describes. The rule above
 * is unchanged — view scope is still addressable, and the tab LIST is still
 * arrangement, which is why `validateCanvasSearch` drops `?tab=`.
 */

function Shell() {
  const { status, error, info, build, chassisBuild, stopped, reconnect, direct } = useOrk();
  /**
   * Where the first tab opens, read off the router ONCE.
   *
   * The store lives here rather than in the page because the tab strip belongs
   * under the header, and a store inside the outlet would be torn down by the
   * navigations it exists to survive. That puts it above the route match, so
   * the seed comes from the raw location rather than from the node route's
   * params — `locationFromUrl` is the whole of that reading, and it validates
   * the search half exactly as the route does.
   */
  const router = useRouter();
  const [seed] = useState(() => locationFromUrl(router.state.location));
  // The shell outlives every page and panel, which is exactly what unsaved
  // body text needs: saves, retries and the unload flush must keep working
  // after the editor that produced the text is gone.
  useDraftTransport();
  return (
    <TabsProvider at={seed}>
      <div className="flex h-full flex-col">
        <header className="flex items-center gap-3 border-b border-ink-800 bg-ink-900 px-3 py-1.5 text-xs">
          <span className="font-semibold tracking-wide text-ink-50">ork</span>
          <span className="text-ink-400">{info ? info.branch : ''}</span>
          {/* Which build this is, beside the socket's own state: the same
              stamp `ork version` prints, and the same verdict, from the app's
              side. A daemon still running from the build before the app was
              replaced is the thing worth seeing here. */}
          <span className="ml-auto flex min-w-0 items-center gap-3">
            <BuildStamp chassis={chassisBuild} daemon={build} />
            <span className="flex shrink-0 items-center gap-1.5 text-ink-400">
            <span
              className="inline-block h-2 w-2 rounded-full"
              style={{
                // The socket, not a node: the green is the one this app draws
                // anything live in, and waiting is plain ink. It used to borrow
                // the `idea` status colour, which stopped existing when statuses
                // became per-type vocabulary — a token this dot had no business
                // depending on in the first place.
                background:
                  status === 'online'
                    ? 'var(--color-status-active)'
                    : status === 'connecting'
                      ? 'var(--color-ink-400)'
                      : 'var(--color-danger)',
              }}
            />
              {status}
            </span>
          </span>
        </header>
        {/* The window's views over the one canvas. Under the header and above
            the outlet, per the ruling: the strip has to outlive every
            navigation the tabs make, and it is chrome for the whole window
            rather than for the page inside it. */}
        <TabStrip />
        {/* Under the header, over the page: the dot says the socket is down, and
            this says what can be done about it. */}
        {status === 'offline' && !direct && <OfflineBanner error={error} stopped={stopped} onReconnect={reconnect} />}
        {/* A direct window's own report: stale cache, unavailable, uncertain
            writes under their IDs, and publication as the service states it. */}
        <RemoteStatus />
        {/* What could not be stored, and the Retry for it. Beside the
            unsaved-text banner because they are the same promise about two
            different things: nothing is reported saved that is not. */}
        <SaveBanner />
        <UnsavedDrafts />
        <main className="min-h-0 flex-1">
          <Outlet />
        </main>
      </div>
    </TabsProvider>
  );
}

const rootRoute = createRootRoute({
  component: Shell,
  notFoundComponent: () => <div className="p-8 text-ink-400">nothing here</div>,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => <Navigate to="/n/$nodeId" params={{ nodeId: ROOT }} search={{}} />,
});

/**
 * Two params, both about where you are in the graph: what is selected, and
 * whether the focused node is the whole canvas. The shape and the validation
 * are `pages/canvasSearch.ts`, which is also what every navigation is built
 * from — one definition of the URL, testable without a router.
 */
const nodeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'n/$nodeId',
  validateSearch: validateCanvasSearch,
  component: NodeRouteComponent,
});

function NodeRouteComponent() {
  const { nodeId } = nodeRoute.useParams();
  const { sel, mode } = nodeRoute.useSearch();
  // The address bar's own answer, handed over whole. The page draws the ACTIVE
  // TAB and keeps the two in agreement; this is one half of that agreement.
  return <CanvasPage url={{ focus: nodeId, sel: sel ?? null, mode: mode ?? null }} />;
}

const routeTree = rootRoute.addChildren([indexRoute, nodeRoute]);

export const router = createRouter({ routeTree, history: createHashHistory() });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
