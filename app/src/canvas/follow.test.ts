import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import {
  activeTab,
  createTabStore,
  followStep,
  initialTabs,
  type TabStore,
} from '../tabs/tabs.js';
import { DEFAULT_HOPS } from './filter.js';
import {
  FOLLOW_KEY,
  followKey,
  followListener,
  readFollowEnabled,
  writeFollowEnabled,
  type FollowHandlers,
} from './follow.js';
import { neighbourhoodTab, type ZoomTab } from './zoom.js';

const KNOWN = '01KZZW49KXAAAAAAAAAAAAAAAA';
const knows = (id: string) => id === KNOWN;

const follow = (id: string): ServerEvent => ({ type: 'follow', id });

// ── the toggle's persistence ─────────────────────────────────────────────

describe('the follow toggle across a reload', () => {
  /** A storage stub the tests can seed and inspect. */
  function storage(seed: Record<string, string> = {}) {
    const map = new Map(Object.entries(seed));
    return {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    };
  }

  it('defaults ON — a window that never chose follows', () => {
    expect(readFollowEnabled(storage(), 'repo')).toBe(true);
    expect(readFollowEnabled(null, 'repo')).toBe(true);
    expect(readFollowEnabled(undefined, null)).toBe(true);
  });

  it('keys per repo, outside the tab store', () => {
    // Its OWN key: a tab-store version bump must not eat the toggle, and one
    // repo's OFF must not follow the reader into the next repo.
    expect(followKey('/a/repo')).toBe(`${FOLLOW_KEY}:/a/repo`);
    expect(followKey(null)).toBe(FOLLOW_KEY);
    const store = storage();
    writeFollowEnabled(store, '/a/repo', false);
    expect(readFollowEnabled(store, '/a/repo')).toBe(false);
    expect(readFollowEnabled(store, '/b/repo')).toBe(true);
  });

  it('remembers a deliberate OFF, and survives the reload', () => {
    const store = storage();
    writeFollowEnabled(store, 'repo', false);
    expect(store.map.get(followKey('repo'))).toBe('off');
    expect(readFollowEnabled(store, 'repo')).toBe(false);
  });

  it('persists ONLY the OFF: turning follow back on removes the record', () => {
    // The default needs no record, and a store that only ever holds the
    // deliberate OFF cannot go stale in the dangerous direction.
    const store = storage();
    writeFollowEnabled(store, 'repo', false);
    writeFollowEnabled(store, 'repo', true);
    expect(store.map.has(followKey('repo'))).toBe(false);
  });

  it('reads anything but the literal OFF as ON', () => {
    // A garbled value can fail to remember a stop; it can never make a window
    // mysteriously START following — ON is what it would have done anyway.
    expect(readFollowEnabled(storage({ [followKey('repo')]: 'on' }), 'repo')).toBe(true);
    expect(readFollowEnabled(storage({ [followKey('repo')]: 'garbage' }), 'repo')).toBe(true);
  });

  it('shrugs off a storage that throws', () => {
    const locked = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(readFollowEnabled(locked, 'repo')).toBe(true);
    expect(() => writeFollowEnabled(locked, 'repo', false)).not.toThrow();
  });
});

// ── the listener, against recorded handlers ──────────────────────────────

