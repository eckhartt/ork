/**
 * Tabs — the window's views over the one canvas.
 *
 * A **canvas** is the layout-bearing surface: node positions and view mode,
 * persisted under `CANVAS_ID`. There is exactly one. A **tab** is one view
 * over it: where the focus is, what is selected, whether the focus is the
 * whole canvas, where the camera is pointed and whether it is locked, and what
 * the filter rail is narrowing to. Decision `01m11eymwk` is the rulebook, and
 * that table is this file's type.
 *
 * The store owns that state; the URL MIRRORS the active tab. The router does
 * not own it, which is what makes a second tab possible at all — an inactive
 * tab has a focus and a selection with no address bar to keep them in. What
 * the URL keeps is the rule `routes.tsx` already stated: view scope is
 * addressable (deep links need it), arrangement lives in local stores.
 *
 * Everything here is pure data and pure transitions. No React, no DOM: the
 * whole of what a tab is can be tested by calling functions, and the React
 * binding in `useTabs.tsx` is thin enough to read in one sitting.
 */

import {
  cameraIntent,
  isMove,
  type CameraEvent,
  type CameraRequest,
  type CameraViewport,
} from '../canvas/camera.js';
import {
  NO_FILTER,
  sameNeighbourhood,
  type FilterState,
  type Neighbourhood,
} from '../canvas/filter.js';
import { ROOT } from '../data/graph.js';
import { validateCanvasSearch, type CanvasMode } from '../pages/canvasSearch.js';

/** Identifies a tab for as long as the window lives. Opaque; never displayed. */
export type TabId = string;

/**
 * Where a tab is pointed in the graph — the three facts the URL carries, as
 * one value.
 *
 * They travel together for the reason `canvasSearch.ts` gives at length: the
 * focus and the mode changing by two mechanisms is the whole of the
 * framed-but-not-rooted bug, and a type that cannot spell them apart is how
 * that stays fixed. The selection joins them because every navigation carries
 * it and exactly one clears it.
 */
export interface CanvasLocation {
  /** The focused node. `ROOT` is the whole graph. */
  focus: string;
  /** The selected node — what the panel is showing — or nothing. */
  sel: string | null;
  /** Whether the focus is the whole canvas rather than where the camera is. */
  mode: CanvasMode | null;
}

/**
 * A tab's camera: the intent waiting to be applied, and the lock.
 *
 * One request at a time, and the last one wins. Camera moves are not a queue —
 * two intents raised before either could be applied are two answers to "where
 * should the view be", and the newer one is the one the person just asked for.
 * The request survives across commits because a frame cannot always be taken
 * when it is asked for: the layout runs a beat behind the graph and the node
 * array a commit behind the layout, so the request waits here until the
 * drawing can answer it.
 *
 * Per-tab because a camera is how a canvas is pointed, and two tabs pointed at
 * the same place would not be two views of anything.
 */
export interface TabCamera {
  /** The intent waiting to be applied, or null when the camera is at rest. */
  request: CameraRequest | null;
  /**
   * Session state, deliberately: a lock is a thing you do for the next few
   * minutes while you read something, and one that survived a reload would be
   * a canvas that mysteriously stopped following the focus a day later.
   */
  locked: boolean;
}

/**
 * A tab's filter: what the rail is narrowing to, and how many times it has
 * been edited.
 *
 * `predicates` is the rail's own state — statuses, types, needs-me, frontier,
 * text. It is NOT the whole `FilterState` the canvas draws from: the focus
 * root is assembled from the tab's location, and the two visibility axes
 * (`hiddenTypes`, `hideArchived`) are assembled from the live config and the
 * deviations persisted in the `layout/` document. Those are canvas-side and
 * shared, so they are absent here rather than stored twice.
 *
 * `edits` is the marker a filter edit leaves for the camera (01m023hm25): the
 * rail arms it because that is the only place that knows a gesture happened,
 * and the canvas consumes it because that is the only place that knows what
 * came of it. A serial rather than a flag, so the canvas can tell one gesture
 * from the next without anything having to clear it.
 */
export interface TabFilter {
  predicates: FilterState;
  edits: number;
}

