import { describe, expect, it } from 'vitest';
import type { GraphSnapshot, NodeSnapshot } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import { cameraIntent } from '../canvas/camera.js';
import { DEFAULT_HOPS } from '../canvas/filter.js';
import type { OpenRepo, ReposState } from '../repos/repos.js';
import {
  activeTab,
  createTabStore,
  initialTabs,
  type CanvasLocation,
  type TabStore,
} from '../tabs/tabs.js';
import { applyToTabs, navigateTo, type NavPorts, type NavTarget } from './navigate.js';

/**
 * Performing a navigation: the tab half, and the repository half.
 *
 * Everything here is driven rather than asserted against source text, because
 * everything here is a plain function over a plain store: `applyToTabs` takes a
 * tab store, and `navigateTo` takes ports. That is why the module is shaped
 * that way — the old listeners could only be pinned by reading the page's
 * source, and the rules that matter now are about which repository is selected
 * when.
 */

const NODE = '01NAVNODEAAAAAAAAAAAAAAAAA';
const OTHER = '01NAVNODEBBBBBBBBBBBBBBBBB';
const REG = 'reg-alpha';
const REG_B = 'reg-beta';

function node(id: string): NodeSnapshot {
  return {
    fm: { id, type: 'feature', title: id, status: 'todo', parent: null, edges: [], meta: {} },
    body: '',
    path: `nodes/${id}.md`,
  } as unknown as NodeSnapshot;
}

function graph(...ids: string[]): GraphSnapshot {
  return { nodes: ids.map(node), problems: [] };
}

function repo(over: Partial<OpenRepo> = {}): OpenRepo {
  return {
    key: REG,
    registration: REG,
    path: '/tmp/alpha',
    name: 'alpha',
    state: 'ready',
    reason: null,
    code: null,
    count: null,
    closeError: null,
    ...over,
  };
}

const AT: CanvasLocation = { focus: ROOT, sel: null, mode: null };

/**
 * A window: an open list, a graph per registration, a tab store per
 * registration, and a record of every selection and Open it was asked for.
 */
function window(over: { repos?: ReposState; graphs?: Record<string, GraphSnapshot> } = {}) {
  let repos: ReposState = over.repos ?? { open: [repo()], selected: REG };
  const graphs = new Map<string, GraphSnapshot>(Object.entries(over.graphs ?? { [REG]: graph(NODE, OTHER) }));
  const stores = new Map<string, TabStore>();
  const opened: string[] = [];
  const selected: string[] = [];
  const ports: NavPorts = {
    repos: () => repos,
    snapshotFor: (registration) => graphs.get(registration) ?? null,
    openRepository: (path) => opened.push(path),
    selectRepository: (key) => {
      selected.push(key);
      repos = { ...repos, selected: key };
    },
    tabsFor: (registration, at) => {
      const existing = stores.get(registration);
      if (existing !== undefined) return existing;
      const store = createTabStore(initialTabs(at));
      stores.set(registration, store);
      return store;
    },
    // No milliseconds are spent: the polls resolve on the microtask queue.
    sleep: () => Promise.resolve(),
    waitMs: 100,
  };
  return {
    ports,
    opened,
    selected,
    stores,
    graphs,
    get repos() {
      return repos;
    },
    set repos(next: ReposState) {
      repos = next;
    },
  };
}

const follow = (over: Partial<NavTarget> = {}): NavTarget => ({
  registration: REG,
  checkout: '/tmp/alpha',
  node: NODE,
  form: 'new-tab',
  ...over,
});

