import { describe, expect, it } from 'vitest';
import { DEFAULT_HOPS, NO_FILTER, type FilterState } from '../canvas/filter.js';
import { ROOT } from '../data/graph.js';
import {
  activeTab,
  armFilterEdit,
  closeTab,
  createTabStore,
  goTo,
  initialTabs,
  locationFromUrl,
  locationOf,
  newTab,
  openTab,
  raiseCamera,
  reconcile,
  sameLocation,
  setActive,
  setCameraLock,
  setFilter,
  followStep,
  setNeighbourhood,
  settleCamera,
  stashViewport,
  updateActive,
  type CanvasLocation,
  type TabsState,
} from './tabs.js';

const at = (focus: string, sel: string | null = null, mode: 'subtree' | null = null): CanvasLocation => ({
  focus,
  sel,
  mode,
});

const one = (where: CanvasLocation = at(ROOT)) => initialTabs(where);

// ── one tab, and it is where the URL said ────────────────────────────────

describe('the window opens with one tab', () => {
  it('seeds it at the location it was given, not at the root', () => {
    // A deep link must paint the node it names on the FIRST frame. A store
    // that opened at the root and adopted the URL afterwards would show the
    // wrong canvas for a commit, which is the whole reason the seed is a
    // parameter rather than a constant.
    const state = one(at('01abc', '01def', 'subtree'));
    expect(state.tabs).toHaveLength(1);
    expect(locationOf(activeTab(state))).toEqual(at('01abc', '01def', 'subtree'));
  });

  it('rests the camera and the filter', () => {
    const tab = activeTab(one());
    expect(tab.camera).toEqual({ request: null, locked: false });
    expect(tab.filter).toEqual({ predicates: NO_FILTER, edits: 0 });
  });

  it('makes the one tab the active one', () => {
    const state = one();
    expect(state.activeId).toBe(activeTab(state).id);
    expect(state.tabs[0]).toBe(activeTab(state));
  });

  it('falls back to the first tab if the active id names none of them', () => {
    // Cannot happen through the store's own transitions; it is the invariant
    // "there is always a canvas" holding even when something upstream is
    // wrong, rather than a blank window.
    const state: TabsState = { ...one(), activeId: 'gone' };
    expect(activeTab(state)).toBe(state.tabs[0]);
  });

  it('refuses to answer with no tabs at all', () => {
    expect(() => activeTab({ tabs: [], activeId: 'gone', recent: [], seq: 0 })).toThrow(/at least one tab/);
  });
});

// ── every per-tab field reads and writes ─────────────────────────────────

describe('the tab holds where it is pointed', () => {
  it('moves focus, selection and mode together', () => {
    const moved = goTo(one(), at('01abc', '01def', 'subtree'));
    const tab = activeTab(moved);
    expect(tab.focus).toBe('01abc');
    expect(tab.sel).toBe('01def');
    expect(tab.mode).toBe('subtree');
  });

  it('clears the selection when asked to, and only then', () => {
    const selected = goTo(one(), at('01abc', '01def'));
    expect(activeTab(goTo(selected, at('01abc', null))).sel).toBeNull();
    // A move that names the same selection keeps it — every gesture but the
    // panel's close carries it along.
    expect(activeTab(goTo(selected, at('01ghi', '01def'))).sel).toBe('01def');
  });

  it('changes nothing, and notifies nobody, for a move to where it already is', () => {
    const state = goTo(one(), at('01abc', '01def', 'subtree'));
    expect(goTo(state, at('01abc', '01def', 'subtree'))).toBe(state);
  });
});

describe('the tab holds its camera', () => {
  it('banks a raised move as a request with a serial', () => {
    const raised = raiseCamera(one(), { kind: 'focus-change', focusId: '01abc' });
    expect(activeTab(raised).camera.request).toEqual({
      seq: 1,
      intent: { kind: 'frame-node', id: '01abc' },
    });
  });

  it('banks nothing for an event the table holds on', () => {
    const state = one();
    // Ambient: a broadcast moved the graph under the reader, and the camera
    // stays exactly where they left it.
    expect(raiseCamera(state, { kind: 'graph-change' })).toBe(state);
  });

  it('keeps only the newest request — a camera move is not a queue', () => {
    const twice = raiseCamera(raiseCamera(one(), { kind: 'focus-change', focusId: '01abc' }), {
      kind: 'focus-change',
      focusId: '01def',
    });
    expect(activeTab(twice).camera.request).toEqual({
      seq: 2,
      intent: { kind: 'frame-node', id: '01def' },
    });
  });

  it('settles the request it was told about, and leaves a newer one alone', () => {
    const first = raiseCamera(one(), { kind: 'focus-change', focusId: '01abc' });
    expect(activeTab(settleCamera(first, 1)).camera.request).toBeNull();
    const second = raiseCamera(first, { kind: 'focus-change', focusId: '01def' });
    // The applier is a commit or two behind; settling the frame it started on
    // must not throw away the gesture that arrived in between.
    expect(activeTab(settleCamera(second, 1)).camera.request?.seq).toBe(2);
  });

  it('locks, and drops what was waiting — unlocking moves nothing', () => {
    const waiting = raiseCamera(one(), { kind: 'focus-change', focusId: '01abc' });
    const locked = setCameraLock(waiting, true);
    expect(activeTab(locked).camera).toEqual({ request: null, locked: true });
    // Nothing is banked while locked, either.
    expect(raiseCamera(locked, { kind: 'focus-change', focusId: '01def' })).toBe(locked);
    expect(activeTab(setCameraLock(locked, false)).camera.request).toBeNull();
  });
});