/** One view over the canvas. The ruling's per-tab column, as a record. */
export interface Tab {
  id: TabId;
  focus: string;
  sel: string | null;
  mode: CanvasMode | null;
  camera: TabCamera;
  filter: TabFilter;
  /**
   * Where this tab's viewport actually is, remembered so switching back to it
   * puts it there — `null` until the tab has been left at least once.
   *
   * Beside `camera` rather than inside it, because it is the other half of the
   * question: `camera` is what this tab has ASKED for and whether it may move,
   * and this is where it ended up. The distinction is not tidiness — the
   * request is this store's own value, and the viewport is xyflow's, read out
   * of it at the one moment the answer is still this tab's (the commit the
   * reader leaves on) and handed back at the one moment it is wanted again.
   *
   * The tab store is the only place it can live. The canvas is one mounted
   * component serving every tab — that is the whole point of the design the
   * ruling picked — so an inactive tab has no component of its own holding a
   * viewport for it, and a ref in the canvas would hold exactly one.
   */
  viewport: CameraViewport | null;
}

/**
 * Every tab, and which one is on screen.
 *
 * **There is always at least one tab, and `activeId` always names one of
 * them.** That is the ruling's last-tab rule as an invariant rather than a
 * check: `activeTab` is total, and no consumer has a "no canvas" branch to
 * render.
 */
export interface TabsState {
  tabs: readonly Tab[];
  activeId: TabId;
  /**
   * The tabs that have been left, most recently left first — what "the
   * previous tab" means when one closes.
   *
   * A stack rather than a neighbour in the strip, because the ruling's rule is
   * about where the reader came FROM: closing the tab you just opened off
   * another one puts you back on the one you were reading, wherever it sits in
   * the row. Positional order answers a different question, and answers this
   * one wrong every time a tab is opened out of order.
   *
   * Invariants, all three maintained by the transitions below: it never holds
   * `activeId`, it never holds a tab that has closed, and it holds no id
   * twice. It may be SHORTER than `tabs.length - 1` — a tab nobody has visited
   * since it opened has never been left, so it is not in here, and
   * `closeTab`'s fallback to the first remaining tab is what covers that.
   */
  recent: readonly TabId[];
  /**
   * The next camera request serial, monotonic across the window.
   *
   * Window-wide rather than per-tab so a serial identifies a request
   * outright — `settle(seq)` never has to say which tab it settled, which
   * matters because the tab may have changed under it.
   */
  seq: number;
}

/** A fresh tab at a location, with the resting camera and filter. */
export function newTab(id: TabId, at: CanvasLocation): Tab {
  return {
    id,
    focus: at.focus,
    sel: at.sel,
    mode: at.mode,
    camera: { request: null, locked: false },
    filter: { predicates: NO_FILTER, edits: 0 },
    viewport: null,
  };
}

/**
 * The window's opening state: one tab, at wherever the URL says.
 *
 * Seeded from the location rather than from `ROOT` so a deep link paints the
 * node it names on the first frame. A store that started at the root and
 * adopted the URL afterwards would show the wrong canvas for a commit.
 */
export function initialTabs(at: CanvasLocation, id: TabId = 'tab-1'): TabsState {
  return { tabs: [newTab(id, at)], activeId: id, recent: [], seq: 0 };
}

/**
 * The tab on screen.
 *
 * Total, so no consumer carries a "no canvas" branch. The throw is the
 * invariant written down rather than a case anything handles: an empty tab
 * list is not a state this store can reach, and a future close that could
 * reach it should fail here loudly rather than render a window with nothing in
 * it.
 */
export function activeTab(state: TabsState): Tab {
  const tab = state.tabs.find((candidate) => candidate.id === state.activeId) ?? state.tabs[0];
  if (!tab) throw new Error('a window always has at least one tab');
  return tab;
}

/** Where a tab is pointed — the half of it the URL mirrors. */
export function locationOf(tab: Tab): CanvasLocation {
  return { focus: tab.focus, sel: tab.sel, mode: tab.mode };
}

/** Whether two locations address the same thing. */
export function sameLocation(a: CanvasLocation, b: CanvasLocation): boolean {
  return a.focus === b.focus && a.sel === b.sel && a.mode === b.mode;
}