describe('followListener', () => {
  function handlers(over: Partial<FollowHandlers> = {}) {
    const activated: string[] = [];
    const opened: ZoomTab[] = [];
    const raised: unknown[] = [];
    const order: string[] = [];
    const state = {
      enabled: () => true,
      knows,
      step: () => ({ kind: 'spawn' }) as const,
      activate: (id: string) => {
        activated.push(id);
        order.push('activate');
      },
      openTab: (at: ZoomTab) => {
        opened.push(at);
        order.push('openTab');
      },
      raise: (event: unknown) => {
        raised.push(event);
        order.push('raise');
      },
      ...over,
      activated,
      opened,
      raised,
      order,
    };
    return state as FollowHandlers & typeof state;
  }

  it('ignores every other server event', () => {
    const state = handlers();
    const others: ServerEvent[] = [
      {
        type: 'repo.event',
        session: 's',
        generation: 1,
        handle: 'h',
        subscription: 's1',
        registration: 'r',
        sequence: 1,
        snapshot: { nodes: [], problems: [] },
      },
      { type: 'zoom', id: KNOWN, newTab: true },
      { type: 'session', sessionId: 's', event: null },
      { type: 'pty', ptyId: 'p', data: 'x' },
    ];
    for (const event of others) followListener(() => state)(event);
    expect(state.order).toEqual([]);
  });

  it('does nothing at all while follow is OFF — the one off switch', () => {
    const state = handlers({ enabled: () => false });
    followListener(() => state)(follow(KNOWN));
    expect(state.order).toEqual([]);
  });

  it('is inert for an id the graph does not know', () => {
    // A tether can outlive its node; spawning a tab on it would hand the
    // reader an empty canvas to close.
    const state = handlers();
    followListener(() => state)(follow('01GONEGONEGONE'));
    expect(state.order).toEqual([]);
  });

  it('a hit activates the tab and touches nothing else — no frame, no spawn', () => {
    const state = handlers({ step: () => ({ kind: 'raise', id: 'tab-7' }) });
    followListener(() => state)(follow(KNOWN));
    expect(state.order).toEqual(['activate']);
    expect(state.activated).toEqual(['tab-7']);
  });

  it('an already-active hit is a no-op', () => {
    const state = handlers({ step: () => ({ kind: 'none' }) });
    followListener(() => state)(follow(KNOWN));
    expect(state.order).toEqual([]);
  });

  it('a miss opens the tab FIRST, then raises the anchor frame — the load-bearing order', () => {
    // Every store method acts on whatever tab is active when it is called,
    // and the open-tab pathway's own focus-change resolves to frame-all. The
    // frame must land second, on the new tab, or it arrives on the whole
    // graph — the ordering the review demanded.
    const state = handlers();
    followListener(() => state)(follow(KNOWN));
    expect(state.order).toEqual(['openTab', 'raise']);
    expect(state.opened).toEqual([
      { focus: ROOT, sel: KNOWN, near: { anchor: KNOWN, hops: DEFAULT_HOPS } },
    ]);
    expect(state.raised).toEqual([{ kind: 'menu-zoom', id: KNOWN }]);
  });

  it('spawns exactly the tab `ork zoom --new-tab` spawns', () => {
    // The spec pins follow's spawn to the CLI's composition, and both sides
    // call `neighbourhoodTab` — this is the claim that they stayed one.
    const state = handlers();
    followListener(() => state)(follow(KNOWN));
    expect(state.opened[0]).toEqual(neighbourhoodTab(KNOWN));
  });

  it('reads the handlers at delivery, not at subscription', () => {
    // The subscription is installed once; the toggle and the tab state are
    // whatever they are when a follow lands.
    let state = handlers({ enabled: () => false });
    const listen = followListener(() => state);
    const fresh = handlers();
    state = fresh;
    listen(follow(KNOWN));
    expect(fresh.order).toEqual(['openTab', 'raise']);
  });
});

// ── the whole composition, against a real tab store ──────────────────────

describe('follow against the tab store, wired the way the page wires it', () => {
  /** The page's bindings, verbatim in shape: the same store calls, the same
   *  `openNeighbourhoodTab` composition, the same `followStep` decision. */
  function bind(store: TabStore, enabled = () => true): FollowHandlers {
    return {
      enabled,
      knows,
      step: (anchor) => followStep(store.getState(), anchor),
      activate: store.setActive,
      openTab: (at) => {
        store.openTab({ focus: at.focus, sel: at.sel });
        store.setNeighbourhood(at.near);
      },
      raise: store.raiseCamera,
    };
  }

  it('a fresh spawn is framed on the anchor, never the whole graph', () => {
    // THE ordering test: the open-tab pathway raises frame-all for a ROOT
    // focus, and the listener's anchor frame must supersede it. If the order
    // ever flipped, the surviving request here would be frame-all.
    const store = createTabStore(initialTabs({ focus: 'home', sel: null, mode: null }));
    followListener(() => bind(store))(follow(KNOWN));
    const state = store.getState();
    expect(state.tabs).toHaveLength(2);
    const tab = activeTab(state);
    expect(tab.filter.predicates.neighbourhood).toEqual({ anchor: KNOWN, hops: DEFAULT_HOPS });
    expect(tab.sel).toBe(KNOWN);
    expect(tab.focus).toBe(ROOT);
    expect(tab.camera.request?.intent).toEqual({ kind: 'frame-node', id: KNOWN });
  });

  it('re-attaching raises the existing tab and leaves its camera alone', () => {
    const store = createTabStore(initialTabs({ focus: 'home', sel: null, mode: null }));
    const listen = followListener(() => bind(store));
    listen(follow(KNOWN));
    const spawned = store.getState().activeId;
    // The frame lands; the reader walks away.
    store.settleCamera(store.getState().seq);
    const home = store.getState().tabs[0]!.id;
    store.setActive(home);
    listen(follow(KNOWN));
    const state = store.getState();
    expect(state.activeId).toBe(spawned);
    expect(state.tabs).toHaveLength(2); // raised, not respawned
    expect(activeTab(state).camera.request).toBeNull(); // and not framed
  });

  it('following the tab already on screen changes nothing', () => {
    const store = createTabStore(initialTabs({ focus: 'home', sel: null, mode: null }));
    const listen = followListener(() => bind(store));
    listen(follow(KNOWN));
    store.settleCamera(store.getState().seq);
    const before = store.getState();
    listen(follow(KNOWN));
    expect(store.getState()).toBe(before);
  });
});