describe('the tab holds its filter', () => {
  const narrowed: FilterState = { ...NO_FILTER, text: 'zoom', frontier: true };

  it('stores the rail’s predicates', () => {
    expect(activeTab(setFilter(one(), narrowed)).filter.predicates).toEqual(narrowed);
  });

  it('arms an edit as a serial the canvas can tell from the last one', () => {
    const once = armFilterEdit(setFilter(one(), narrowed));
    expect(once.tabs[0]?.filter.edits).toBe(1);
    expect(armFilterEdit(once).tabs[0]?.filter.edits).toBe(2);
  });

  it('does not arm on a plain filter write — the rail decides that', () => {
    // Setting predicates and arming are two calls on purpose: the focus-chip
    // leg of the rail sets a filter and deliberately does NOT arm, because
    // moving the tab frames on its own account.
    expect(activeTab(setFilter(one(), narrowed)).filter.edits).toBe(0);
  });
});

describe('writes land on the active tab and leave the others alone', () => {
  // T1 ships one tab; the transitions are written for the list T2 grows, so
  // this pins the rule now rather than after there is a way to see it break.
  const two: TabsState = {
    tabs: [newTab('a', at('01abc')), newTab('b', at('01def'))],
    activeId: 'b',
    recent: ['a'],
    seq: 0,
  };

  it('moves only the active one', () => {
    const moved = goTo(two, at('01ghi'));
    expect(moved.tabs[0]).toBe(two.tabs[0]);
    expect(moved.tabs[1]?.focus).toBe('01ghi');
  });

  it('keeps the whole state identical when the change is a no-op', () => {
    expect(updateActive(two, (tab) => tab)).toBe(two);
  });

  it('serialises camera requests across the window, not within a tab', () => {
    // A serial identifies a request outright, so `settle` never has to say
    // which tab it settled — which matters because the tab may have changed
    // under it.
    const raised = raiseCamera(two, { kind: 'focus-change', focusId: '01abc' });
    expect(raised.seq).toBe(1);
    expect(raiseCamera({ ...raised, activeId: 'a' }, { kind: 'focus-change', focusId: '01def' }).seq).toBe(
      2,
    );
  });
});

// ── the URL mirrors the active tab ───────────────────────────────────────

describe('the URL mirror', () => {
  const here = at('01abc', '01def', 'subtree');

  it('does nothing while the two agree', () => {
    expect(reconcile(here, here, here)).toEqual({ kind: 'idle' });
  });

  it('adopts a URL that moved on its own', () => {
    // A deep link, the back button, a breadcrumb <Link>, the unsaved-drafts
    // banner: the address bar changed and the tab has to follow.
    const url = at('01ghi');
    expect(reconcile(here, url, here)).toEqual({ kind: 'adopt', at: url });
  });

  it('mirrors a tab that moved', () => {
    // A card click, a drill-in, the panel's close: the tab changed and the
    // address bar has to follow.
    const tab = at('01ghi', '01def', 'subtree');
    expect(reconcile(here, here, tab)).toEqual({ kind: 'mirror', at: tab });
  });

  it('cannot be fooled into reverting the side that moved', () => {
    // The two current values differ in exactly the same way whichever side
    // moved. Only the last agreed location tells them apart — which is the
    // whole reason `reconcile` takes one.
    const moved = at('01ghi');
    expect(reconcile(here, moved, here).kind).toBe('adopt');
    expect(reconcile(here, here, moved).kind).toBe('mirror');
  });

  it('lets the URL win when both moved in one commit', () => {
    // A location the reader typed or navigated to is a request. A tab that
    // also moved will raise its own gesture again if it meant it.
    expect(reconcile(here, at('01ghi'), at('01jkl'))).toEqual({ kind: 'adopt', at: at('01ghi') });
  });

  it('adopts on the first reconcile, when nothing has been mirrored yet', () => {
    expect(reconcile(null, at('01ghi'), here)).toEqual({ kind: 'adopt', at: at('01ghi') });
    // Unless they already agree, which is what a seeded store looks like.
    expect(reconcile(null, here, here)).toEqual({ kind: 'idle' });
  });

  it('does not let a default root route overwrite a restored focus', () => {
    // "Restore tabs before initializing the URL mirror: a default root route
    // must not overwrite restored focus" (specification `01M21RJYQP`, decision
    // 7). The window opened at `/` because nothing else was said, and the tab
    // it restored is what was said — so the address bar follows the tab.
    const restored = at('01ghi');
    expect(reconcile(null, { focus: ROOT, sel: null, mode: null }, restored)).toEqual({
      kind: 'mirror',
      at: restored,
    });
  });

  it('still lets an explicit node route win over a restored focus', () => {
    // A deep link or a launch target IS a request, and it beats what this
    // window was looking at last time.
    expect(reconcile(null, at('01xyz'), at('01ghi'))).toEqual({ kind: 'adopt', at: at('01xyz') });
    // And so does a root route that carries a selection or a mode: neither is
    // a route nobody asked for.
    expect(reconcile(null, { focus: ROOT, sel: '01a', mode: null }, at('01ghi')).kind).toBe('adopt');
    expect(reconcile(null, { focus: ROOT, sel: null, mode: 'subtree' }, at('01ghi')).kind).toBe(
      'adopt',
    );
  });

  it('treats the mode and the selection as part of the address, not extras', () => {
    expect(sameLocation(here, { ...here, mode: null })).toBe(false);
    expect(sameLocation(here, { ...here, sel: null })).toBe(false);
    expect(reconcile(here, { ...here, sel: null }, here).kind).toBe('adopt');
  });
});

