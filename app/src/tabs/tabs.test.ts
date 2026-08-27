import { describe, expect, it } from 'vitest';
import { NO_FILTER, type FilterState } from '../canvas/filter.js';
import { ROOT } from '../data/graph.js';
import {
  activeTab,
  armFilterEdit,
  createTabStore,
  goTo,
  initialTabs,
  locationFromUrl,
  locationOf,
  newTab,
  raiseCamera,
  reconcile,
  sameLocation,
  setCameraLock,
  setFilter,
  settleCamera,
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
    expect(() => activeTab({ tabs: [], activeId: 'gone', seq: 0 })).toThrow(/at least one tab/);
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
