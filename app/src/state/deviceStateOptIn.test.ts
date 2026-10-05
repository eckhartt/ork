import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  SNAPSHOT_VERSION,
  applyDeviceStatePatch,
  emptyDeviceState,
  emptyDeviceView,
  type DeviceState,
  type TabSnapshot,
} from '@ork/core/types';
import type { OpenRepo, ReposState } from '../repos/repos.js';
import {
  deviceStateArrangement,
  readState,
  readView,
  resetArrangement,
  restoredPreferences,
  restoredState,
  saveOpenList,
  savePreferences,
  savePresentation,
  saveTabs,
  setArrangementTransport,
  type ArrangementRpc,
} from './arrangement.js';
import { nativeDeviceStateBridge, type DeviceStateInvoke } from './deviceBridge.js';
import {
  RESTORE_KEY,
  optInTestDeviceState,
  readTestAssociations,
  restoreFromTestDeviceState,
  testAssociations,
} from './deviceStateOptIn.js';
import { flushSaves, hasPending, resetSaves, retrySaves, saveState } from './saves.js';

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
/** A bridge failure on every read, as an unreadable device would give. */
let failReads: boolean;
let viewWrites: number;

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
    if (failReads && request.op.startsWith('read')) {
      throw { code: 'ORK_DEVICE_STATE_BRIDGE', message: 'injected: the bridge gave no answer' };
    }
    if (request.op === 'readState') return structuredClone(disk);
    if (request.op === 'readView') return { view: emptyDeviceView(), refusal: null };
    if (request.op === 'writeView') {
      viewWrites += 1;
      return {};
    }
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
  failReads = false;
  viewWrites = 0;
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
    // Nothing is written to device state before it has been read.
    await readState();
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
    await readState();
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
    expect(opted.optedIn).toBe(true);
    await opted.restored;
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
    expect([opted.optedIn, claimed, restored]).toEqual([false, false, []]);
    await readState();
    expect(daemonCalls).toEqual(['state.read']);
  });

  it('applies nothing when the window already restored', async () => {
    const restored: unknown[] = [];
    const started = await restoreFromTestDeviceState(
      chassis(ASSOCIATIONS),
      () => repos,
      () => false,
      (s) => restored.push(s),
    );
    expect(started.optedIn).toBe(true);
    expect(restored).toEqual([]);
  });
});

const STORED: DeviceState = {
  ...emptyDeviceState(),
  revision: 3,
  open: [
    { serviceId: 'svc-test', graphId: 'GA' },
    { serviceId: 'svc-test', graphId: 'GB' },
  ],
  selected: { serviceId: 'svc-test', graphId: 'GB' },
  preferences: { ...DEFAULT_PREFERENCES, panelWidth: 512 },
};

