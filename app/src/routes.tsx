import {
  Navigate,
  Outlet,
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { useOrk } from './data/connection.js';
import { CanvasPage } from './pages/CanvasPage.js';
import { validateCanvasSearch } from './pages/canvasSearch.js';
import { useDraftTransport } from './editor/drafts.js';
import { UnsavedDrafts } from './editor/UnsavedDrafts.js';
import { OfflineBanner } from './launch/OfflineBanner.js';
import { ROOT } from './data/graph.js';

/**
 * Routing rule (design doc §Build sequence 3): the URL addresses a location
 * in the graph — focused node, selection — because viewer deep links need
 * it. Workspace arrangement (panes, tabs) lives in local stores, never here.
 * Hash history: no server rewrites inside the Tauri webview.
 */

function Shell() {
  const { status, error, info } = useOrk();
  // The shell outlives every page and panel, which is exactly what unsaved
  // body text needs: saves, retries and the unload flush must keep working
  // after the editor that produced the text is gone.
  useDraftTransport();
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-ink-800 bg-ink-900 px-3 py-1.5 text-xs">
        <span className="font-semibold tracking-wide text-ink-50">ork</span>
        <span className="text-ink-400">{info ? info.branch : ''}</span>
        <span className="ml-auto flex items-center gap-1.5 text-ink-400">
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
      </header>
      {/* Under the header, over the page: the dot says the socket is down, and
          this says what can be done about it. */}
      {status === 'offline' && <OfflineBanner error={error} />}
      <UnsavedDrafts />
      <main className="min-h-0 flex-1">
        <Outlet />
      </main>
    </div>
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
  return (
    <CanvasPage focusId={nodeId} selectedId={sel ?? null} subtree={mode === 'subtree'} />
  );
}

const routeTree = rootRoute.addChildren([indexRoute, nodeRoute]);

export const router = createRouter({ routeTree, history: createHashHistory() });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