describe('the tab half: the anchored-tab rule', () => {
  it('creates a tab at the root, selected on the node, two hops around it, and frames it', () => {
    const store = createTabStore(initialTabs(AT));
    applyToTabs(store, NODE, 'new-tab');
    const state = store.getState();
    expect(state.tabs).toHaveLength(2);
    const tab = activeTab(state);
    // Rooted at the graph, not at the node: a neighbourhood reaches across
    // containers, and a tab focused on the anchor would cut most of it off.
    expect(tab.focus).toBe(ROOT);
    expect(tab.sel).toBe(NODE);
    expect(tab.filter.predicates.neighbourhood).toEqual({ anchor: NODE, hops: DEFAULT_HOPS });
    expect(tab.camera.locked).toBe(false);
    expect(tab.camera.request?.intent).toEqual({ kind: 'frame-node', id: NODE });
  });

  it('reuses the first tab in strip order anchored at the node, and frames nothing', () => {
    // "reuse a tab anchored at the node, preserving its viewport". A raise is
    // not a camera transition, so the tab arrives exactly where its reader
    // left it.
    const store = createTabStore(initialTabs(AT));
    applyToTabs(store, NODE, 'new-tab'); // tab-2, anchored at NODE
    store.settleCamera(store.getState().seq);
    store.openTab(); // tab-3, a copy of what is on screen
    const before = store.getState();
    expect(activeTab(before).id).toBe('tab-3');

    applyToTabs(store, NODE, 'new-tab');
    const after = store.getState();
    expect(after.tabs).toHaveLength(3);
    expect(activeTab(after).id).toBe('tab-2');
    expect(activeTab(after).camera.request).toBeNull();
  });

  it('matches on the anchor alone — focus and hop count do not decide it', () => {
    const store = createTabStore(initialTabs(AT));
    applyToTabs(store, NODE, 'new-tab');
    store.settleCamera(store.getState().seq);
    // The reader moved this tab and widened its neighbourhood. Still the tab
    // anchored at the node, so still the one a follow raises.
    store.goTo({ focus: OTHER, sel: OTHER, mode: null });
    store.setNeighbourhood({ anchor: NODE, hops: 3 });
    store.openTab();
    applyToTabs(store, NODE, 'new-tab');
    expect(activeTab(store.getState()).id).toBe('tab-2');
  });

  it('does nothing at all when the anchored tab is already the active one', () => {
    const store = createTabStore(initialTabs(AT));
    applyToTabs(store, NODE, 'new-tab');
    store.settleCamera(store.getState().seq);
    const before = store.getState();
    applyToTabs(store, NODE, 'new-tab');
    expect(store.getState()).toBe(before);
  });

  it('a plain form selects and frames in the active tab, and moves no root or filter', () => {
    const store = createTabStore(initialTabs({ focus: OTHER, sel: null, mode: 'subtree' }));
    store.setNeighbourhood({ anchor: OTHER, hops: 1 });
    applyToTabs(store, NODE, 'plain');
    const state = store.getState();
    expect(state.tabs).toHaveLength(1);
    const tab = activeTab(state);
    expect(tab.sel).toBe(NODE);
    // The focus and the mode are the tab's own, passed straight back: pointing
    // at a node is not navigating to it, and an agent may not re-root somebody
    // else's canvas from the command line.
    expect(tab.focus).toBe(OTHER);
    expect(tab.mode).toBe('subtree');
    expect(tab.filter.predicates.neighbourhood).toEqual({ anchor: OTHER, hops: 1 });
    expect(tab.camera.request?.intent).toEqual({ kind: 'frame-node', id: NODE });
  });

  it('frames through the one existing intent, so the camera lock covers an agent too', () => {
    expect(cameraIntent({ kind: 'menu-zoom', id: NODE }, false)).toEqual({
      kind: 'frame-node',
      id: NODE,
    });
    expect(cameraIntent({ kind: 'menu-zoom', id: NODE }, true)).toEqual({ kind: 'hold' });
  });

  it('a locked target tab keeps its camera and still takes the selection', () => {
    // "Camera lock only suppresses movement inside the selected target tab; it
    // never prevents repository/tab selection" (decision 8).
    const store = createTabStore(initialTabs(AT));
    store.setCameraLock(true);
    applyToTabs(store, NODE, 'plain');
    const tab = activeTab(store.getState());
    expect(tab.sel).toBe(NODE);
    expect(tab.camera.request).toBeNull();
  });

  it('a locked tab does not stop the anchored rule raising another tab', () => {
    const store = createTabStore(initialTabs(AT));
    applyToTabs(store, NODE, 'new-tab');
    store.settleCamera(store.getState().seq);
    store.openTab();
    store.setCameraLock(true);
    applyToTabs(store, NODE, 'new-tab');
    expect(activeTab(store.getState()).id).toBe('tab-2');
  });
});