/**
 * Change the active tab, and nothing else.
 *
 * Identity-preserving: a change that returns the same tab returns the same
 * state, so a no-op write notifies no subscriber and re-renders nothing. Every
 * transition below goes through here, which is why none of them has to
 * remember that rule for itself.
 */
export function updateActive(state: TabsState, change: (tab: Tab) => Tab): TabsState {
  const current = activeTab(state);
  const next = change(current);
  if (next === current) return state;
  return { ...state, tabs: state.tabs.map((tab) => (tab === current ? next : tab)) };
}

/** Point the active tab somewhere — focus, selection and mode in one move. */
export function goTo(state: TabsState, at: CanvasLocation): TabsState {
  return updateActive(state, (tab) =>
    sameLocation(locationOf(tab), at) ? tab : { ...tab, focus: at.focus, sel: at.sel, mode: at.mode },
  );
}

/**
 * Report something that happened to the active tab's camera. The table decides
 * what it means and the lock decides whether it happens; `hold` — including
 * every intent while locked — stores nothing.
 */
export function raiseCamera(state: TabsState, event: CameraEvent): TabsState {
  const intent = cameraIntent(event, activeTab(state).camera.locked);
  if (!isMove(intent)) return state;
  const seq = state.seq + 1;
  return updateActive({ ...state, seq }, (tab) => ({
    ...tab,
    camera: { ...tab.camera, request: { seq, intent } },
  }));
}

/**
 * A request was applied (or found unanswerable).
 *
 * Compared by serial rather than cleared outright: applying a frame takes a
 * commit or two, and a gesture in between raises a request this one must not
 * throw away.
 */
export function settleCamera(state: TabsState, applied: number): TabsState {
  return updateActive(state, (tab) =>
    tab.camera.request?.seq === applied ? { ...tab, camera: { ...tab.camera, request: null } } : tab,
  );
}

/**
 * The rail's lock control.
 *
 * Locking suppresses what is already waiting too. Nothing is banked while
 * locked, so unlocking moves nothing — the whole point of the control.
 */
export function setCameraLock(state: TabsState, on: boolean): TabsState {
  return updateActive(state, (tab) =>
    tab.camera.locked === on
      ? tab
      : { ...tab, camera: { locked: on, request: on ? null : tab.camera.request } },
  );
}

/** The rail handed back a new set of predicates. */
export function setFilter(state: TabsState, predicates: FilterState): TabsState {
  return updateActive(state, (tab) => ({ ...tab, filter: { ...tab.filter, predicates } }));
}

/**
 * Set — or clear — this tab's neighbourhood.
 *
 * Its own transition rather than a `setFilter` with a hand-assembled state,
 * because the two callers the ruling names are not the rail: the node menu's
 * **show neighbourhood** and `ork zoom --new-tab` both act on a node, from
 * outside the filter bar, and neither is holding a `FilterState` to spread.
 * A caller that had to build one would be a caller that could drop an axis by
 * forgetting a field.
 *
 * Identity-preserving like every transition here, so re-anchoring to the node
 * already anchored is a no-op that re-renders nothing.
 *
 * **It does not arm a filter edit.** Arming is the camera's marker for "a
 * gesture happened in the rail, re-frame to what it left", and these callers
 * have their own answer about the camera — the menu item wants the re-frame
 * and raises it, `--new-tab` frames the anchor itself. One gesture, one
 * camera move; a transition that armed on top of that would be a second.
 * Whichever caller wants the re-frame calls `armFilterEdit` beside this.
 */
export function setNeighbourhood(state: TabsState, near: Neighbourhood | null): TabsState {
  return updateActive(state, (tab) =>
    sameNeighbourhood(tab.filter.predicates.neighbourhood, near)
      ? tab
      : {
          ...tab,
          filter: {
            ...tab.filter,
            predicates: { ...tab.filter.predicates, neighbourhood: near },
          },
        },
  );
}

/**
 * The rail made a filter gesture — the marker the canvas re-frames on.
 *
 * Arming is all that happens here. Whether the edit changed the DRAWN set is a
 * question about two drawings, and neither the rail nor this store has either
 * of them.
 */
export function armFilterEdit(state: TabsState): TabsState {
  return updateActive(state, (tab) => ({
    ...tab,
    filter: { ...tab.filter, edits: tab.filter.edits + 1 },
  }));
}