describe('reading a location out of a raw URL', () => {
  it('takes the focus off the canvas route’s path', () => {
    expect(locationFromUrl({ pathname: '/n/01abc', search: {} })).toEqual(at('01abc'));
  });

  it('takes the selection and the mode off the search, validated', () => {
    expect(
      locationFromUrl({ pathname: '/n/01abc', search: { sel: '01def', mode: 'subtree' } }),
    ).toEqual(at('01abc', '01def', 'subtree'));
    // Same rule the route applies: an unknown mode means "draw it the ordinary
    // way", which is the one answer that is never wrong.
    expect(locationFromUrl({ pathname: '/n/01abc', search: { mode: 'nonsense' } }).mode).toBeNull();
    // And the tab list is never a URL param — `?tab=` is dropped like anything
    // else the route does not know.
    expect(locationFromUrl({ pathname: '/n/01abc', search: { tab: '2' } })).toEqual(at('01abc'));
  });

  it('decodes an id that had to be escaped to fit in a path', () => {
    expect(locationFromUrl({ pathname: '/n/a%2Fb', search: {} }).focus).toBe('a/b');
  });

  it('seeds at the root for anything that is not a canvas URL', () => {
    // `/` redirects to the root canvas anyway, so this is where it is going.
    expect(locationFromUrl({ pathname: '/', search: {} })).toEqual(at(ROOT));
    expect(locationFromUrl({ pathname: '/n/a/b', search: {} }).focus).toBe(ROOT);
  });
});

// ── the store ────────────────────────────────────────────────────────────

describe('the store', () => {
  it('publishes a change to its subscribers', () => {
    const store = createTabStore(one());
    let heard = 0;
    const stop = store.subscribe(() => (heard += 1));
    store.goTo(at('01abc'));
    expect(heard).toBe(1);
    expect(store.getState()).not.toBe(one());
    stop();
    store.goTo(at('01def'));
    expect(heard).toBe(1);
  });

  it('publishes nothing when the write changed nothing', () => {
    // Identity is the whole comparison, which is what keeps a no-op write from
    // re-rendering the canvas.
    const store = createTabStore(one(at('01abc')));
    let heard = 0;
    store.subscribe(() => (heard += 1));
    store.goTo(at('01abc'));
    expect(heard).toBe(0);
  });

  it('keeps its methods stable, so an effect that raises never re-runs', () => {
    // Half the camera's raisers are effects. A `raise` that changed whenever
    // the lock or the active tab did would re-run them and raise the very
    // intents the lock exists to suppress.
    const store = createTabStore(one());
    const raise = store.raiseCamera;
    store.setCameraLock(true);
    store.goTo(at('01abc'));
    expect(store.raiseCamera).toBe(raise);
  });

  it('acts on whatever tab is active when it is CALLED', () => {
    const store = createTabStore(one());
    store.setFilter({ ...NO_FILTER, text: 'zoom' });
    store.armFilterEdit();
    expect(activeTab(store.getState()).filter).toEqual({
      predicates: { ...NO_FILTER, text: 'zoom' },
      edits: 1,
    });
  });
});