describe('the repository half', () => {
  it('selects the target repository and lands on its own tabs', async () => {
    const w = window({
      repos: { open: [repo(), repo({ key: REG_B, registration: REG_B, path: '/tmp/beta', name: 'beta' })], selected: REG },
      graphs: { [REG]: graph(OTHER), [REG_B]: graph(NODE) },
    });
    const result = await navigateTo(w.ports, follow({ registration: REG_B, checkout: '/tmp/beta' }));
    expect(result).toEqual({ outcome: 'navigated', reason: null });
    expect(w.selected).toEqual([REG_B]);
    // The tab went into beta's store, not into the one that was on screen.
    expect(activeTab(w.stores.get(REG_B)!.getState()).sel).toBe(NODE);
    expect(w.stores.has(REG)).toBe(false);
  });

  it('does not re-select the repository that is already selected', async () => {
    const w = window();
    await navigateTo(w.ports, follow());
    expect(w.selected).toEqual([]);
    expect(activeTab(w.stores.get(REG)!.getState()).sel).toBe(NODE);
  });

  it('opens a repository this window does not have, then navigates into it', async () => {
    const w = window({ repos: { open: [], selected: null }, graphs: {} });
    w.ports.openRepository = (path) => {
      w.opened.push(path);
      // What the provider's Open does a round trip later.
      w.repos = { open: [repo({ path })], selected: REG };
      w.graphs.set(REG, graph(NODE));
    };
    const result = await navigateTo(w.ports, follow());
    expect(w.opened).toEqual(['/tmp/alpha']);
    expect(result.outcome).toBe('navigated');
  });

  it('refuses a repository whose Open the service turned down, and puts the reader back', async () => {
    // "An unavailable/replaced repository … leaves the current view intact
    // with an error." The entry stays on the list with its state named — the
    // switcher is where a repository that cannot be served belongs — but the
    // selection goes back to what the reader was looking at.
    const w = window({
      repos: { open: [repo({ key: REG_B, registration: REG_B, path: '/tmp/beta', name: 'beta' })], selected: REG_B },
      graphs: { [REG_B]: graph(OTHER) },
    });
    w.ports.openRepository = (path) => {
      w.opened.push(path);
      w.repos = {
        open: [
          ...w.repos.open,
          repo({
            key: 'path:/tmp/alpha',
            registration: null,
            state: 'unavailable',
            reason: 'its registration was invalidated',
            code: 'ORK_REPO_UNAVAILABLE',
          }),
        ],
        selected: 'path:/tmp/alpha',
      };
    };
    const result = await navigateTo(w.ports, follow());
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('its registration was invalidated');
    expect(w.repos.selected).toBe(REG_B);
  });

  it('refuses a repository that is open but not ready, without touching the view', async () => {
    const w = window({
      repos: {
        open: [
          repo({ key: REG_B, registration: REG_B, path: '/tmp/beta', name: 'beta' }),
          repo({ state: 'failed', reason: 'the graph would not load' }),
        ],
        selected: REG_B,
      },
      graphs: { [REG_B]: graph(OTHER), [REG]: graph(NODE) },
    });
    const result = await navigateTo(w.ports, follow());
    expect(result).toEqual({ outcome: 'refused', reason: 'the graph would not load' });
    expect(w.selected).toEqual([]);
    expect(w.repos.selected).toBe(REG_B);
  });

  it('calls a node its graph does not hold invalid, and moves nothing', async () => {
    // The tether outlived the node, or a sync took it: a tab spawned on a node
    // that is not there is an empty canvas for the reader to close.
    const w = window({
      repos: { open: [repo(), repo({ key: REG_B, registration: REG_B, path: '/tmp/beta', name: 'beta' })], selected: REG },
      graphs: { [REG]: graph(NODE), [REG_B]: graph(OTHER) },
    });
    const result = await navigateTo(w.ports, follow({ registration: REG_B, checkout: '/tmp/beta' }));
    expect(result.outcome).toBe('invalid');
    expect(w.selected).toEqual([]);
    expect(w.stores.size).toBe(0);
  });

  it('revalidates before it switches — the check is never after the move', async () => {
    // The order is the rule. A window that selected first and validated second
    // would leave the reader looking at a repository they did not ask for
    // every time a target went stale.
    const w = window({
      repos: { open: [repo(), repo({ key: REG_B, registration: REG_B, path: '/tmp/beta', name: 'beta' })], selected: REG },
      graphs: { [REG]: graph(NODE), [REG_B]: graph(OTHER) },
    });
    await navigateTo(w.ports, follow({ registration: REG_B, checkout: '/tmp/beta', node: NODE }));
    expect(w.selected).toEqual([]);
    // And the same target, now valid, does switch.
    w.graphs.set(REG_B, graph(NODE));
    await navigateTo(w.ports, follow({ registration: REG_B, checkout: '/tmp/beta', node: NODE }));
    expect(w.selected).toEqual([REG_B]);
  });

  it('refuses a registration it cannot open and was given no checkout for', async () => {
    const w = window({ repos: { open: [], selected: null }, graphs: {} });
    const result = await navigateTo(w.ports, follow({ checkout: '' }));
    expect(result.outcome).toBe('refused');
    expect(w.opened).toEqual([]);
  });

  it('refuses when the repository is open and its graph has not arrived', async () => {
    const w = window({ repos: { open: [repo()], selected: REG }, graphs: {} });
    const result = await navigateTo(w.ports, follow());
    expect(result.outcome).toBe('refused');
    expect(w.stores.size).toBe(0);
  });
});

