import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readSnapshot, SNAPSHOT_VERSION, type TabSnapshot } from '@ork/core/types';
import { DEFAULT_HOPS, NO_FILTER } from '../canvas/filter.js';
import { ROOT } from '../data/graph.js';
import { fromSnapshot, toSnapshot } from './persist.js';
import {
  activeTab,
  armFilterEdit,
  goTo,
  initialTabs,
  openTab,
  raiseCamera,
  setCameraLock,
  setFilter,
  setNeighbourhood,
  stashViewport,
  type CanvasLocation,
  type TabsState,
} from './tabs.js';

/**
 * The conversion between the store's state and the document local state holds
 * (`01M21W86W9`).
 *
 * The *strictness* is `@ork/core`'s and is tested there, against the same
 * validator the daemon refuses with. What is tested here is the round trip:
 * every fact the specification says a snapshot retains comes back, and every
 * one it says a snapshot excludes does not.
 *
 * A round trip goes through `JSON.parse(JSON.stringify(…))` and back through
 * `readSnapshot`, never through the object, because the document crosses a
 * wire and a Set that survived in memory would not survive that.
 */

const at = (
  focus: string,
  sel: string | null = null,
  mode: 'subtree' | null = null,
): CanvasLocation => ({ focus, sel, mode });

/** What the daemon would hand back, from what the page would send. */
function roundTrip(state: TabsState): TabSnapshot {
  const read = readSnapshot(JSON.parse(JSON.stringify(toSnapshot(state))));
  expect(read.ok, read.ok ? '' : read.reason).toBe(true);
  return (read as { ok: true; snapshot: TabSnapshot }).snapshot;
}

const restore = (state: TabsState, url: CanvasLocation = at(ROOT)): TabsState =>
  fromSnapshot(roundTrip(state), url);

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

describe('a restart brings the tab list back', () => {
  it('restores every tab, in order, where it was looking', () => {
    const back = restore(threeTabs());
    expect(back.tabs.map((tab) => tab.focus)).toEqual(['01aaa', '01bbb', '01ccc']);
    expect(back.tabs[1]!.sel).toBe('01sel');
    expect(back.tabs[1]!.mode).toBe('subtree');
  });

  it('restores which one was on screen, and the order behind it', () => {
    const before = threeTabs();
    const back = restore(before);
    expect(back.activeId).toBe(before.activeId);
    expect(back.recent).toEqual(before.recent);
  });

  it('restores the filter — sets and all, which JSON does not carry by itself', () => {
    const back = restore(threeTabs());
    const predicates = back.tabs[1]!.filter.predicates;
    expect(predicates.text).toBe('zoom');
    expect([...predicates.types].sort()).toEqual(['doc', 'feature']);
    expect(predicates.types).toBeInstanceOf(Set);
  });

  it('restores each tab’s viewport, so switching still puts it back', () => {
    const before = stashViewport(threeTabs(), 'tab-1', { x: 10, y: -20, zoom: 0.4 });
    expect(restore(before).tabs[0]!.viewport).toEqual({ x: 10, y: -20, zoom: 0.4 });
  });

  it('drops the camera lock — a restart resets it to off', () => {
    const before = setCameraLock(initialTabs(at('01abc')), true);
    expect(activeTab(restore(before)).camera.locked).toBe(false);
  });

  it('drops a pending frame and the filter gesture count', () => {
    // Both are things that were in flight in a drawing that no longer exists.
    // A restored counter in particular would be a filter gesture nobody made,
    // and the canvas would frame it on the first commit.
    let state = armFilterEdit(initialTabs(at('01abc')));
    state = raiseCamera(state, { kind: 'focus-change', focusId: '01abc' });
    expect(activeTab(state).camera.request).not.toBeNull();
    const tab = activeTab(restore(state));
    expect(tab.camera.request).toBeNull();
    expect(tab.filter.edits).toBe(0);
  });

  it('restarts the camera serial, because no request survives a restart', () => {
    let state = initialTabs(at('01abc'));
    state = raiseCamera(state, { kind: 'focus-change', focusId: '01abc' });
    expect(state.seq).toBeGreaterThan(0);
    expect(restore(state).seq).toBe(0);
  });

  it('does not reconcile the active tab against the URL — the mirror does that', () => {
    // Reading is not the place to decide who wins. `reconcile` is, and its
    // rule is that a default root route does not overwrite a restored focus
    // while an explicit node route does.
    expect(activeTab(restore(initialTabs(at('01abc')), at('01zzz'))).focus).toBe('01abc');
  });
});

