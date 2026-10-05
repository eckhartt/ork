import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  DEFAULT_PRESENTATION,
  SNAPSHOT_VERSION,
  applyDeviceStatePatch,
  applyDeviceViewPatch,
  emptyDeviceState,
  emptyDeviceView,
  graphKey,
  type DeviceState,
  type DeviceView,
  type GraphRef,
  type TabSnapshot,
} from '@ork/core/types';
import {
  deviceStateArrangement,
  readState,
  readView,
  resetArrangement,
  restoredPreferences,
  restoredPresentation,
  restoredState,
  restoredView,
  saveOpenList,
  savePreferences,
  savePresentation,
  saveTabs,
  setArrangementStore,
  type DeviceStateBridge,
  type GraphAssociations,
} from './arrangement.js';
import { flushSaves, hasPending, resetSaves } from './saves.js';

/**
 * The arrangement over ClientPersistence, with no daemon (`01M44WRCFC`).
 *
 * The bridge here stands in for the native side and applies exactly the
 * store's pure patch functions to state it keeps between "restarts"; the
 * durability itself is `@ork/core`'s ClientPersistence suite and the CLI's
 * real-process round trip. What is pinned here is the page's half: the
 * association to service/graph identity, restore-before-defaults, and that a
 * failed write stays pending rather than being reported saved.
 */

const A: GraphRef = { serviceId: 'svc-1', graphId: 'G1' };
const B: GraphRef = { serviceId: 'svc-1', graphId: 'G2' };
/** The same graph ID on another service: a different graph with its own view. */
const A2: GraphRef = { serviceId: 'svc-2', graphId: 'G1' };

const KEYS: Record<string, GraphRef> = { 'win-a': A, 'win-b': B, 'win-a2': A2 };

const graphs: GraphAssociations = {
  refOf: (registration) => KEYS[registration] ?? null,
  resolve: (ref) => {
    const id = Object.keys(KEYS).find((key) => graphKey(KEYS[key]!) === graphKey(ref)) ?? graphKey(ref);
    return { kind: 'registration', id, checkout: '', displayName: ref.graphId, availability: 'available' };
  },
};

/** The device's stored state: survives `resetArrangement`, as a disk would. */
let disk: { state: DeviceState; views: Map<string, DeviceView> };
let failWrites: boolean;

const bridge: DeviceStateBridge = {
  readState: async () => structuredClone(disk.state),
  patchState: async (patch) => {
    if (failWrites) throw new Error('could not write state.json: injected — nothing was saved');
    const next = applyDeviceStatePatch(disk.state, patch);
    if (!next.ok) throw new Error(next.reason);
    disk.state = next.state;
    return structuredClone(next.state);
  },
  readView: async (ref) => ({ view: structuredClone(disk.views.get(graphKey(ref)) ?? emptyDeviceView()), refusal: null }),
  writeView: async (ref, patch) => {
    if (failWrites) throw new Error('injected — nothing was saved');
    disk.views.set(graphKey(ref), applyDeviceViewPatch(disk.views.get(graphKey(ref)) ?? emptyDeviceView(), patch));
  },
};

const tabs = (id: string): TabSnapshot => ({
  v: SNAPSHOT_VERSION,
  tabs: [
    {
      id,
      focus: 'ROOT',
      sel: null,
      mode: null,
      viewport: { x: 1, y: 2, zoom: 0.5 },
      filter: {
        statuses: [],
        types: [],
        needsMe: false,
        frontier: false,
        touchedWithin: null,
        text: '',
        neighbourhood: null,
      },
    },
  ],
  activeId: id,
  mru: [],
});

/** A window starting up: nothing cached, the same device underneath. */
function restart(): void {
  resetSaves();
  resetArrangement();
  setArrangementStore(deviceStateArrangement(bridge, graphs));
}