// ── the tab list ─────────────────────────────────────────────────────────
// Opening, closing and switching. These are the only transitions that change
// WHICH tabs exist or which one is on screen; everything above changes the one
// that already is.

/** Tab ids, as this file makes them. Opaque to everything that reads one. */
const TAB_ID = /^tab-(\d+)$/;

/**
 * An id no open tab is using.
 *
 * Derived from the list rather than kept as a counter, so a tab list restored
 * from `sessionStorage` cannot collide with one: the numbers come back with
 * the tabs, and the next one is past all of them without anything having to
 * persist a counter beside them.
 *
 * A closed tab's number can be handed out again, which is why an id means
 * nothing outside the list it came from. Nothing keys anything durable on one
 * — the strip renders from the list, the store's transitions look tabs up in
 * it, and what is persisted is the list.
 */
export function nextTabId(state: TabsState): TabId {
  let highest = 0;
  for (const tab of state.tabs) {
    const digits = TAB_ID.exec(tab.id)?.[1];
    if (digits !== undefined) highest = Math.max(highest, Number(digits));
  }
  return `tab-${highest + 1}`;
}

/**
 * Where to open a tab, when something opens one AT a node rather than as a
 * copy of what is on screen.
 *
 * A `CanvasLocation` with the two optional halves actually optional, because
 * every caller so far knows the node and nothing else: the node menu's **open
 * in new tab** names a card, and `ork zoom --new-tab` names a ref. Spelling
 * `{ focus: id, sel: null, mode: null }` at each of them would be three facts
 * where the caller has one, and the two defaults below are not arbitrary —
 * they are what "a fresh view of this node" means.
 */
export interface TabTarget {
  /** The node the tab opens on. `ROOT` is the whole graph. */
  focus: string;
  /** Selected on arrival, so the panel agrees with the camera. Default none. */
  sel?: string | null;
  /**
   * Default null — the node is where the camera is pointed, not the whole
   * canvas. Opening a tab is not the strong drill-in, and a caller that means
   * `subtree` says so.
   */
  mode?: CanvasMode | null;
}

/**
 * Open a tab, in the two senses anything has ever wanted one.
 *
 * **With no argument — `+`.** A second view of what is on screen, which the
 * reader can then drill somewhere else. A copy of the active tab's VIEW, per
 * the ruling: the same location, the same filter predicates, the same camera
 * lock. Two things are deliberately not copied. The pending camera request is
 * a move that was asked for and has not happened yet — one gesture, one frame,
 * and duplicating it would take a frame in a tab nobody asked to move. And
 * `filter.edits` starts at zero because it counts gestures made in THIS tab; a
 * copied counter would be a copied gesture, and the canvas would frame a
 * filter edit the reader made somewhere else. The viewport starts null, which
 * the canvas reads as "stay exactly where you are" — and staying is right,
 * because the new tab is a picture of the same place. Opening a tab this way
 * moves nothing on screen; that is what makes it feel like a copy rather than
 * a navigation.
 *
 * **With a target — a FRESH view of one node.** The node menu's **open in new
 * tab**, and the one path anything else that spawns a tab at a node uses. It
 * copies nothing: `NO_FILTER`, and the camera lock off. Neither is tidiness.
 * The interesting case for the filter is a menu action on a node the filter is
 * currently HIDING — the reader narrowed to `bug`, right-clicked something
 * through the panel, and asked for it in a tab of its own; a copied filter
 * opens that tab on an empty canvas. And a copied lock would suppress the very
 * frame the gesture asked for, which is the one thing the reader unambiguously
 * wanted. A tab spawned at a node is a new question, not a second view of the
 * old one.
 *
 * Which is also why a targeted tab is born wanting a frame, and `+` is not.
 * The canvas's focus raiser deliberately stays quiet across a change of tab —
 * a switch RESTORES the tab you left, and framing its focus would throw away
 * the viewport it was left at — so nothing downstream will frame this tab on
 * arrival, and a tab opened on a node the reader cannot see is the whole
 * gesture failing. The request is raised here, through the same table and the
 * same `focus-change` event the canvas raises when it first mounts on a
 * location: a fresh tab at a location is exactly that, so the root case comes
 * out `frame-all` for free and there is no second framing path.
 */