describe('nothing stored opens one tab at the URL', () => {
  it('a first launch, with no view row at all', () => {
    const back = fromSnapshot(null, at('01abc'));
    expect(back.tabs).toHaveLength(1);
    expect(activeTab(back).focus).toBe('01abc');
  });

  it('a snapshot the persistence boundary refused, which arrives as null', () => {
    // The row still holds it — preserved for diagnosis — and the window opens
    // as a window with nothing stored rather than not opening.
    const back = fromSnapshot(null, at(ROOT));
    expect(back.tabs).toHaveLength(1);
    expect(activeTab(back).focus).toBe(ROOT);
  });
});

describe('what gets written', () => {
  it('is the same document for the same list, so nothing saves per frame', () => {
    const state = threeTabs();
    expect(JSON.stringify(toSnapshot(state))).toBe(JSON.stringify(toSnapshot(state)));
  });

  it('does not change when a camera request is raised and settled', () => {
    // The guard the provider uses is the serialized document, and this is why
    // it works: a lock toggle and a camera move are not stored, so they are
    // not saves.
    const state = threeTabs();
    const before = JSON.stringify(toSnapshot(state));
    const moved = setCameraLock(raiseCamera(state, { kind: 'focus-change', focusId: '01ccc' }), true);
    expect(JSON.stringify(toSnapshot(moved))).toBe(before);
  });

  it('changes when a tab does', () => {
    const state = threeTabs();
    const before = JSON.stringify(toSnapshot(state));
    expect(JSON.stringify(toSnapshot(openTab(state)))).not.toBe(before);
  });

  it('carries the version this build writes', () => {
    expect(toSnapshot(threeTabs()).v).toBe(SNAPSHOT_VERSION);
  });
});

describe('the two filter axes ride the tab list', () => {
  it('brings a neighbourhood back with its anchor and its depth', () => {
    const before = setNeighbourhood(initialTabs(at('01abc')), { anchor: '01abc', hops: 3 });
    const back = activeTab(restore(before));
    expect(back.filter.predicates.neighbourhood).toEqual({ anchor: '01abc', hops: 3 });
  });

  it('falls back to the default depth when the stored one is not a step', () => {
    // The shape was already accepted at the boundary — a whole number is a
    // whole number. This is the last narrowing, to the three the stepper draws.
    const snapshot = toSnapshot(setNeighbourhood(initialTabs(at('01abc')), { anchor: '01abc', hops: 2 }));
    snapshot.tabs[0]!.filter.neighbourhood = { anchor: '01abc', hops: 9 };
    const back = activeTab(fromSnapshot(snapshot, at(ROOT)));
    expect(back.filter.predicates.neighbourhood).toEqual({ anchor: '01abc', hops: DEFAULT_HOPS });
  });

  it('brings every recency window back, and drops one no gesture could set', () => {
    for (const days of [7, 30, 90] as const) {
      const before = setFilter(initialTabs(at('01abc')), { ...NO_FILTER, touchedWithin: days });
      expect(activeTab(restore(before)).filter.predicates.touchedWithin).toBe(days);
    }
    const snapshot = toSnapshot(initialTabs(at('01abc')));
    snapshot.tabs[0]!.filter.touchedWithin = 14;
    expect(activeTab(fromSnapshot(snapshot, at(ROOT))).filter.predicates.touchedWithin).toBeNull();
  });

  it('carries both axes together, and a facet set beside them', () => {
    let state = setNeighbourhood(initialTabs(at('01abc')), { anchor: '01abc', hops: 1 });
    state = setFilter(state, {
      ...NO_FILTER,
      touchedWithin: 30,
      statuses: new Set(['todo']),
      neighbourhood: { anchor: '01abc', hops: 1 },
    });
    const predicates = activeTab(restore(state)).filter.predicates;
    expect(predicates.touchedWithin).toBe(30);
    expect(predicates.neighbourhood).toEqual({ anchor: '01abc', hops: 1 });
    expect([...predicates.statuses]).toEqual(['todo']);
  });
});

describe('the root focus the cutover writes agrees with the one this page reads', () => {
  it('is the same literal on both sides of the import', () => {
    // The cutover initializes "one root tab per imported open repository" when
    // the legacy application supplied no tab export (`01M21W8A89`), and the
    // tab it writes is focused on this exact string. A snapshot focused on a
    // string this page does not recognize as the root would open on a node
    // that is not there.
    //
    // It cannot be imported: `legacySources.ts` reads the filesystem and is
    // deliberately outside `@ork/core/types`, the browser closure. So the two
    // are pinned against each other by source text, the way this app pins
    // every other cross-module claim it cannot render.
    const source = readFileSync(
      fileURLToPath(new URL('../../../packages/core/src/legacySources.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain("export const ROOT_FOCUS = 'root';");
    expect(ROOT).toBe('root');
  });
});