beforeEach(() => {
  vi.useFakeTimers();
  disk = { state: emptyDeviceState(), views: new Map() };
  failWrites = false;
  restart();
});

afterEach(() => {
  resetSaves();
  resetArrangement();
  vi.useRealTimers();
});

describe('the arrangement over device state', () => {
  it('round-trips open graphs, selection and preferences across a restart', async () => {
    // Device state is read before anything is written to it.
    await readState();
    saveOpenList(
      [
        { kind: 'registration', id: 'win-a' },
        { kind: 'registration', id: 'win-b' },
      ],
      { kind: 'registration', id: 'win-b' },
    );
    savePreferences({ terminalWidth: 640 }, false);
    savePreferences({ railMode: 'collapsed' }, true);
    await flushSaves();
    expect(hasPending()).toBe(false);
    // Stored by graph identity, not by the window's keys.
    expect(disk.state).toMatchObject({ open: [A, B], selected: B });

    restart();
    expect(restoredState()).toBeNull();
    // Until the read completes: defaults, and `restoredState() === null` is
    // what tells a preference hook it may not write them back yet.
    expect(restoredPreferences()).toEqual(DEFAULT_PREFERENCES);
    await readState();
    expect(restoredState()).toMatchObject({
      open: [
        { kind: 'registration', id: 'win-a' },
        { kind: 'registration', id: 'win-b' },
      ],
      selected: { kind: 'registration', id: 'win-b' },
    });
    expect(restoredPreferences()).toEqual({
      ...DEFAULT_PREFERENCES,
      terminalWidth: 640,
      railMode: 'collapsed',
    });
  });

  it('keeps each graph’s view under its own service/graph identity', async () => {
    await readView('win-a');
    await readView('win-a2');
    saveTabs('win-a', tabs('ta'));
    saveTabs('win-a2', tabs('tb'));
    savePresentation('win-a', { viewMode: 'tree' });
    await flushSaves();

    restart();
    await readView('win-a');
    await readView('win-a2');
    expect(restoredView('win-a')!.tabs!.activeId).toBe('ta');
    expect(restoredView('win-a')!.tabs!.tabs[0]!.viewport).toEqual({ x: 1, y: 2, zoom: 0.5 });
    expect(restoredView('win-a2')!.tabs!.activeId).toBe('tb');
    expect(restoredPresentation('win-a').viewMode).toBe('tree');
    expect(restoredPresentation('win-a2')).toEqual(DEFAULT_PRESENTATION);
  });

  it('leaves a failed write pending, never saved', async () => {
    await readState();
    failWrites = true;
    savePreferences({ panelWidth: 300 }, false);
    saveOpenList([{ kind: 'registration', id: 'win-a' }], { kind: 'registration', id: 'win-a' });
    await flushSaves();
    expect(hasPending()).toBe(true);
    expect(disk.state).toEqual(emptyDeviceState());

    failWrites = false;
    await flushSaves();
    expect(hasPending()).toBe(false);
    expect(disk.state).toMatchObject({ open: [A], selected: A, preferences: { panelWidth: 300 } });
  });

  it('refuses to store a window key no graph is associated with', async () => {
    await readState();
    saveOpenList([{ kind: 'registration', id: 'unknown' }], null);
    await flushSaves();
    expect(hasPending()).toBe(true);
    expect(disk.state.revision).toBe(0);
  });
});

describe('writes before the read', () => {
  it('are not queued at all, so none can go out after a later read', async () => {
    disk.state = { ...emptyDeviceState(), revision: 2, open: [A], selected: A };
    saveOpenList([], null);
    savePreferences({ panelWidth: 1 }, false);
    saveTabs('win-a', tabs('stale'));
    await flushSaves();
    expect(hasPending()).toBe(false);
    await readState();
    await readView('win-a');
    await flushSaves();
    expect(disk.state).toMatchObject({ revision: 2, open: [A], selected: A });
    expect(disk.views.size).toBe(0);
  });
});