const tabs: TabSnapshot = {
  v: SNAPSHOT_VERSION,
  tabs: [
    {
      id: 't1',
      focus: 'ROOT',
      sel: null,
      mode: null,
      viewport: null,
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
  activeId: 't1',
  mru: [],
};

describe('a failed device-state read never becomes defaults written over stored state', () => {
  it('surfaces the failure with Retry, writes nothing, and restores once a read succeeds', async () => {
    disk = structuredClone(STORED);
    failReads = true;
    let claims = 0;
    const restored: unknown[] = [];
    const opted = await restoreFromTestDeviceState(
      chassis(ASSOCIATIONS),
      () => ({ open: [], selected: null }),
      () => (claims += 1) === 1,
      (state) => restored.push(state),
    );
    expect(opted.optedIn).toBe(true);
    // Unsettled while the read fails: attach waits on this before it opens a
    // session, so no repository — and no canvas or preference control — can
    // appear over unread state.
    let settled = false;
    void opted.restored.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    // Not restored, not claimed — and visibly so, with the reason.
    expect([claims, restored, restoredState()]).toEqual([0, [], null]);
    expect(saveState().error).toMatch(/could not be read from this device.*injected/);
    expect(hasPending([RESTORE_KEY])).toBe(true);

    // The exact overwrite the Mac probe found: an empty list and a default
    // preference from the unrestored window. Neither is even queued.
    saveOpenList([], null);
    savePreferences({ panelWidth: 300 }, false);
    await flushSaves();
    expect(hasPending()).toBe(true);
    expect(hasPending(['open', 'preferences'])).toBe(false);
    expect(disk).toEqual(STORED);

    // Retry while still failing: still refused, still visible, still unwritten.
    await retrySaves();
    expect(saveState().error).toMatch(/could not be read/);
    expect(disk).toEqual(STORED);
    await Promise.resolve();
    expect(settled).toBe(false);

    // The device answers: Retry reads, restores, and clears the banner.
    failReads = false;
    await retrySaves();
    await opted.restored;
    expect(settled).toBe(true);
    expect(claims).toBe(1);
    expect(restored).toMatchObject([
      {
        open: [{ checkout: '/work/a' }, { checkout: '/work/b' }],
        selected: { kind: 'registration', id: '/work/b' },
        preferences: { panelWidth: 512 },
      },
    ]);
    expect(saveState()).toEqual({ error: null, pending: 0 });

    // Only now do writes go out, and they start from the restored state.
    savePreferences({ railMode: 'collapsed' }, false);
    await flushSaves();
    expect(disk).toMatchObject({
      revision: 4,
      open: STORED.open,
      selected: STORED.selected,
      preferences: { panelWidth: 512, railMode: 'collapsed' },
    });
    expect(daemonCalls).toEqual([]);
  });

  it('refuses a repository whose view cannot be read, and queues none of its view writes', async () => {
    await optInTestDeviceState(chassis(ASSOCIATIONS), () => repos);
    failReads = true;
    // Thrown, so the Open is refused with its reason and Retry instead of a
    // canvas mounting over defaults.
    await expect(readView('reg-a')).rejects.toMatchObject({ code: 'ORK_DEVICE_STATE_BRIDGE' });
    saveTabs('reg-a', tabs);
    savePresentation('reg-a', { viewMode: 'tree' });
    await flushSaves();
    expect([hasPending(), viewWrites]).toEqual([false, 0]);

    failReads = false;
    await readView('reg-a');
    savePresentation('reg-a', { viewMode: 'tree' });
    await flushSaves();
    expect(viewWrites).toBe(1);
  });

  it('keeps the legacy daemon adapter’s view read tolerant, as before', async () => {
    const failing: ArrangementRpc = (() => Promise.reject(new Error('down'))) as ArrangementRpc;
    setArrangementTransport(failing);
    expect(await readView('reg-a')).toBeNull();
  });

  it('refuses unread writes at the adapter too, as a backstop', async () => {
    const store = deviceStateArrangement(
      nativeDeviceStateBridge(chassis(ASSOCIATIONS) as DeviceStateInvoke),
      testAssociations(readTestAssociations(ASSOCIATIONS)!, () => repos),
    );
    await expect(store.patchState({ selected: null })).rejects.toThrow(/has not been read/);
    await expect(store.writeView('reg-a', { presentation: { viewMode: 'tree' } })).rejects.toThrow(
      /has not been read/,
    );
    expect([disk.revision, viewWrites]).toEqual([0, 0]);
    await store.readState();
    await store.readView('reg-a');
    await store.patchState({ selected: null });
    await store.writeView('reg-a', { presentation: { viewMode: 'tree' } });
    expect([disk.revision, viewWrites]).toEqual([1, 1]);
  });
});

/**
 * The connection's half, pinned in its source the way `repos/restore.test.ts`
 * pins the restore order: the provider is not rendered in this suite.
 */
describe('the connection wiring for the opt-in', () => {
  const CONNECTION = readFileSync(
    fileURLToPath(new URL('../data/connection.tsx', import.meta.url)),
    'utf8',
  );

  it('restores at mount, before attach could read or reopen anything', () => {
    const mount = CONNECTION.indexOf('deviceRestoreRef.current = restoreFromTestDeviceState(');
    const attach = CONNECTION.indexOf('const deviceState = await deviceRestoreRef.current');
    expect(mount).toBeGreaterThan(0);
    expect(mount).toBeLessThan(attach);
    // The wait comes before the session exists, so nothing opens over an
    // arrangement that is still unread.
    expect(attach).toBeLessThan(CONNECTION.indexOf("{ op: 'session.open' }"));
    expect(CONNECTION).toContain('.then((started) => started.restored.then(() => started.optedIn));');
    expect(attach).toBeLessThan(CONNECTION.indexOf('const stored = await readState();'));
    // An opted-in window never falls back to attach's own read.
    expect(CONNECTION).toContain('if (!deviceState) {\n            if (!restoredRef.current) {');
  });

  it('gives back the handle of an Open whose view could not be read', () => {
    const read = CONNECTION.indexOf('await readView(registration);');
    const release = CONNECTION.indexOf("op: 'repo.close', args: [repository.handle], session");
    expect(read).toBeGreaterThan(0);
    expect(release).toBeGreaterThan(read);
    expect(release).toBeLessThan(CONNECTION.indexOf('resolveRepo(state, key, {'));
    expect(CONNECTION).toContain('handlesRef.current.delete(registration);\n          }');
  });
});