// ── the tab list: opening, closing, switching ────────────────────────────

/** A window with three tabs, opened one off the next, sitting on the third. */
const three = () => {
  let state = one(at('01aaa'));
  state = openTab(state);
  state = goTo(state, at('01bbb'));
  state = openTab(state);
  state = goTo(state, at('01ccc'));
  return state;
};

describe('opening a tab', () => {
  it('adds one, and it is the one on screen', () => {
    const opened = openTab(one(at('01abc')));
    expect(opened.tabs).toHaveLength(2);
    expect(opened.activeId).toBe(opened.tabs[1]!.id);
  });

  it('gives it an id no open tab is using', () => {
    const opened = openTab(one(at('01abc')));
    expect(opened.tabs[1]!.id).not.toBe(opened.tabs[0]!.id);
  });

  it('opens it where the active tab is looking', () => {
    // The ruling: `+` is a second view of what is on screen, which the reader
    // can then drill somewhere else.
    const opened = openTab(one(at('01abc', '01def', 'subtree')));
    expect(locationOf(activeTab(opened))).toEqual(at('01abc', '01def', 'subtree'));
  });

  it('copies the filter and the camera lock', () => {
    const narrowed: FilterState = { ...NO_FILTER, text: 'zoom' };
    let state = setFilter(one(at('01abc')), narrowed);
    state = setCameraLock(state, true);
    const opened = activeTab(openTab(state));
    expect(opened.filter.predicates).toBe(narrowed);
    expect(opened.camera.locked).toBe(true);
  });

  it('copies neither the pending frame nor the filter gesture count', () => {
    // Both are things that HAPPENED in the other tab. A copied request would
    // take a frame in a tab nobody asked to move, and a copied counter would
    // be a filter gesture nobody made — which the canvas would then frame.
    let state = armFilterEdit(one(at('01abc')));
    state = raiseCamera(state, { kind: 'focus-change', focusId: '01abc' });
    expect(activeTab(state).camera.request).not.toBeNull();
    const opened = activeTab(openTab(state));
    expect(opened.camera.request).toBeNull();
    expect(opened.filter.edits).toBe(0);
  });

  it('starts with no viewport, so opening one moves nothing on screen', () => {
    // Null is "stay exactly where you are" to the canvas — and staying is
    // right, because the new tab is a picture of the same place.
    expect(activeTab(openTab(one(at('01abc')))).viewport).toBeNull();
  });

  it('leaves the tab it was opened from exactly as it was', () => {
    const before = activeTab(one(at('01abc')));
    const opened = openTab({ ...one(at('01abc')), tabs: [before], activeId: before.id });
    expect(opened.tabs[0]).toBe(before);
  });
});

// ── opening a tab AT a node ──────────────────────────────────────────────
// The node menu's **open in new tab** (`01m11gjj39`), and the one spawn path
// for anything else that wants a tab at a named node. The same transition as
// `+` above, and deliberately not the same behaviour: `+` copies a view, this
// one opens a fresh one.

