import { useEffect, useState, type ReactNode } from 'react';
import { hasChassis, listenForThisWindow } from '../data/chassis.js';
import { setCurrentRepo } from './repoScope.js';
import {
  advanceView,
  INITIAL_VIEW,
  NO_REPO,
  repoName,
  type LaunchState,
  type LaunchView,
} from './launchState.js';
import { WelcomePage } from './WelcomePage.js';

/**
 * The gate above the providers: the launch state decides what the app is, and
 * only `running` is the graph.
 *
 * It sits above `OrkProvider` on purpose. A repo that never opened has no
 * daemon and no endpoint, so a connection mounted under it would retry a
 * socket that was never going to answer, badge the dock with the danger glyph
 * and hang an offline banner over a page whose whole message is "open a repo".
 * Not mounting it is what makes the welcome page quiet.
 */

/** Every launch transition the chassis makes, as it emits them. */
const LAUNCH_EVENT = 'ork:launch-state';

export interface LaunchWatchHooks {
  /** Where the chassis stands right now — the `launch_state` command. */
  read: () => Promise<LaunchState>;
  /** Follow the transitions, resolving the way to stop. */
  listen: (onState: (state: LaunchState) => void) => Promise<() => void>;
  onState: (state: LaunchState) => void;
}

/**
 * Follow the chassis, and return the disposer.
 *
 * Two orderings decide this. The listener is registered before the state is
 * read, so a transition landing between the two is seen rather than missed;
 * and once a transition has been seen the read's answer is dropped, because
 * it was taken earlier and applying it would walk the page back to a state the
 * chassis has already left.
 *
 * Disposal is checked after every await for the reason `openConnection` gives
 * next door: StrictMode mounts twice on every development load, so a disposer
 * landing while `listen` is still in flight is the default rather than an edge
 * case — and a listener nobody holds a reference to goes on driving an
 * unmounted tree.
 */
export function watchLaunchState(hooks: LaunchWatchHooks): () => void {
  let disposed = false;
  let pushed = false;
  let unlisten: (() => void) | null = null;

  void (async () => {
    try {
      const stop = await hooks.listen((state) => {
        pushed = true;
        if (!disposed) hooks.onState(state);
      });
      if (disposed) stop();
      else unlisten = stop;

      const state = await hooks.read();
      if (!disposed && !pushed) hooks.onState(state);
    } catch {
      // A chassis that cannot be asked has opened nothing, which is its own
      // default state — and the welcome page is the one surface that needs
      // nothing from it to be useful.
      if (!disposed) hooks.onState(NO_REPO);
    }
  })();

  return () => {
    disposed = true;
    unlisten?.();
  };
}

function useLaunchView(): LaunchView | null {
  // Null the whole way through outside the chassis: there is no launch state
  // to have, and the gate must stand aside rather than guess at one.
  const [view, setView] = useState<LaunchView | null>(() => (hasChassis() ? INITIAL_VIEW : null));

  useEffect(() => {
    if (!hasChassis()) return;
    return watchLaunchState({
      read: async () => {
        const { invoke } = await import('@tauri-apps/api/core');
        return invoke<LaunchState>('launch_state');
      },
      // This window's transitions and no other window's: every workspace has
      // a launch state of its own, and they all ride the same event name.
      listen: async (onState) => listenForThisWindow<LaunchState>(LAUNCH_EVENT, onState),
      onState: (state) => {
        // Recorded before the render, so a store key read by anything mounting
        // under the gate already names the repo it belongs to.
        setCurrentRepo(state.state === 'running' ? state.path : null);
        setView((current) => advanceView(current ?? INITIAL_VIEW, state));
      },
    });
  }, []);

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
  const view = useLaunchView();
  // Browser dev against a manual daemon (?port&token, or Vite env): there is
  // no chassis and no launch state, so the graph mounts exactly as it always
  // has and discovery answers for itself.
  if (view === null) return <>{children}</>;
  return <LaunchFrame view={view}>{children}</LaunchFrame>;
}
