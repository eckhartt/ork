import { useEffect, useRef } from 'react';
import type { ServerEvent } from '@ork/core/types';
import { presenceStore } from '../canvas/presence.js';
import { hasChassis, listenForThisWindow } from '../data/chassis.js';
import { useOrk, type OrkConnection } from '../data/connection.js';
import { chassisInvoke } from '../launch/open.js';
import { repositoryTabStore } from '../tabs/registry.js';
import { FollowDebounce } from './attach.js';
import { followStore } from './follow.js';
import {
  LEGACY_WINDOW_REFUSAL,
  LOCAL_NAV_ANSWER,
  LOCAL_NAV_EVENT,
  localTarget,
  readLocalNavigation,
  type LocalNavigation,
  type LocalNavigationAnswer,
} from './localNav.js';
import { navigateTo, type NavPorts, type NavResult, type NavTarget } from './navigate.js';

/**
 * The window's navigation: one listener, above every repository.
 *
 * Mounted beside the switcher rather than inside the canvas, and that placement
 * is the ticket. A follow now *changes the selected repository*, so the thing
 * that performs one cannot live in the page that the switch unmounts — the old
 * `useZoomEvents`/`useFollowEvents` pair sat in `CanvasPage`, which is exactly
 * one repository's canvas and could only ever move tabs inside it.
 *
 * Three arrivals, and each is a different kind of thing:
 *
 * - **`attach`** — a fact about the fleet. Filtered by Follow, debounced 300 ms
 *   (`attach.ts`), and only then a navigation. Nothing here is a command and
 *   nothing acknowledges it.
 * - **`navigate`** — a command with a caller waiting. Performed, then answered
 *   by its ID: navigated, refused, or target invalid. Answering is not
 *   optional — the daemon's alternative is telling `ork zoom` it does not know
 *   what happened.
 * - **`presence`** — the picture, and the sequence that says whether this
 *   window has missed any of it.
 *
 * **Serialized.** Navigations run one at a time on a promise chain. Two at once
 * would race over the selected repository — each reads the open list, decides
 * where it is going, and moves — and the second one's `selectRepository` would
 * land on a window the first one is still arranging.
 */

/** The ports a driver navigates through, and the reason it is testable. */
export function portsFor(read: () => OrkConnection, wait?: NavPorts['sleep']): NavPorts {
  return {
    repos: () => read().repos,
    snapshotFor: (registration) => read().graphs.get(registration)?.snapshot ?? null,
    openRepository: (path) => read().openRepository(path),
    openGraph: (registration) => read().openGraph?.(registration) ?? false,
    selectRepository: (key) => read().selectRepository(key),
    tabsFor: (registration, at) => repositoryTabStore(registration, at),
    ...(wait ? { sleep: wait } : {}),
  };
}

export interface NavigationRuntime {
  /** One fleet or navigation event. */
  handle: (event: ServerEvent) => void;
  /**
   * One local zoom from this home's CLI (`01M44WRW8H`), answered through
   * `answer` by its navigation ID. Performed exactly as a daemon `navigate`
   * is — same queue, same rules, same camera lock — with the graph found or
   * opened by identity.
   */
  local: (request: LocalNavigation, answer: (result: LocalNavigationAnswer) => void) => void;
  /** Stop watching the toggle. */
  dispose: () => void;
  /** The follow debounce, exposed so a suite can ask whether one is pending. */
  debounce: FollowDebounce;
}

export interface NavigationRuntimeOptions {
  ports: NavPorts;
  /** Answer a navigation command by ID. */
  answer: (result: { navigation: string; outcome: NavResult['outcome']; reason: string | null }) => void;
  /** The fleet picture this window draws. */
  presence?: typeof presenceStore;
  /** The Follow toggle. Module scope in the app; injected in a suite. */
  follow?: typeof followStore;
  /** The window and the timer, for a suite that spends neither. */
  windowMs?: number;
  schedule?: (run: () => void, ms: number) => () => void;
  /** Perform one navigation. Injected so a suite can watch what was asked for. */
  perform?: (ports: NavPorts, target: NavTarget) => Promise<NavResult>;
  /**
   * Whether this window observes atc at all. False on a window on migrated
   * graphs: "Tether, untether, tethers, presence and Follow report
   * unsupported/unknown in v1" and "Automatic Follow is disabled"
   * (specification `01M44SZ5ZZ` §4, §8). Presence and attachment events are
   * then dropped unread — none can arrive there, and if one did, no
   * historical or stray report may ever move the window or paint liveness.
   */
  observation?: boolean;
}

/**
 * The whole driver as a plain object, with no React in it.
 *
 * A React component below wires this to the live connection; everything a
 * reader would want to check — what cancels a pending follow, what an explicit
 * zoom does to one, what a gap does to the presence table — is here and can be
 * driven by calling `handle`.
 */