describe('opening a tab at a node', () => {
  it('opens where it was told, not where the active tab was looking', () => {
    const opened = activeTab(openTab(one(at('01abc', '01def', 'subtree')), { focus: '01xyz' }));
    expect(locationOf(opened)).toEqual(at('01xyz'));
  });

  it('defaults the selection to nothing and the mode to null', () => {
    // A caller with only a node id gets the reading of "a fresh view of this
    // node" that costs it nothing to spell: the node is where the camera is
    // pointed, not the whole canvas.
    const opened = activeTab(openTab(one(at('01abc')), { focus: '01xyz' }));
    expect(opened.sel).toBeNull();
    expect(opened.mode).toBeNull();
  });

  it('carries a selection and a mode when it is given them', () => {
    const opened = activeTab(
      openTab(one(at('01abc')), { focus: '01xyz', sel: '01xyz', mode: 'subtree' }),
    );
    expect(locationOf(opened)).toEqual(at('01xyz', '01xyz', 'subtree'));
  });

  it('starts with NO filter, however narrowed the tab it came from was', () => {
    // The interesting case: a menu action on a node the filter is currently
    // HIDING. A copied filter would open the tab on an empty canvas — which
    // is the exact gesture failing, not a tidiness argument.
    const state = setFilter(one(at('01abc')), { ...NO_FILTER, text: 'zoom' });
    const opened = activeTab(openTab(state, { focus: '01xyz' }));
    expect(opened.filter).toEqual({ predicates: NO_FILTER, edits: 0 });
  });

  it('starts with the camera lock OFF, even from a locked tab', () => {
    // `+` copies the lock, because it copies a view. This does not: a copied
    // lock would suppress the very frame the gesture asked for.
    const state = setCameraLock(one(at('01abc')), true);
    expect(activeTab(openTab(state)).camera.locked).toBe(true);
    expect(activeTab(openTab(state, { focus: '01xyz' })).camera.locked).toBe(false);
  });

  it('is born wanting a frame of the node it opened on', () => {
    // Nothing downstream will frame it otherwise: the canvas's focus raiser
    // stays quiet across a change of tab, because a switch RESTORES the tab
    // you left. A tab opened on a node the reader cannot see is the whole
    // gesture failing.
    const opened = activeTab(openTab(one(at('01abc')), { focus: '01xyz' }));
    expect(opened.camera.request?.intent).toEqual({ kind: 'frame-node', id: '01xyz' });
  });

  it('frames the whole graph when the node it opened on is the root', () => {
    // Straight out of the camera's own table — the same `focus-change` event
    // the canvas raises when it mounts on a location, so there is no second
    // framing path to keep in step with the first.
    const opened = activeTab(openTab(one(at('01abc')), { focus: ROOT }));
    expect(opened.camera.request?.intent).toEqual({ kind: 'frame-all' });
  });

  it('takes its frame’s serial from the window’s counter', () => {
    const state = one(at('01abc'));
    const opened = openTab(state, { focus: '01xyz' });
    expect(opened.seq).toBe(state.seq + 1);
    expect(activeTab(opened).camera.request?.seq).toBe(opened.seq);
  });

  it('becomes the tab on screen, and stacks the one it left', () => {
    const state = three();
    const opened = openTab(state, { focus: '01xyz' });
    expect(opened.tabs).toHaveLength(4);
    expect(opened.activeId).toBe(opened.tabs[3]!.id);
    expect(opened.recent[0]).toBe(state.activeId);
  });

  it('leaves every other tab untouched, framing included', () => {
    // The request is banked on the ARRIVING tab. Raising it on the tab being
    // left would frame a canvas the reader is walking away from.
    const state = three();
    const opened = openTab(state, { focus: '01xyz' });
    for (const [index, tab] of state.tabs.entries()) expect(opened.tabs[index]).toBe(tab);
  });

  it('starts with no viewport, like every tab that has never been left', () => {
    expect(activeTab(openTab(one(at('01abc')), { focus: '01xyz' })).viewport).toBeNull();
  });

  it('reaches the store as one optional argument', () => {
    // The whole of the API `ork zoom --new-tab` inherits: no argument is `+`,
    // a target is a fresh view. One spawn path, two callers.
    const store = createTabStore(one(at('01abc')));
    store.openTab({ focus: '01xyz', sel: '01xyz' });
    expect(locationOf(activeTab(store.getState()))).toEqual(at('01xyz', '01xyz'));
    expect(store.getState().tabs).toHaveLength(2);
  });

  it('keeps the method stable in identity, argument or not', () => {
    // Same rule as every other store method: bound to the active tab at CALL
    // time, so an effect holding one never re-runs because a tab changed.
    const store = createTabStore(one(at('01abc')));
    const open = store.openTab;
    store.openTab({ focus: '01xyz' });
    store.openTab();
    expect(store.openTab).toBe(open);
  });
});

describe('switching tabs', () => {
  it('shows the one that was asked for', () => {
    const state = three();
    const first = state.tabs[0]!.id;
    expect(locationOf(activeTab(setActive(state, first)))).toEqual(at('01aaa'));
  });

  it('remembers the one it left, most recent first', () => {
    const state = three();
    const [a, b, c] = state.tabs.map((tab) => tab.id);
    // Opened a → b → c, so leaving c for a should stack c on top of b.
    expect(state.recent).toEqual([b, a]);
    expect(setActive(state, a!).recent).toEqual([c, b]);
  });

  it('never lists the active tab among the ones it left', () => {
    const state = three();
    const [a] = state.tabs.map((tab) => tab.id);
    const switched = setActive(state, a!);
    expect(switched.recent).not.toContain(switched.activeId);
  });

  it('changes nothing when the tab is already on screen', () => {
    // Identity: a strip click on the active tab is the commonest redundant
    // write there is, and it must not re-render the canvas.
    const state = three();
    expect(setActive(state, state.activeId)).toBe(state);
  });

  it('ignores an id that names no open tab', () => {
    const state = three();
    expect(setActive(state, 'tab-99')).toBe(state);
  });

  it('leaves every tab’s own view untouched', () => {
    // The whole promise: switching restores the tab you left. Nothing about
    // where a tab is pointed changes because another one came on screen.
    const state = three();
    const before = state.tabs;
    const switched = setActive(state, before[0]!.id);
    expect(switched.tabs).toEqual(before);
  });
});

