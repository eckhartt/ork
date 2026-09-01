import { useEffect, useRef } from 'react';
import type { ServerEvent } from '@ork/core/types';
import { repoScopedKey } from '../launch/repoScope.js';
import type { FollowStep, TabId } from '../tabs/tabs.js';
import type { CameraEvent } from './camera.js';
import { frameNode, neighbourhoodTab, type ZoomTab } from './zoom.js';

/**
 * `follow` arriving from the daemon — atc switching this window's tab.
 *
 * The user attached to a session in atc; the daemon joined it against the
 * tether table, debounced the burst, and broadcast the node. This module is
 * the app's whole answer (spec `01m1ed8t8t`, section "Follow"): the follow
 * toggle that gates it, and the listener that turns the event into the
 * raise-or-spawn transition — and into nothing else.
 *
 * **Raise-or-spawn.** The decision itself is `followStep` in `tabs/tabs.ts`,
 * a pure function over tab state: anchor equality alone, first match in
 * strip order. A hit is activated with `setActive` and NOTHING is framed —
 * the tab keeps its camera exactly where the reader left it, and a hit that
 * is already active is a no-op. Only a miss spawns: the same tab
 * `ork zoom --new-tab` opens (`neighbourhoodTab` — the one spawn path, with
 * a fourth caller rather than a second path), and THEN the explicit
 * anchor-framing intent (`frameNode`, the node menu's own event). The
 * ordering is load-bearing: `openTab`'s own focus-change lands on the root
 * and resolves to frame-all, so the anchor frame must come second or the
 * new tab arrives pointed at the whole graph.
 *
 * **Camera lock is never consulted.** Raising an existing tab frames nothing,
 * so there is no intent for a lock to veto; a freshly spawned tab is born
 * unlocked, exactly as with `--new-tab`. The one control that stops atc
 * moving this window is the follow toggle below.
 */

// ── the toggle's persistence ─────────────────────────────────────────────

/** What the follow toggle is stored under. Never used bare — see `followKey`. */
export const FOLLOW_KEY = 'ork:follow';

/**
 * The key for one repo's answer. Its OWN key, outside the versioned tab
 * store: the toggle is per window and per repo, not part of what a tab is,
 * and a tab-store version bump must not eat it. `sessionStorage`, so it
 * survives the reload `reload_root` does on a repo switch and dies with the
 * app — the same lifetime the terminal pane's open state uses next door.
 */
export function followKey(repo: string | null): string {
  return repoScopedKey(FOLLOW_KEY, repo);
}

/**
 * Whether this window follows atc. Default ON — and stored such that only a
 * deliberate OFF is ever remembered: anything but the literal `'off'` reads
 * as ON, so a stale or garbled value cannot make a window mysteriously START
 * following; it can only fail to remember that it was told to stop.
 */
export function readFollowEnabled(
  store: Pick<Storage, 'getItem'> | undefined | null,
  repo: string | null,
): boolean {
  try {
    return store?.getItem(followKey(repo)) !== 'off';
  } catch {
    return true;
  }
}

/**
 * Remember the toggle. ON removes the key rather than writing a value — the
 * default needs no record, and the only thing this store ever holds is the
 * deliberate OFF the reader asked for.
 */
export function writeFollowEnabled(
  store: Pick<Storage, 'setItem' | 'removeItem'> | undefined | null,
  repo: string | null,
  on: boolean,
): void {
  try {
    if (on) store?.removeItem(followKey(repo));
    else store?.setItem(followKey(repo), 'off');
  } catch {
    // A webview with storage denied still follows; it just forgets an OFF on
    // reload. Never worth an exception out of a click handler.
  }
}

// ── the listener ─────────────────────────────────────────────────────────

export interface FollowHandlers {
  /** The window's follow toggle, read at delivery. OFF stops all of it. */
  enabled: () => boolean;
  /** Whether this id is a node of the current graph. */
  knows: (id: string) => boolean;
  /** The raise-or-spawn decision — `followStep` over the live tab state. */
  step: (anchor: string) => FollowStep;
  /** Show a tab that is already open — the store's `setActive`. */
  activate: (id: TabId) => void;
  /** The app's one spawn path — the same handler the zoom wiring uses. */
  openTab: (at: ZoomTab) => void;
  /** The camera channel's raiser. */
  raise: (event: CameraEvent) => void;
}

export interface FollowEventsInput extends FollowHandlers {
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
}

/**
 * The listener the subscription installs — a plain function, like
 * `zoomListener`, so a test can drive it without a React tree behind it.
 *
 * A follow on an id the graph does not know is inert, for the reason a zoom's
 * is: the tether outlived the node (archived, or gone in a sync), and
 * spawning a tab on it would hand the reader an empty canvas to close.
 */
export function followListener(current: () => FollowHandlers) {
  return (event: ServerEvent): void => {
    if (event.type !== 'follow') return;
    const { enabled, knows, step, activate, openTab, raise } = current();
    if (!enabled()) return;
    if (!knows(event.id)) return;
    const outcome = step(event.id);
    switch (outcome.kind) {
      case 'none':
        return;
      case 'raise':
        activate(outcome.id);
        return;
      case 'spawn':
        // The tab first, the frame second — the load-bearing order: every
        // store method acts on whatever tab is active when it is called, and
        // the openTab pathway's own focus-change resolves to frame-all, so a
        // frame raised before (or not at all) leaves the new tab on the
        // whole graph instead of the anchor.
        openTab(neighbourhoodTab(event.id));
        raise(frameNode(event.id));
        return;
    }
  };
}

/**
 * Subscribe once and stay subscribed — the same ref pattern as
 * `useZoomEvents`, on the same channel, for the same reason: the handlers
 * take a new identity every broadcast, and the subscription must not.
 */
export function useFollowEvents(input: FollowEventsInput): void {
  const latest = useRef(input);
  useEffect(() => {
    latest.current = input;
  });

  useEffect(() => latest.current.subscribe(followListener(() => latest.current)), []);
}
