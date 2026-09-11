import { useEffect, useState, type ReactNode } from 'react';
import { useOrk } from '../data/connection.js';
import {
  advanceView,
  INITIAL_VIEW,
  launchStateOf,
  repoName,
  type LaunchView,
} from './launchState.js';
import { WelcomePage } from './WelcomePage.js';

/**
 * The gate under the connection: where the repository stands decides what the
 * app is, and only `running` is the graph.
 *
 * It sits *under* `OrkProvider`, which is the other way round from the
 * multi-window build, and the reason is the whole shape of the cutover. A
 * window used to have a daemon of its own, so a window with no repository had
 * no daemon and no endpoint, and a connection mounted under it would have
 * retried a socket that was never going to answer. The service is the home's
 * now: a window with no repository joins it perfectly well, holds a live
 * session, and simply has nothing to subscribe to. The connection is therefore
 * the thing that *knows* whether a repository can be shown — it is the client
 * that opened it — so it has to be above the gate rather than inside it.
 */

/**
 * The view, from the connection's report.
 *
 * A transition rather than a function of the state alone because of `opening`:
 * the overlay dims what is *already* there, and only the view knows whether
 * that is the welcome page or a graph the user is still looking at.
 */
function useLaunchView(): LaunchView {
  const { repo } = useOrk();
  const [view, setView] = useState<LaunchView>(INITIAL_VIEW);
  const state = launchStateOf(repo);

  useEffect(() => {
    // Which repository is selected is not recorded here any more: the
    // connection writes it the moment the selection moves, synchronously, so
    // the tab registry and the draft store are already scoped by the time
    // anything mounts under this gate (`launch/repoScope.ts`).
    setView((current) => advanceView(current, state));
    // The state is derived and takes a fresh identity on every render, so the
    // dependency is its content rather than the object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(state)]);

  return view;
}

/** The overlay an open in flight puts over whatever was already there. Static:
 *  a webview that animates for the length of a daemon start is a webview
 *  burning frames on the one moment it has nothing else to do. */
function OpeningOverlay({ path }: { path: string }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/80">
      {/* On its own panel: the line has to stay legible over a canvas as well
          as over the welcome page, and dimming alone does not carry it. */}
      <div className="rounded-md border border-ink-700 bg-ink-900 px-4 py-3 text-center">
        <div className="text-sm text-ink-50">Opening {repoName(path)}…</div>
        <div className="mt-1 font-mono text-[11px] text-ink-400">{path}</div>
      </div>
    </div>
  );
}

/** The view, drawn: the surface, and the overlay over it. Split from the gate
 *  so what a launch state looks like can be rendered without a chassis. */
export function LaunchFrame({ view, children }: { view: LaunchView; children: ReactNode }) {
  return (
    <>
      {view.surface === 'graph' && children}
      {view.surface === 'welcome' && <WelcomePage failure={view.failure} />}
      {view.opening !== null && <OpeningOverlay path={view.opening} />}
    </>
  );
}

export function LaunchGate({ children }: { children: ReactNode }) {
  return <LaunchFrame view={useLaunchView()}>{children}</LaunchFrame>;
}