export function openTab(state: TabsState, at?: TabTarget): TabsState {
  const from = activeTab(state);
  const id = nextTabId(state);
  const opened: Tab = at
    ? newTab(id, { focus: at.focus, sel: at.sel ?? null, mode: at.mode ?? null })
    : {
        ...newTab(id, locationOf(from)),
        camera: { request: null, locked: from.camera.locked },
        filter: { predicates: from.filter.predicates, edits: 0 },
      };
  const next: TabsState = {
    ...state,
    tabs: [...state.tabs, opened],
    activeId: id,
    recent: [state.activeId, ...state.recent.filter((left) => left !== state.activeId)],
  };
  // The new tab is active by the line above, so this banks on it — the same
  // reason every other transition here can say "the active tab" and mean it.
  return at ? raiseCamera(next, { kind: 'focus-change', focusId: opened.focus }) : next;
}

/**
 * Show a tab that is already open.
 *
 * The tab being left goes to the front of `recent`, which is the whole of how
 * "close returns to the previous tab" knows where to go. A switch to the tab
 * already on screen is a no-op that returns the same state — identity is what
 * keeps a redundant write from re-rendering the canvas, and a strip click on
 * the active tab is the commonest redundant write there is.
 *
 * An id naming no open tab is ignored rather than thrown on: the strip cannot
 * produce one, and a window that blanked because something upstream was a
 * commit behind would be a worse answer than a click that did nothing.
 */
export function setActive(state: TabsState, id: TabId): TabsState {
  if (id === state.activeId) return state;
  if (!state.tabs.some((tab) => tab.id === id)) return state;
  return {
    ...state,
    activeId: id,
    recent: [state.activeId, ...state.recent.filter((left) => left !== id)],
  };
}

/**
 * Close a tab. **The last one cannot close.**
 *
 * Refused here rather than hidden in the strip, because it is an invariant and
 * not a piece of chrome: `activeTab` is total precisely because the list is
 * never empty, and every consumer is written without a "no canvas" branch on
 * the strength of that. The strip does not draw a close control on a lone tab
 * either — but that is the rule being VISIBLE, not the rule being enforced.
 *
 * Closing the active one lands on the previous tab — `recent`'s head, which is
 * the tab the reader was last reading. A tab that has never been left has no
 * previous, and the first remaining tab is the fallback; that is reachable
 * only by closing the very first tab of a session from a tab list restored
 * around it, and any answer there is arbitrary, so the leftmost is the one
 * that is at least predictable.
 */
export function closeTab(state: TabsState, id: TabId): TabsState {
  if (state.tabs.length <= 1) return state;
  const remaining = state.tabs.filter((tab) => tab.id !== id);
  if (remaining.length === state.tabs.length) return state;
  const recent = state.recent.filter((left) => left !== id);
  if (id !== state.activeId) return { ...state, tabs: remaining, recent };
  const activeId = recent[0] ?? remaining[0]!.id;
  return {
    ...state,
    tabs: remaining,
    activeId,
    recent: recent.filter((left) => left !== activeId),
  };
}

/**
 * What an atc follow should do to this tab list — the raise-or-spawn
 * decision, as pure data (spec `01m1ed8t8t`, section "Follow").
 *
 * - `none` — the anchor's tab is already on screen; the event is a no-op.
 * - `raise` — a tab holds the anchor: activate it, frame NOTHING. The tab
 *   keeps its camera exactly where the reader left it, which is why the raise
 *   arm is `setActive` and only `setActive` — there is no camera intent for a
 *   lock to veto, and camera lock is never consulted by follow.
 * - `spawn` — no tab holds the anchor: open one through the existing
 *   open-tab pathway, then frame the anchor. The composition of that tab and
 *   the ordering of the frame live in `canvas/follow.ts`; this store only
 *   answers WHICH of the three cases the list is in.
 */
export type FollowStep =
  | { kind: 'none' }
  | { kind: 'raise'; id: TabId }
  | { kind: 'spawn' };

