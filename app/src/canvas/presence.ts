import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import type { AtcWireState, PresenceTether, ServerEvent } from '@ork/core/types';
import { currentRepo } from '../launch/repoScope.js';

/**
 * `presence` arriving from the daemon — the live fleet, on the graph.
 *
 * The daemon broadcasts the whole picture every time (spec `01m1ed8t8t`,
 * section "Presence"): tri-state atc health plus the full tether table,
 * throttled, and once to each window on connect. This module is the app's
 * whole answer: the store that holds the latest picture, the three-way state
 * collapse, and the hooks the canvas reads it through.
 *
 * **The window decides what renders.** The table is transmitted in every
 * connection state, disconnection included — and while `atc` is not
 * `connected` it is kept, not trusted, so `entryFor` answers null for every
 * node and no dot or chip renders anywhere. The one thing that still reads
 * the wire then is the follow control's health, which is exactly the element
 * that has to say WHY the dots went away.
 *
 * **Nothing animates.** The dot is a static colour change — no pulse, no
 * transition — per the standing canvas rule (the WKWebView spike). The class
 * string below is swept by a test for the same reason the camera's durations
 * are pinned at zero.
 */

// ── the vocabulary ───────────────────────────────────────────────────────

/**
 * atc's state vocabulary collapsed to the three classes the canvas draws.
 * The raw string appears as text only in the node menu's chip.
 */
export type PresenceClass = 'working' | 'needs-attention' | 'idle';

/**
 * The collapse, ruled in `01m1eb007s`: `running` is working (calm),
 * `needs_you` is needs-attention (hot — the one state that matters, a worker
 * stuck on a prompt), and `done` AND anything unrecognized land on idle.
 * Unrecognized-to-idle is the forward-compatibility arm: a state atc grows
 * tomorrow renders as a neutral dot rather than as nothing or a crash.
 */
export function collapseState(state: string): PresenceClass {
  if (state === 'running') return 'working';
  if (state === 'needs_you') return 'needs-attention';
  return 'idle';
}

/** The dot's colours: calm, hot, neutral. Static — colour is the whole signal. */
export const PRESENCE_DOT_COLOR: Record<PresenceClass, string> = {
  working: 'var(--color-status-active)',
  'needs-attention': 'var(--color-needs-me)',
  idle: 'var(--color-ink-500)',
};

/** What the dot's tooltip says — the collapsed vocabulary, never the raw string. */
export const PRESENCE_DOT_TITLE: Record<PresenceClass, string> = {
  working: 'an atc session is working this node',
  'needs-attention': 'the atc session on this node needs you',
  idle: 'the atc session on this node is idle',
};

/**
 * The dot's classes, exported so the no-animation sweep can read them: static
 * paint, no `animate-*`, no `transition`, no pulse.
 */
export const PRESENCE_DOT_CLASS =
  'pointer-events-auto absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full border border-ink-950';

// ── the store ────────────────────────────────────────────────────────────

export interface PresenceEntry {
  /** atc's raw state string — menu-chip text, and the collapse's input. */
  state: string;
  /** The session's last message line, verbatim. Menu-chip text only. */
  lastMsg: string;
}

/**
 * The latest presence picture, outside React: `useSyncExternalStore` reads it
 * per node, so a lastMsg tick on one session re-renders that node's card and
 * nothing else — a chatty fleet must not cost the whole canvas a render every
 * quarter second.
 *
 * Entry identity is preserved across applies when nothing in the entry
 * changed, which is what makes `entryFor` a legal `getSnapshot`.
 *
 * **The table is keyed by registration first.** One daemon serves every open
 * repository and one atc listener serves every tether, so this picture is the
 * whole machine's: two independent clones hold nodes with identical IDs, and a
 * store keyed on the node alone would draw one repository's worker on the
 * other's canvas. The selected registration is the one that is read from —
 * `currentRepo()`, which the connection writes synchronously whenever the
 * selection moves — and rows belonging to other repositories are kept, because
 * a repository switch must show its own dots without waiting for a new event.
 */
export class PresenceStore {
  private atcState: AtcWireState = 'never';
  private table = new Map<string, Map<string, PresenceEntry>>();
  private listeners = new Set<() => void>();

  /** The daemon's atc health — `never` until a presence event says otherwise. */
  get atc(): AtcWireState {
    return this.atcState;
  }

  /**
   * The presence of one node **of the selected repository**, or null — null
   * for an untethered node, for a node of another repository, and for EVERY
   * node while atc is not connected: the table is unverified then, and stale
   * liveness shown as live is worse than none.
   */
  entryFor(node: string): PresenceEntry | null {
    if (this.atcState !== 'connected') return null;
    const repo = currentRepo();
    if (repo === null) return null;
    return this.table.get(repo)?.get(node) ?? null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Ingest one wire event. Everything but `presence` is not ours. */
  apply(event: ServerEvent): void {
    if (event.type !== 'presence') return;
    const next = new Map<string, Map<string, PresenceEntry>>();
    for (const tether of event.tethers as PresenceTether[]) {
      const previous = this.table.get(tether.registration)?.get(tether.node);
      let repo = next.get(tether.registration);
      if (repo === undefined) {
        repo = new Map<string, PresenceEntry>();
        next.set(tether.registration, repo);
      }
      repo.set(
        tether.node,
        previous && previous.state === tether.state && previous.lastMsg === tether.lastMsg
          ? previous
          : { state: tether.state, lastMsg: tether.lastMsg },
      );
    }
    this.atcState = event.atc;
    this.table = next;
    for (const listener of this.listeners) listener();
  }
}

// ── the hooks ────────────────────────────────────────────────────────────

/**
 * How the canvas's cards reach the page's one store without threading a prop
 * through xyflow's node data — which would put presence into the layout
 * memo's inputs and re-lay the graph out on every lastMsg tick. The default
 * is an empty store, so a card rendered outside the provider (a test, a
 * storybook) simply draws no dot.
 */
export const PresenceContext = createContext<PresenceStore>(new PresenceStore());

/** The follow control's health — the page reads this beside the rail. */
export function usePresenceHealth(store: PresenceStore): AtcWireState {
  // The third argument serves static renders (the test suite's markup
  // sweeps); it reads the same store, so the two can never disagree.
  return useSyncExternalStore(
    store.subscribe,
    () => store.atc,
    () => store.atc,
  );
}

/**
 * One node's presence, live. `null` id is the mounted-but-idle case — a menu
 * chrome with no menu open — and reads as no presence without conditional
 * hooks.
 */
export function useNodePresence(id: string | null): PresenceEntry | null {
  const store = useContext(PresenceContext);
  const read = () => (id === null ? null : store.entryFor(id));
  return useSyncExternalStore(store.subscribe, read, read);
}

export interface PresenceEventsInput {
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  store: PresenceStore;
}

/**
 * Subscribe once and stay subscribed — the same shape as `useZoomEvents` and
 * `useFollowEvents`, on the same channel. The store's identity is stable for
 * the page's life, so there is nothing to re-subscribe over.
 */
export function usePresenceEvents({ subscribe, store }: PresenceEventsInput): void {
  const latest = useRef({ subscribe, store });
  useEffect(() => {
    latest.current = { subscribe, store };
  });
  useEffect(
    () => latest.current.subscribe((event) => latest.current.store.apply(event)),
    [],
  );
}