describe('a local zoom: the graph by identity, never by a path (01M44WRW8H)', () => {
  const KEY = 'remote:svc_0123456789abcdef/01J00000000000000000000001';
  const local = (over: Partial<NavTarget> = {}): NavTarget => ({ registration: KEY, checkout: '', node: NODE, form: 'plain', ...over });

  it('opens a graph this window does not have through openGraph, then navigates into it', async () => {
    const w = window({ repos: { open: [repo()], selected: REG }, graphs: { [REG]: graph(OTHER) } });
    const asked: string[] = [];
    w.ports.openGraph = (registration) => {
      asked.push(registration);
      w.repos = { open: [...w.repos.open, repo({ key: KEY, registration: KEY, path: KEY, name: 'plans' })], selected: KEY };
      w.graphs.set(KEY, graph(NODE));
      return true;
    };
    const result = await navigateTo(w.ports, local());
    expect(result).toEqual({ outcome: 'navigated', reason: null });
    expect(asked).toEqual([KEY]);
    expect(w.opened).toEqual([]);
    expect(activeTab(w.stores.get(KEY)!.getState()).sel).toBe(NODE);
  });

  it('refuses, leaving the reader where they were, when the graph cannot be opened', async () => {
    const w = window();
    w.ports.openGraph = (registration) => {
      w.repos = {
        open: [...w.repos.open, repo({ key: `pending:${registration}`, registration: null, path: registration, state: 'unavailable', reason: 'no profile on this device names service svc_0123456789abcdef' })],
        selected: `pending:${registration}`,
      };
      return true;
    };
    const result = await navigateTo(w.ports, local());
    expect(result).toEqual({ outcome: 'refused', reason: 'no profile on this device names service svc_0123456789abcdef' });
    expect(w.repos.selected).toBe(REG);
    expect(w.stores.size).toBe(0);
  });

  it('is refused outright on a window with no way to open a graph by identity', async () => {
    const w = window();
    expect((await navigateTo(w.ports, local())).outcome).toBe('refused');
    w.ports.openGraph = () => false;
    const result = await navigateTo(w.ports, local());
    expect(result.outcome).toBe('refused');
    expect(w.opened).toEqual([]);
    expect(w.selected).toEqual([]);
  });

  it('a node the graph does not hold is invalid and nothing moves; a locked camera still takes the selection', async () => {
    const w = window({ repos: { open: [repo({ key: KEY, registration: KEY, path: '/work/plans' })], selected: KEY }, graphs: { [KEY]: graph(OTHER) } });
    expect((await navigateTo(w.ports, local())).outcome).toBe('invalid');
    expect(w.stores.size).toBe(0);
    const store = w.ports.tabsFor(KEY, AT);
    store.setCameraLock(true);
    expect((await navigateTo(w.ports, local({ node: OTHER }))).outcome).toBe('navigated');
    expect(activeTab(store.getState()).sel).toBe(OTHER);
    expect(activeTab(store.getState()).camera.request).toBeNull();
  });

  it('two graphs with the same node ID stay apart: the zoom lands in the graph it named', async () => {
    const OTHER_KEY = 'remote:svc_0123456789abcdef/01J00000000000000000000002';
    const w = window({
      repos: { open: [repo({ key: KEY, registration: KEY }), repo({ key: OTHER_KEY, registration: OTHER_KEY, path: '/work/other' })], selected: KEY },
      graphs: { [KEY]: graph(NODE), [OTHER_KEY]: graph(NODE) },
    });
    expect((await navigateTo(w.ports, local({ registration: OTHER_KEY }))).outcome).toBe('navigated');
    expect(w.selected).toEqual([OTHER_KEY]);
    expect(activeTab(w.stores.get(OTHER_KEY)!.getState()).sel).toBe(NODE);
    expect(w.stores.has(KEY)).toBe(false);
  });
});
