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

/**
 * What one fleet event was, against the one before it.
 *
 * `gap` and `reconnected` both mean the same thing to the presence table —
 * stop showing it until a whole picture arrives — and different things to a
 * pending follow: only a new generation says the listener disconnected, and a
 * disconnect is one of the three things that cancels one.
 */
export type FleetStep = { kind: 'applied' } | { kind: 'gap' } | { kind: 'reconnected' } | { kind: 'ignored' };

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
  /** The listener connection generation this store's numbers belong to. */
  private generation: number | null = null;
  /** The last sequence seen in that generation, or null before the first. */
  private sequence: number | null = null;
  /**
   * Waiting for a settled picture, because the last one is not trustworthy.
   *
   * "A gap or generation change makes the UI refresh presence from the next
   * settled snapshot; it never synthesizes an attachment" (specification
   * `01M21RJYQP`, decision 4). The refresh is not a request — the daemon
   * broadcasts the whole table on every change and a settled reconcile follows
   * an atc reconnect within its own quarter second — so what this window owes
   * is to stop *presenting* a picture it cannot vouch for until that arrives.
   * Nothing is invented in the meantime, which is the other half of the rule.
   */
  private stale = false;

  /** The daemon's atc health — `never` until a presence event says otherwise. */
  get atc(): AtcWireState {
    return this.atcState;
  }

  /** Is this store waiting for a settled picture? A test's question. */
  get awaitingRefresh(): boolean {
    return this.stale;
  }

  /**
   * The presence of one node **of the selected repository**, or null — null
   * for an untethered node, for a node of another repository, and for EVERY
   * node while atc is not connected: the table is unverified then, and stale
   * liveness shown as live is worse than none.
   */
  entryFor(node: string): PresenceEntry | null {
    if (this.atcState !== 'connected') return null;
    // A picture with a hole in it is not shown. Same reasoning as the
    // disconnected case next door: stale liveness presented as live is worse
    // than no dot at all.
    if (this.stale) return null;
    const repo = currentRepo();
    if (repo === null) return null;
    return this.table.get(repo)?.get(node) ?? null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Ingest one fleet event — `presence` or `attach` — and say what it meant.
   *
   * Both families are counted, because they share one generation and one
   * sequence: they are two kinds of fact about one listener, and a reader who
   * counted only presence would never see a lost attachment. `attach` carries
   * no table, so it advances the numbers and changes nothing else.
   *
   * The first event of a generation is a baseline, never a gap. A stream that
   * attaches mid-connection is sent the current picture at whatever number the
   * last broadcast reached — every client of one generation agrees about what
   * sequence a given picture had — so a window that opened at sequence 47 has
   * missed nothing.
   */
  apply(event: ServerEvent): FleetStep {
    if (event.type !== 'presence' && event.type !== 'attach') return { kind: 'ignored' };
    const step = this.count(event.generation, event.sequence);
    if (step.kind !== 'applied') {
      // Kept unseen rather than kept: the reader sees no dots until a whole
      // picture arrives, and this is the moment `entryFor` starts saying so.
      this.stale = true;
      for (const listener of this.listeners) listener();
    }
    if (event.type === 'attach') return step;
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
    // A whole picture arrived, which is the refresh the gap asked for.
    this.stale = false;
    for (const listener of this.listeners) listener();
    return step;
  }

  /**
   * Where this event sits against the last one: continuous, a gap, or the
   * first of a new connection.
   */
  private count(generation: number, sequence: number): FleetStep {
    const previousGeneration = this.generation;
    const previousSequence = this.sequence;
    this.generation = generation;
    this.sequence = sequence;
    if (previousGeneration !== generation) {
      // atc went away and came back, so every number before this belongs to a
      // fleet that no longer exists. Not a gap — a different question — and
      // the two are told apart deliberately: only this one means the listener
      // disconnected, which is one of the three things that cancels a pending
      // follow.
      return previousGeneration === null ? { kind: 'applied' } : { kind: 'reconnected' };
    }
    if (previousSequence !== null && sequence !== previousSequence + 1) {
      return { kind: 'gap' };
    }
    return { kind: 'applied' };
  }
}

// ── the hooks ────────────────────────────────────────────────────────────

/**
 * The window's one presence picture.
 *
 * Module scope, like the tab registry next door, and for the same reason: one
 * service serves every open repository and one atc listener serves every
 * tether, so the picture is the whole window's rather than the selected
 * canvas's. It is fed by the navigation driver, which sits above the router
 * and outlives every repository switch; a store created inside the canvas page
 * would be rebuilt by the very switch a follow performs.
 */
export const presenceStore = new PresenceStore();

/**
 * How the canvas's cards reach the page's one store without threading a prop
 * through xyflow's node data — which would put presence into the layout
 * memo's inputs and re-lay the graph out on every lastMsg tick. The default
 * is an empty store, so a card rendered outside the provider (a test, a
 * storybook) simply draws no dot.
 */
export const PresenceContext = createContext<PresenceStore>(presenceStore);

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
