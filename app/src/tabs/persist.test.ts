import { describe, expect, it } from 'vitest';
import { NO_FILTER, type FilterState } from '../canvas/filter.js';
import { ROOT } from '../data/graph.js';
import { readTabs, storeTabs, tabsKey, writeTabs, TABS_KEY } from './persist.js';
import {
  activeTab,
  goTo,
  initialTabs,
  openTab,
  setCameraLock,
  setFilter,
  stashViewport,
  armFilterEdit,
  raiseCamera,
  type CanvasLocation,
  type TabsState,
} from './tabs.js';

const at = (
  focus: string,
  sel: string | null = null,
  mode: 'subtree' | null = null,
): CanvasLocation => ({ focus, sel, mode });

/** A `sessionStorage` that is a Map, so a round trip is one object away. */
function fakeStore(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

/** A store whose every access throws — a webview with storage denied. */
const deniedStore = {
  getItem() {
    throw new Error('denied');
  },
  setItem() {
    throw new Error('denied');
  },
};

/** Three tabs, each looking somewhere different, the third on screen. */
function threeTabs(): TabsState {
  let state = initialTabs(at('01aaa'));
  state = openTab(state);
  state = goTo(state, at('01bbb', '01sel', 'subtree'));
  state = setFilter(state, { ...NO_FILTER, text: 'zoom', types: new Set(['feature', 'doc']) });
  state = openTab(state);
  state = goTo(state, at('01ccc'));
  return state;
}

// ── the key ──────────────────────────────────────────────────────────────

describe('the key names the repo', () => {
  it('scopes it, because web storage is per origin and this app is one', () => {
    // Decision `01m11dyfc3`: `reload_root` navigates rather than restarting, so
    // an unscoped key would hand the previous repo's tabs to the next one —
    // and every focus in them would name a node that does not exist.
    expect(tabsKey('/repos/ork')).toBe(`${TABS_KEY}:/repos/ork`);
  });

  it('is bare when there is no repo — browser dev has only one', () => {
    expect(tabsKey(null)).toBe(TABS_KEY);
  });
});

// ── the round trip ───────────────────────────────────────────────────────

describe('a reload brings the tab list back', () => {
  it('restores every tab, in order, where it was looking', () => {
    const store = fakeStore();
    const before = threeTabs();
    writeTabs(store, '/repos/ork', before);
    const after = readTabs(store, '/repos/ork', at(ROOT));
    expect(after.tabs.map((tab) => tab.id)).toEqual(before.tabs.map((tab) => tab.id));
    expect(after.tabs.map((tab) => [tab.focus, tab.sel, tab.mode])).toEqual(
      before.tabs.map((tab) => [tab.focus, tab.sel, tab.mode]),
    );
  });

  it('restores which one was on screen, and the order behind it', () => {
    const store = fakeStore();
    const before = threeTabs();
    writeTabs(store, '/repos/ork', before);
    const after = readTabs(store, '/repos/ork', at(ROOT));
    expect(after.activeId).toBe(before.activeId);
    expect(after.recent).toEqual(before.recent);
  });

  it('restores the filter — sets and all, which JSON does not carry by itself', () => {
    // `JSON.stringify(new Set([...]))` is `{}`. A filter that came back empty
    // would look exactly like a filter nobody had set, which is the one thing
    // in here that would fail quietly rather than loudly.
    const store = fakeStore();
    const narrowed: FilterState = {
      ...NO_FILTER,
      text: 'zoom',
      statuses: new Set(['todo']),
      types: new Set(['feature', 'doc']),
      needsMe: true,
      frontier: true,
    };
    writeTabs(store, null, setFilter(initialTabs(at('01abc')), narrowed));
    const tab = activeTab(readTabs(store, null, at(ROOT)));
    expect(tab.filter.predicates.text).toBe('zoom');
    expect([...tab.filter.predicates.statuses]).toEqual(['todo']);
    expect([...tab.filter.predicates.types]).toEqual(['feature', 'doc']);
    expect(tab.filter.predicates.needsMe).toBe(true);
    expect(tab.filter.predicates.frontier).toBe(true);
  });

  it('restores each tab’s viewport, so switching still puts it back', () => {
    const store = fakeStore();
    const before = stashViewport(threeTabs(), 'tab-1', { x: 10, y: -20, zoom: 0.4 });
    writeTabs(store, null, before);
    expect(readTabs(store, null, at(ROOT)).tabs[0]!.viewport).toEqual({
      x: 10,
      y: -20,
      zoom: 0.4,
    });
  });

  it('drops the camera lock — the glossary says a reload resets it to off', () => {
    const store = fakeStore();
    writeTabs(store, null, setCameraLock(initialTabs(at('01abc')), true));
    expect(activeTab(readTabs(store, null, at(ROOT))).camera.locked).toBe(false);
  });

  it('drops a pending frame and the filter gesture count', () => {
    // Both are things that were in flight in a drawing that no longer exists.
    // A restored counter in particular would be a filter gesture nobody made,
    // and the canvas would frame it on the first commit.
    const store = fakeStore();
    let state = armFilterEdit(initialTabs(at('01abc')));
    state = raiseCamera(state, { kind: 'focus-change', focusId: '01abc' });
    expect(activeTab(state).camera.request).not.toBeNull();
    writeTabs(store, null, state);
    const tab = activeTab(readTabs(store, null, at(ROOT)));
    expect(tab.camera.request).toBeNull();
    expect(tab.filter.edits).toBe(0);
  });

  it('does not reconcile the active tab against the URL — the mirror does that', () => {
    // Reading is not the place to decide who wins. `useUrlMirror` starts with
    // nothing mirrored, so its first run adopts the address bar whenever the
    // two disagree — one rule, in one place.
    const store = fakeStore();
    writeTabs(store, null, initialTabs(at('01abc')));
    expect(activeTab(readTabs(store, null, at('01zzz'))).focus).toBe('01abc');
  });
});

// ── a restart, and everything that can go wrong ──────────────────────────

describe('anything but a stored list opens one tab at the URL', () => {
  it('an app restart: nothing stored at all', () => {
    // `sessionStorage` dies with the window, so this IS the restart case.
    const state = readTabs(fakeStore(), null, at('01abc', '01def', 'subtree'));
    expect(state.tabs).toHaveLength(1);
    expect(activeTab(state).focus).toBe('01abc');
    expect(activeTab(state).sel).toBe('01def');
    expect(activeTab(state).mode).toBe('subtree');
  });

  it('another repo’s list, because the key names this one', () => {
    const store = fakeStore();
    writeTabs(store, '/repos/other', threeTabs());
    expect(readTabs(store, '/repos/ork', at(ROOT)).tabs).toHaveLength(1);
  });

  it('a value that is not JSON', () => {
    expect(readTabs(fakeStore({ [TABS_KEY]: 'half a wri' }), null, at(ROOT)).tabs).toHaveLength(1);
  });

  it('a version this build does not know', () => {
    // Ignored outright rather than half-read: a build that changes what a tab
    // is should not try to make sense of the previous one's answer.
    const raw = JSON.stringify({ v: 99, tabs: [{ id: 'a', focus: '01abc' }], activeId: 'a' });
    expect(readTabs(fakeStore({ [TABS_KEY]: raw }), null, at(ROOT)).tabs).toHaveLength(1);
  });

  it('an empty list, which is a window with no canvas in it', () => {
    const raw = JSON.stringify({ v: 1, tabs: [], activeId: 'a', recent: [] });
    expect(readTabs(fakeStore({ [TABS_KEY]: raw }), null, at('01abc')).tabs).toHaveLength(1);
  });

  it('a store that throws — a webview with storage denied', () => {
    expect(readTabs(deniedStore, null, at('01abc')).tabs).toHaveLength(1);
    expect(() => writeTabs(deniedStore, null, threeTabs())).not.toThrow();
  });

  it('no store at all', () => {
    expect(readTabs(undefined, null, at('01abc')).tabs).toHaveLength(1);
    expect(() => writeTabs(null, null, threeTabs())).not.toThrow();
  });
});

describe('a hand-edited list is repaired rather than obeyed', () => {
  const read = (stored: unknown) =>
    readTabs(fakeStore({ [TABS_KEY]: JSON.stringify(stored) }), null, at(ROOT));

  it('drops tabs with no id or no focus', () => {
    const state = read({
      v: 1,
      tabs: [{ id: 'a', focus: '01aaa' }, { id: '', focus: '01bbb' }, { focus: '01ccc' }, 7],
      activeId: 'a',
      recent: [],
    });
    expect(state.tabs.map((tab) => tab.id)).toEqual(['a']);
  });

  it('drops a duplicate id, which would make every close ambiguous', () => {
    const state = read({
      v: 1,
      tabs: [
        { id: 'a', focus: '01aaa' },
        { id: 'a', focus: '01bbb' },
      ],
      activeId: 'a',
      recent: [],
    });
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]!.focus).toBe('01aaa');
  });

  it('falls back to the first tab when the active id names none of them', () => {
    const state = read({ v: 1, tabs: [{ id: 'a', focus: '01aaa' }], activeId: 'gone', recent: [] });
    expect(state.activeId).toBe('a');
  });

  it('drops an unknown mode, exactly as the URL’s own validator does', () => {
    const state = read({
      v: 1,
      tabs: [{ id: 'a', focus: '01aaa', mode: 'sideways' }],
      activeId: 'a',
      recent: [],
    });
    expect(activeTab(state).mode).toBeNull();
  });

  it('drops a nonsense viewport rather than parking the canvas at it', () => {
    const state = read({
      v: 1,
      tabs: [
        { id: 'a', focus: '01aaa', viewport: { x: 0, y: 0, zoom: 0 } },
        { id: 'b', focus: '01bbb', viewport: { x: 'far', y: 0, zoom: 1 } },
        { id: 'c', focus: '01ccc', viewport: { x: 1, y: 2, zoom: Number.NaN } },
      ],
      activeId: 'a',
      recent: [],
    });
    expect(state.tabs.map((tab) => tab.viewport)).toEqual([null, null, null]);
  });

  it('prunes the previous-tab order of ids that name nothing, itself, or repeats', () => {
    const state = read({
      v: 1,
      tabs: [
        { id: 'a', focus: '01aaa' },
        { id: 'b', focus: '01bbb' },
      ],
      activeId: 'a',
      recent: ['b', 'gone', 'a', 'b'],
    });
    expect(state.recent).toEqual(['b']);
  });
});

describe('what gets written', () => {
  it('is the same document for the same list, so nothing writes per frame', () => {
    // The provider guards its `sessionStorage` writes by comparing what WOULD
    // be written. That only works if a change the store publishes but does not
    // persist — a camera request raised and settled — serializes identically.
    const state = threeTabs();
    const moved = raiseCamera(state, { kind: 'focus-change', focusId: '01ccc' });
    expect(moved).not.toBe(state);
    expect(storeTabs(moved)).toBe(storeTabs(state));
  });

  it('changes when a tab does', () => {
    const state = threeTabs();
    expect(storeTabs(goTo(state, at('01zzz')))).not.toBe(storeTabs(state));
  });
});