export function createNavigationRuntime(opts: NavigationRuntimeOptions): NavigationRuntime {
  const presence = opts.presence ?? presenceStore;
  const follow = opts.follow ?? followStore;
  const perform = opts.perform ?? navigateTo;
  /** One navigation at a time, in arrival order. */
  let chain: Promise<unknown> = Promise.resolve();
  const run = (target: NavTarget, then?: (result: NavResult) => void): void => {
    chain = chain.then(async () => {
      const result = await perform(opts.ports, target);
      then?.(result);
    });
    // A navigation that threw must not poison the queue behind it.
    chain = chain.catch(() => {});
  };

  const debounce = new FollowDebounce({
    enabled: () => follow.on,
    go: (target) => run(target),
    ...(opts.windowMs !== undefined ? { windowMs: opts.windowMs } : {}),
    ...(opts.schedule ? { schedule: opts.schedule } : {}),
  });

  // "cancels a pending follow when Follow turns off". Told rather than polled:
  // nothing is running while a follow waits out its window.
  const unwatch = follow.watch((on) => {
    if (!on) debounce.cancel();
  });

  const observation = opts.observation ?? true;
  const handle = (event: ServerEvent): void => {
    if (event.type === 'presence' || event.type === 'attach') {
      if (!observation) return;
      const step = presence.apply(event);
      // A new listener generation is atc having gone away and come back. The
      // attachment a pending follow is holding was reported by a connection
      // that no longer exists, and nothing in the new one restates it —
      // "reconnect snapshots and re-enabling Follow do not synthesize
      // attachment".
      if (step.kind === 'reconnected') debounce.cancel();
      if (event.type === 'presence' && event.atc !== 'connected') debounce.cancel();
      if (event.type === 'attach') {
        debounce.offer({
          registration: event.registration,
          checkout: event.checkout,
          node: event.node,
          // A follow uses the anchored-tab rule: reuse the tab anchored at the
          // node preserving its viewport, otherwise spawn one and frame it.
          form: 'new-tab',
        });
      }
      return;
    }
    if (event.type === 'navigate') {
      // "Explicit zoom cancels a pending older automatic follow; later real
      // attachments can follow normally." The debounce keeps working — only
      // what is waiting in it is dropped.
      debounce.cancel();
      run(
        {
          registration: event.registration,
          checkout: event.checkout,
          node: event.id,
          form: event.form,
        },
        (result) =>
          opts.answer({
            navigation: event.navigation,
            outcome: result.outcome,
            reason: result.reason,
          }),
      );
    }
  };

  const local = (request: LocalNavigation, answer: (result: LocalNavigationAnswer) => void): void => {
    // An explicit zoom, like the daemon's: it cancels a pending follow.
    debounce.cancel();
    run(localTarget(request), (result) =>
      answer({ navigation: request.navigation, outcome: result.outcome, reason: result.reason }),
    );
  };

  return { handle, local, dispose: unwatch, debounce };
}

/**
 * The live wiring: one subscription for the window's lifetime.
 *
 * The connection is read through a ref rather than closed over, for the reason
 * every listener on this channel does it — the value takes a new identity on
 * every broadcast, and a subscription that listed it as a dependency would tear
 * itself down and rebuild on every graph change.
 */
export function NavigationDriver(): null {
  const ork = useOrk();
  const latest = useRef(ork);
  useEffect(() => {
    latest.current = ork;
  });

  useEffect(() => {
    const runtime = createNavigationRuntime({
      ports: portsFor(() => latest.current),
      answer: (result) => latest.current.answerNavigation(result),
      observation: latest.current.direct !== true,
    });
    const stop = latest.current.subscribe(runtime.handle);
    // Local zoom (`01M44WRW8H`): the chassis hands over `ork zoom` for a
    // migrated graph; only a window on remote profiles performs one.
    let disposed = false;
    const unlisten = hasChassis()
      ? listenForThisWindow<unknown>(LOCAL_NAV_EVENT, (payload) => {
          if (disposed) return;
          const request = readLocalNavigation(payload);
          if (request === null) return;
          const answer = (result: LocalNavigationAnswer) =>
            void chassisInvoke(LOCAL_NAV_ANSWER, { ...result }).catch(() => {});
          if (latest.current.direct === true) runtime.local(request, answer);
          else answer({ navigation: request.navigation, outcome: 'refused', reason: LEGACY_WINDOW_REFUSAL });
        })
      : null;
    return () => {
      disposed = true;
      stop();
      runtime.dispose();
      void unlisten?.then((off) => off());
    };
    // Once, for the window's life: the ref is what keeps it current.
  }, []);

  return null;
}