/**
 * The raise-or-spawn decision for a follow on `anchor`.
 *
 * Targeting is by neighbourhood **anchor equality alone** — hops and the
 * tab's focus are ignored, so a tab the reader re-rooted or deepened is still
 * that node's tab, and renames are non-events because no name is consulted.
 * When several tabs share the anchor the FIRST in strip order wins: `tabs` is
 * the strip, and the leftmost is the one the reader can predict. A closed tab
 * is simply missed here and respawned by the spawn arm.
 */
export function followStep(state: TabsState, anchor: string): FollowStep {
  const tab = state.tabs.find(
    (candidate) => candidate.filter.predicates.neighbourhood?.anchor === anchor,
  );
  if (!tab) return { kind: 'spawn' };
  if (tab.id === state.activeId) return { kind: 'none' };
  return { kind: 'raise', id: tab.id };
}

/**
 * Remember where a tab's viewport was, by id.
 *
 * The one transition that names a tab instead of acting on the active one, and
 * it has to: it is called at the moment the active tab has ALREADY changed,
 * with the viewport the outgoing tab was left at. Naming the tab is what makes
 * that honest — an "active tab" version of this would write the arriving tab's
 * record with the departing tab's viewport, which is the bug rather than the
 * fix.
 */
export function stashViewport(
  state: TabsState,
  id: TabId,
  viewport: CameraViewport,
): TabsState {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (!tab) return state;
  if (
    tab.viewport?.x === viewport.x &&
    tab.viewport.y === viewport.y &&
    tab.viewport.zoom === viewport.zoom
  ) {
    return state;
  }
  return {
    ...state,
    tabs: state.tabs.map((candidate) =>
      candidate === tab ? { ...candidate, viewport } : candidate,
    ),
  };
}

// ── the URL mirror ───────────────────────────────────────────────────────

/**
 * What has to happen to bring the address bar and the active tab back into
 * agreement.
 *
 * - `adopt` — the URL moved on its own (a deep link, the back button, a
 *   breadcrumb `<Link>`, the unsaved-drafts banner). The tab follows it.
 * - `mirror` — the tab moved (a card click, a drill-in, the panel's close).
 *   The address bar follows it.
 * - `idle` — they already agree, which is the resting state and by far the
 *   commonest answer.
 */
export type MirrorStep =
  | { kind: 'adopt'; at: CanvasLocation }
  | { kind: 'mirror'; at: CanvasLocation }
  | { kind: 'idle' };

/**
 * Which side moved, decided by what was mirrored LAST rather than by guessing
 * from the two current values.
 *
 * Comparing the URL and the tab alone cannot answer it: they differ in exactly
 * the same way whichever one moved, so a rule built on that comparison picks a
 * winner by luck and the loser's change is reverted. `mirrored` is the last
 * location the two were known to agree on, so a URL that no longer matches it
 * is a URL that moved, and everything else is a tab that moved.
 *
 * The URL wins when both moved in one commit. A location the reader typed or
 * navigated to is a request; a tab that also moved will raise its own gesture
 * again if it meant it.
 */
export function reconcile(
  mirrored: CanvasLocation | null,
  url: CanvasLocation,
  tab: CanvasLocation,
): MirrorStep {
  if (mirrored === null) {
    if (sameLocation(url, tab)) return { kind: 'idle' };
    // The first reconcile of a window whose tabs were RESTORED. "Restore tabs
    // before initializing the URL mirror: a default root route must not
    // overwrite restored focus" (specification `01M21RJYQP`, decision 7).
    //
    // A default root route is not an address anybody asked for — it is where
    // the window opens when nothing else was said — so the restored tab wins
    // and the address bar follows it. An explicit node route is a request, and
    // it still wins, which is what makes a deep link beat a restored view.
    //
    // Unreachable for a window that is not restoring: a fresh tab list is
    // seeded FROM the URL, so the two already agree and the answer is idle.
    if (isDefaultRoute(url)) return { kind: 'mirror', at: tab };
    return { kind: 'adopt', at: url };
  }
  if (!sameLocation(mirrored, url)) {
    return sameLocation(url, tab) ? { kind: 'idle' } : { kind: 'adopt', at: url };
  }
  if (!sameLocation(tab, url)) return { kind: 'mirror', at: tab };
  return { kind: 'idle' };
}

/**
 * The address a window with nothing to say opens on: the root, nothing
 * selected, no subtree.
 *
 * Exported because it is a rule and not an implementation detail — what counts
 * as "no route was asked for" is the same question the launch target asks.
 */