describe('closing a tab', () => {
  it('removes it', () => {
    const state = three();
    const closed = closeTab(state, state.tabs[0]!.id);
    expect(closed.tabs).toHaveLength(2);
    expect(closed.tabs.map((tab) => tab.id)).not.toContain(state.tabs[0]!.id);
  });

  it('returns to the previous tab when the active one closes', () => {
    const state = three();
    const [, b, c] = state.tabs.map((tab) => tab.id);
    expect(state.activeId).toBe(c);
    expect(closeTab(state, c!).activeId).toBe(b);
  });

  it('returns to where the reader CAME from, not to the neighbour in the row', () => {
    // The rule is about the tab you were last reading. Sitting on the third
    // tab, jumping to the first, then closing it goes back to the third —
    // never to the second, which is merely next door.
    const opened = three();
    const [a, , c] = opened.tabs.map((tab) => tab.id);
    const jumped = setActive(opened, a!);
    expect(jumped.activeId).toBe(a);
    expect(closeTab(jumped, a!).activeId).toBe(c);
  });

  it('keeps the reader where they are when an inactive tab closes', () => {
    const state = three();
    const [a, , c] = state.tabs.map((tab) => tab.id);
    const closed = closeTab(state, a!);
    expect(closed.activeId).toBe(c);
  });

  it('forgets a closed tab, so it is never returned to', () => {
    const state = three();
    const [a, b, c] = state.tabs.map((tab) => tab.id);
    // `a` is in `recent` behind `b`. Closing `a` outright, then closing the
    // active tab, must land on `b` and not on the tab that is gone.
    const closed = closeTab(closeTab(state, a!), c!);
    expect(closed.recent).not.toContain(a);
    expect(closed.activeId).toBe(b);
  });

  it('REFUSES to close the last tab', () => {
    // An invariant, not a piece of chrome: `activeTab` is total because the
    // list is never empty, and every consumer is written without a "no canvas"
    // branch on the strength of it.
    const state = one(at('01abc'));
    expect(closeTab(state, state.activeId)).toBe(state);
    expect(closeTab(state, state.tabs[0]!.id).tabs).toHaveLength(1);
  });

  it('ignores an id that names no open tab', () => {
    const state = three();
    expect(closeTab(state, 'tab-99')).toBe(state);
  });

  it('falls back to the leftmost tab when there is no previous one', () => {
    // Reachable only from a restored list: two tabs, neither of them ever
    // left, so `recent` is empty. Arbitrary either way — the leftmost is at
    // least predictable.
    const state: TabsState = {
      tabs: [newTab('a', at('01aaa')), newTab('b', at('01bbb'))],
      activeId: 'b',
      recent: [],
      seq: 0,
    };
    expect(closeTab(state, 'b').activeId).toBe('a');
  });

  it('hands the freed id back out', () => {
    // Ids mean nothing outside the list they came from — nothing durable is
    // keyed on one, and the list itself is what gets persisted.
    const state = three();
    const closed = closeTab(state, state.tabs[2]!.id);
    expect(openTab(closed).tabs[2]!.id).toBe(state.tabs[2]!.id);
  });
});

describe('a tab remembers where its viewport was', () => {
  const somewhere = { x: 12, y: -40, zoom: 0.75 };

  it('stashes it on the tab that is named, not on the active one', () => {
    // The whole reason it takes an id: it is called on the commit the active
    // tab has ALREADY changed, with the viewport the outgoing tab was left at.
    const state = three();
    const [a] = state.tabs.map((tab) => tab.id);
    const stashed = stashViewport(state, a!, somewhere);
    expect(stashed.tabs[0]!.viewport).toEqual(somewhere);
    expect(activeTab(stashed).viewport).toBeNull();
  });

  it('survives being switched away from and back to', () => {
    const state = three();
    const [a, , c] = state.tabs.map((tab) => tab.id);
    let next = stashViewport(state, c!, somewhere);
    next = setActive(next, a!);
    next = setActive(next, c!);
    expect(activeTab(next).viewport).toEqual(somewhere);
  });

  it('changes nothing when the viewport did not move', () => {
    const opened = three();
    const state = stashViewport(opened, opened.tabs[0]!.id, somewhere);
    expect(stashViewport(state, state.tabs[0]!.id, { ...somewhere })).toBe(state);
  });

  it('ignores a tab that has closed', () => {
    const state = three();
    expect(stashViewport(state, 'tab-99', somewhere)).toBe(state);
  });
});

