import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  applyDeviceStatePatch,
  emptyDeviceState,
  type DeviceState,
} from '@ork/core/types';
import type { OpenRepo, ReposState } from '../repos/repos.js';
import {
  readState,
  resetArrangement,
  restoredPreferences,
  saveOpenList,
  savePreferences,
  setArrangementTransport,
  type ArrangementRpc,
} from './arrangement.js';
import { optInTestDeviceState, readTestAssociations, restoreFromTestDeviceState } from './deviceStateOptIn.js';
import { flushSaves, hasPending, resetSaves } from './saves.js';

/**
 * The test-only opt-in (`01M44WRCFC`): the daemon adapter stays unless the
 * chassis hands over explicit associations, and with them the arrangement
 * round-trips through the native bridge keyed by the tester's graphs.
 */

const repo = (registration: string, path: string): OpenRepo => ({
  key: registration,
  registration,
  path,
  name: path,
  state: 'ready' as OpenRepo['state'],
  reason: null,
  code: null,
  count: null,
  closeError: null,
});

let repos: ReposState;
let disk: DeviceState;
let daemonCalls: string[];

const daemon: ArrangementRpc = (<T,>(_registration: string | null, op: string): Promise<T> => {
  daemonCalls.push(op);
  return Promise.resolve({
    open: [],
    selected: null,
    preferences: { ...DEFAULT_PREFERENCES },
    globalSeedCompleted: false,
  } as T);
}) as ArrangementRpc;

const ASSOCIATIONS = {
  graphs: [
    { checkout: '/work/a', serviceId: 'svc-test', graphId: 'GA' },
    { checkout: '/work/b', serviceId: 'svc-test', graphId: 'GB' },
  ],
};

function chassis(associations: unknown) {
  return async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'device_state_test_associations') return associations;
    if (command !== 'device_state') throw new Error(`unexpected ${command}`);
    const request = args!.request as { op: string; patch?: unknown };
    if (request.op === 'readState') return structuredClone(disk);
    if (request.op === 'patchState') {
      const next = applyDeviceStatePatch(disk, request.patch as never);
      if (!next.ok) throw { code: next.code, message: next.reason };
      disk = next.state;
      return disk;
    }
    throw new Error(`unexpected op ${request.op}`);
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetSaves();
  resetArrangement();
  repos = { open: [repo('reg-a', '/work/a'), repo('reg-b', '/work/b')], selected: 'reg-b' };
  disk = emptyDeviceState();
  daemonCalls = [];
  setArrangementTransport(daemon);
});

afterEach(() => {
  resetSaves();
  resetArrangement();
  vi.useRealTimers();
});

describe('without an explicit opt-in', () => {
  it.each([
    ['no chassis answer', () => Promise.reject(new Error('no chassis'))],
    ['no associations', chassis(null)],
    ['malformed associations', chassis({ graphs: [{ checkout: '/work/a', serviceId: '', graphId: 'GA' }] })],
  ])('keeps the daemon adapter: %s', async (_name, invoke) => {
    expect(await optInTestDeviceState(invoke, () => repos)).toBe(false);
    await readState();
    expect(daemonCalls).toEqual(['state.read']);
  });

  it('reads associations strictly', () => {
    expect(readTestAssociations(ASSOCIATIONS)).toHaveLength(2);
    expect(readTestAssociations({ graphs: [] })).toBeNull();
    expect(
      readTestAssociations({ graphs: [ASSOCIATIONS.graphs[0], { ...ASSOCIATIONS.graphs[1], checkout: '/work/a' }] }),
    ).toBeNull();
  });
});

describe('with explicit test associations', () => {
  it('round-trips open graphs, selection and preferences through the bridge, not the daemon', async () => {
    expect(await optInTestDeviceState(chassis(ASSOCIATIONS), () => repos)).toBe(true);
    saveOpenList(
      [
        { kind: 'registration', id: 'reg-a' },
        { kind: 'registration', id: 'reg-b' },
      ],
      { kind: 'registration', id: 'reg-b' },
    );
    savePreferences({ panelWidth: 444 }, false);
    await flushSaves();
    expect(hasPending()).toBe(false);
    expect(disk).toMatchObject({
      open: [
        { serviceId: 'svc-test', graphId: 'GA' },
        { serviceId: 'svc-test', graphId: 'GB' },
      ],
      selected: { serviceId: 'svc-test', graphId: 'GB' },
    });

    // A relaunch: nothing cached, the same device and the same opt-in.
    resetSaves();
    resetArrangement();
    setArrangementTransport(daemon);
    await optInTestDeviceState(chassis(ASSOCIATIONS), () => ({ open: [], selected: null }));
    const stored = await readState();
    expect(stored).toMatchObject({
      open: [
        { id: '/work/a', checkout: '/work/a', availability: 'available' },
        { id: '/work/b', checkout: '/work/b', availability: 'available' },
      ],
      selected: { kind: 'registration', id: '/work/b' },
    });
    expect(restoredPreferences().panelWidth).toBe(444);
    expect(daemonCalls).toEqual([]);
  });

  it('refuses a checkout the tester did not associate, leaving the save pending', async () => {
    repos = { open: [...repos.open, repo('reg-c', '/work/c')], selected: 'reg-c' };
    await optInTestDeviceState(chassis(ASSOCIATIONS), () => repos);
    saveOpenList([{ kind: 'registration', id: 'reg-c' }], { kind: 'registration', id: 'reg-c' });
    await flushSaves();
    expect(hasPending()).toBe(true);
    expect(disk.revision).toBe(0);
  });
});

describe('the mount-time restore', () => {
  it('reads the stored arrangement with no daemon transport at all', async () => {
    disk = {
      ...emptyDeviceState(),
      revision: 1,
      open: [{ serviceId: 'svc-test', graphId: 'GA' }],
      selected: { serviceId: 'svc-test', graphId: 'GA' },
    };
    // No daemon: nothing behind the legacy adapter, and nothing to attach to.
    setArrangementTransport(null);
    const restored: unknown[] = [];
    const opted = await restoreFromTestDeviceState(
      chassis(ASSOCIATIONS),
      () => ({ open: [], selected: null }),
      () => true,
      (state) => restored.push(state),
    );
    expect(opted).toBe(true);
    expect(restored).toMatchObject([
      { open: [{ checkout: '/work/a' }], selected: { kind: 'registration', id: '/work/a' } },
    ]);
    expect(daemonCalls).toEqual([]);
  });

  it('reads nothing, claims nothing and leaves the daemon adapter without the opt-in', async () => {
    let claimed = false;
    const restored: unknown[] = [];
    const opted = await restoreFromTestDeviceState(
      chassis(null),
      () => repos,
      () => (claimed = true),
      (state) => restored.push(state),
    );
    expect([opted, claimed, restored]).toEqual([false, false, []]);
    await readState();
    expect(daemonCalls).toEqual(['state.read']);
  });

  it('does not read twice when the window already restored', async () => {
    const restored: unknown[] = [];
    expect(
      await restoreFromTestDeviceState(chassis(ASSOCIATIONS), () => repos, () => false, (s) => restored.push(s)),
    ).toBe(true);
    expect(restored).toEqual([]);
  });
});