export function isDefaultRoute(at: CanvasLocation): boolean {
  return at.focus === ROOT && at.sel === null && at.mode === null;
}

/** The canvas route's path, as this file has to recognise it in a raw URL. */
const NODE_PATH = /^\/n\/([^/]+)\/?$/;

/**
 * Read a location out of the router's raw location — how the first tab is
 * seeded, before any route has matched.
 *
 * The provider sits in the shell, above the outlet, so it cannot ask the node
 * route for its params: at the moment it mounts there may not be a match yet.
 * The search half still goes through `validateCanvasSearch`, so an unknown
 * `mode` is dropped here exactly as it is dropped there. Anything that is not
 * a canvas URL seeds at the root, which is where `/` redirects anyway.
 */
export function locationFromUrl(location: {
  pathname: string;
  search: Record<string, unknown>;
}): CanvasLocation {
  const id = NODE_PATH.exec(location.pathname)?.[1];
  const { sel, mode } = validateCanvasSearch(location.search);
  return {
    focus: id ? decodeURIComponent(id) : ROOT,
    sel: sel ?? null,
    mode: mode ?? null,
  };
}

// ── the store ────────────────────────────────────────────────────────────

/**
 * The tab store: the state, a subscription, and one method per gesture.
 *
 * Every method acts on **whatever tab is active when it is called**, never on
 * a tab captured when the method was made. That is what keeps all of them
 * permanently stable in identity — which matters more than it looks: half the
 * camera's raisers are effects, and a `raise` that changed on every lock
 * toggle would re-run them and raise the very intents the lock exists to
 * suppress.
 *
 * Hand-rolled rather than a store library because there is no store library in
 * this app and this is 40 lines. `useSyncExternalStore` is the React binding;
 * nothing here imports React.
 */
export interface TabStore {
  subscribe: (listener: () => void) => () => void;
  getState: () => TabsState;
  /** Point the active tab somewhere. The URL follows, it does not lead. */
  goTo: (at: CanvasLocation) => void;
  raiseCamera: (event: CameraEvent) => void;
  settleCamera: (applied: number) => void;
  setCameraLock: (on: boolean) => void;
  setFilter: (predicates: FilterState) => void;
  /**
   * Anchor the active tab's neighbourhood, or clear it with `null`. Does not
   * arm a filter edit — see the transition.
   */
  setNeighbourhood: (near: Neighbourhood | null) => void;
  armFilterEdit: () => void;
  /**
   * Open a tab, and show it.
   *
   * No argument is `+` — a copy of what is on screen. A `TabTarget` is a fresh
   * view of one node, framed on arrival: the node menu's **open in new tab**,
   * and the one spawn path for anything else that wants a tab at a node.
   */
  openTab: (at?: TabTarget) => void;
  /** Close one by id. The last tab does not close. */
  closeTab: (id: TabId) => void;
  /** Show a tab that is already open. */
  setActive: (id: TabId) => void;
  /**
   * Remember where a NAMED tab's viewport was — the one method that does not
   * act on the active tab, because it is called after the active tab moved.
   */
  stashViewport: (id: TabId, viewport: CameraViewport) => void;
}

export function createTabStore(initial: TabsState): TabStore {
  let state = initial;
  const listeners = new Set<() => void>();

  /** Nothing changed, nothing published: identity is the whole comparison. */
  const commit = (next: TabsState) => {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state,
    goTo: (at) => commit(goTo(state, at)),
    raiseCamera: (event) => commit(raiseCamera(state, event)),
    settleCamera: (applied) => commit(settleCamera(state, applied)),
    setCameraLock: (on) => commit(setCameraLock(state, on)),
    setFilter: (predicates) => commit(setFilter(state, predicates)),
    setNeighbourhood: (near) => commit(setNeighbourhood(state, near)),
    armFilterEdit: () => commit(armFilterEdit(state)),
    openTab: (at) => commit(openTab(state, at)),
    closeTab: (id) => commit(closeTab(state, id)),
    setActive: (id) => commit(setActive(state, id)),
    stashViewport: (id, viewport) => commit(stashViewport(state, id, viewport)),
  };
}