describe('the store grows the list', () => {
  it('opens, switches and closes through the same commit rule', () => {
    const store = createTabStore(one(at('01abc')));
    let heard = 0;
    store.subscribe(() => (heard += 1));
    store.openTab();
    expect(store.getState().tabs).toHaveLength(2);
    const [first, second] = store.getState().tabs.map((tab) => tab.id);
    store.setActive(first!);
    expect(store.getState().activeId).toBe(first);
    store.setActive(first!); // redundant: publishes nothing
    store.closeTab(second!);
    expect(store.getState().tabs).toHaveLength(1);
    expect(heard).toBe(3);
  });

  it('refuses the last close without publishing', () => {
    const store = createTabStore(one(at('01abc')));
    let heard = 0;
    store.subscribe(() => (heard += 1));
    store.closeTab(store.getState().activeId);
    expect(heard).toBe(0);
    expect(store.getState().tabs).toHaveLength(1);
  });

  it('keeps the list methods stable for the life of the window', () => {
    const store = createTabStore(one(at('01abc')));
    const open = store.openTab;
    const stash = store.stashViewport;
    store.openTab();
    expect(store.openTab).toBe(open);
    expect(store.stashViewport).toBe(stash);
  });
});

// ── the neighbourhood ────────────────────────────────────────────────────

const predicatesOf = (state: TabsState) => activeTab(state).filter.predicates;

describe('setNeighbourhood', () => {
  it('anchors the active tab, and nothing else moves', () => {
    const before = one(at('n1'));
    const after = setNeighbourhood(before, { anchor: 'n1', hops: DEFAULT_HOPS });
    expect(predicatesOf(after).neighbourhood).toEqual({ anchor: 'n1', hops: 2 });
    // The location, the camera and the rest of the filter are untouched: this
    // is one axis, not a navigation.
    expect(locationOf(activeTab(after))).toEqual(locationOf(activeTab(before)));
    expect(activeTab(after).camera).toEqual(activeTab(before).camera);
    expect(predicatesOf(after).text).toBe('');
    expect(predicatesOf(after).statuses.size).toBe(0);
  });

  it('re-anchors and re-steps in place', () => {
    let state = setNeighbourhood(one(), { anchor: 'a', hops: 1 });
    state = setNeighbourhood(state, { anchor: 'a', hops: 3 });
    expect(predicatesOf(state).neighbourhood).toEqual({ anchor: 'a', hops: 3 });
    state = setNeighbourhood(state, { anchor: 'b', hops: 3 });
    expect(predicatesOf(state).neighbourhood).toEqual({ anchor: 'b', hops: 3 });
  });

  it('clears with null — the × on the anchor chip', () => {
    const anchored = setNeighbourhood(one(), { anchor: 'a', hops: 2 });
    expect(predicatesOf(setNeighbourhood(anchored, null)).neighbourhood).toBeNull();
  });

  it('is a no-op when nothing changes, so a redundant write re-renders nothing', () => {
    const anchored = setNeighbourhood(one(), { anchor: 'a', hops: 2 });
    // A fresh object with the same value, which is what a control hands back.
    expect(setNeighbourhood(anchored, { anchor: 'a', hops: 2 })).toBe(anchored);
    const plain = one();
    expect(setNeighbourhood(plain, null)).toBe(plain);
  });

  it('does not arm a filter edit: the caller owns the camera', () => {
    // The node menu wants a re-frame and raises one; `--new-tab` frames the
    // anchor itself. Arming here would make either of those two moves.
    const state = setNeighbourhood(one(), { anchor: 'a', hops: 2 });
    expect(activeTab(state).filter.edits).toBe(0);
    expect(activeTab(armFilterEdit(state)).filter.edits).toBe(1);
  });

  it('leaves the other tabs alone', () => {
    const two = openTab(one(at('a')));
    const state = setNeighbourhood(two, { anchor: 'x', hops: 1 });
    const [first, second] = state.tabs;
    expect(first!.filter.predicates.neighbourhood).toBeNull();
    expect(second!.filter.predicates.neighbourhood).toEqual({ anchor: 'x', hops: 1 });
  });

  it('is copied by `+`, which copies the whole view', () => {
    const anchored = setNeighbourhood(one(at('a')), { anchor: 'x', hops: 3 });
    const copied = openTab(anchored);
    expect(activeTab(copied).filter.predicates.neighbourhood).toEqual({ anchor: 'x', hops: 3 });
    // Still the copy rule and not a shared value: re-anchoring one tab leaves
    // the other where it was.
    const moved = setNeighbourhood(copied, { anchor: 'y', hops: 1 });
    expect(moved.tabs[0]!.filter.predicates.neighbourhood).toEqual({ anchor: 'x', hops: 3 });
  });

  it('survives a `setFilter` that carries it, and is cleared by one that does not', () => {
    // `setFilter` replaces the predicates wholesale — the rail's contract —
    // so the caller carries the axis through. CanvasPage's `applyFilter` does.
    const anchored = setNeighbourhood(one(), { anchor: 'x', hops: 2 });
    const kept = setFilter(anchored, {
      ...predicatesOf(anchored),
      text: 'hello',
    } satisfies FilterState);
    expect(predicatesOf(kept).neighbourhood).toEqual({ anchor: 'x', hops: 2 });
    expect(predicatesOf(setFilter(anchored, NO_FILTER)).neighbourhood).toBeNull();
  });

  it('reaches the store, and publishes', () => {
    const store = createTabStore(one());
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.setNeighbourhood({ anchor: 'x', hops: 2 });
    expect(activeTab(store.getState()).filter.predicates.neighbourhood).toEqual({
      anchor: 'x',
      hops: 2,
    });
    expect(notified).toBe(1);
    store.setNeighbourhood({ anchor: 'x', hops: 2 });
    expect(notified).toBe(1);
    store.setNeighbourhood(null);
    expect(activeTab(store.getState()).filter.predicates.neighbourhood).toBeNull();
    expect(notified).toBe(2);
  });
});

// ── follow: raise-or-spawn, as pure tab state ────────────────────────────

describe('followStep', () => {
  // Spec `01m1ed8t8t`, section "Follow". Anchor equality alone decides which
  // tab a follow lands on; the transition performed on a hit is `setActive`,
  // so the camera claims below are claims about the composition the page
  // actually runs.

  /** A second tab anchored at `anchor`, opened off the active one. */
  const withAnchoredTab = (state: TabsState, anchor: string): TabsState =>
    setNeighbourhood(openTab(state, { focus: ROOT, sel: anchor }), {
      anchor,
      hops: DEFAULT_HOPS,
    });

  it('finds the tab whose anchor equals the node — a raise', () => {
    let state = withAnchoredTab(one(at('home')), 'n1');
    const anchored = state.activeId;
    state = setActive(state, state.tabs[0]!.id); // walk away from it
    expect(followStep(state, 'n1')).toEqual({ kind: 'raise', id: anchored });
  });

  it('is a no-op when that tab is already on screen', () => {
    const state = withAnchoredTab(one(at('home')), 'n1');
    expect(followStep(state, 'n1')).toEqual({ kind: 'none' });
  });

  it('spawns when no tab holds the anchor — hops and focus are not consulted', () => {
    // The first tab FOCUSES n1 and even selects it; without the anchor it is
    // not n1's tab. Targeting is by neighbourhood anchor alone.
    const state = one(at('n1', 'n1'));
    expect(followStep(state, 'n1')).toEqual({ kind: 'spawn' });
  });

  it('ignores the hops: a re-stepped neighbourhood is still the anchor’s tab', () => {
    let state = withAnchoredTab(one(at('home')), 'n1');
    state = setNeighbourhood(state, { anchor: 'n1', hops: 3 });
    const anchored = state.activeId;
    state = setActive(state, state.tabs[0]!.id);
    expect(followStep(state, 'n1')).toEqual({ kind: 'raise', id: anchored });
  });

  it('breaks a shared anchor by strip order: the first match wins', () => {
    let state = withAnchoredTab(one(at('home')), 'n1');
    const first = state.activeId;
    state = withAnchoredTab(state, 'n1'); // a second tab, same anchor
    state = setActive(state, state.tabs[0]!.id);
    expect(followStep(state, 'n1')).toEqual({ kind: 'raise', id: first });
  });

  it('a raise leaves the camera exactly where the reader left it', () => {
    // The raise arm is `setActive`, and `setActive` is not a camera
    // transition: no request is raised, no request is cleared, the stashed
    // viewport survives, and the lock is not consulted — there is nothing
    // for it to veto.
    let state = withAnchoredTab(one(at('home')), 'n1');
    const anchored = state.activeId;
    // The spawn's own frame was applied long ago; the tab is at rest.
    state = settleCamera(state, state.seq);
    state = stashViewport(state, anchored, { x: 40, y: -12, zoom: 1.5 });
    state = setActive(state, state.tabs[0]!.id);
    state = raiseCamera(state, { kind: 'drill-in', id: 'elsewhere' });
    const pendingOnFirst = activeTab(state).camera.request;
    expect(pendingOnFirst).not.toBeNull();

    const step = followStep(state, 'n1');
    expect(step).toEqual({ kind: 'raise', id: anchored });
    const raised = setActive(state, anchored);
    const tab = activeTab(raised);
    expect(tab.camera.request).toBeNull(); // no frame was raised on it
    expect(tab.viewport).toEqual({ x: 40, y: -12, zoom: 1.5 });
    // And the tab that was left keeps its own pending request untouched.
    expect(raised.tabs[0]!.camera.request).toBe(pendingOnFirst);
  });

  it('a closed tab is simply missed, and respawned by the spawn arm', () => {
    let state = withAnchoredTab(one(at('home')), 'n1');
    const anchored = state.activeId;
    state = setActive(state, state.tabs[0]!.id);
    state = closeTab(state, anchored);
    expect(followStep(state, 'n1')).toEqual({ kind: 'spawn' });
  });
});
