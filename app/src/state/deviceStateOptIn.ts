import { readGraphRef, type ApplicationState, type GraphRef } from '@ork/core/types';
import type { ReposState } from '../repos/repos.js';
import {
  deviceStateArrangement,
  readStateStrict,
  setArrangementStore,
  type GraphAssociations,
} from './arrangement.js';
import { IMMEDIATE, flushSaves, queueSave } from './saves.js';
import { nativeDeviceStateBridge, type DeviceStateInvoke } from './deviceBridge.js';

/**
 * **Test-only**: put this window's arrangement on ClientPersistence through
 * the native bridge, using graph associations a tester supplied explicitly
 * (`01M44WRCFC`).
 *
 * The production default stays the local daemon's adapter. Nothing here
 * derives a service or graph identity: a window whose chassis was not launched
 * with `ORK_TEST_DEVICE_STATE_ASSOCIATIONS` never leaves the daemon adapter,
 * and a checkout the tester did not associate is refused (its save stays
 * pending) rather than given an identity. Real association — remote profiles,
 * the cutover's conversion — is downstream work and replaces this.
 */

export interface TestAssociation {
  /** The checkout exactly as this window holds it (`OpenRepo.path`). */
  checkout: string;
  ref: GraphRef;
}

/** What the chassis hands over: strictly checked, or null for "not opted in". */
export function readTestAssociations(value: unknown): TestAssociation[] | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const graphs = (value as { graphs?: unknown }).graphs;
  if (!Array.isArray(graphs) || graphs.length === 0) return null;
  const out: TestAssociation[] = [];
  const checkouts = new Set<string>();
  for (const entry of graphs) {
    if (typeof entry !== 'object' || entry === null) return null;
    const { checkout, serviceId, graphId } = entry as Record<string, unknown>;
    if (typeof checkout !== 'string' || checkout === '' || checkouts.has(checkout)) return null;
    const ref = readGraphRef({ serviceId, graphId });
    if ('error' in ref) return null;
    checkouts.add(checkout);
    out.push({ checkout, ref });
  }
  return out;
}

/**
 * The associations, read against this window's live repository list: a
 * repository key maps to its checkout, and the checkout to the tester's graph.
 * A stored graph comes back keyed by its checkout, which is what a restore
 * reopens.
 */
export function testAssociations(entries: TestAssociation[], repos: () => ReposState): GraphAssociations {
  return {
    refOf(registration) {
      const repo = repos().open.find((entry) => entry.registration === registration || entry.key === registration);
      const path = repo?.path ?? registration;
      return entries.find((entry) => entry.checkout === path)?.ref ?? null;
    },
    resolve(ref) {
      const entry = entries.find(
        (candidate) => candidate.ref.serviceId === ref.serviceId && candidate.ref.graphId === ref.graphId,
      );
      // A stored graph the tester no longer associates restores as an
      // unavailable entry with no checkout to reopen.
      return {
        kind: 'registration',
        id: entry?.checkout ?? `${ref.serviceId}/${ref.graphId}`,
        checkout: entry?.checkout ?? '',
        displayName: ref.graphId,
        availability: entry === undefined ? 'unavailable' : 'available',
      };
    },
  };
}

/**
 * Ask the chassis whether this launch opted in and, if it did, switch the
 * arrangement store. Answers whether it switched. Any failure to ask is "not
 * opted in": the daemon adapter stays.
 */
export async function optInTestDeviceState(
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
  repos: () => ReposState,
): Promise<boolean> {
  let raw: unknown;
  try {
    raw = await invoke('device_state_test_associations');
  } catch {
    return false;
  }
  const entries = readTestAssociations(raw);
  if (entries === null) return false;
  setArrangementStore(
    deviceStateArrangement(nativeDeviceStateBridge(invoke as DeviceStateInvoke), testAssociations(entries, repos)),
  );
  return true;
}

/** The save-queue key the restore's read is held under until it lands. */
export const RESTORE_KEY = 'restore:device-state';

/** What the mount-time restore answers. */
export interface TestDeviceStateRestore {
  /** Whether this launch opted in. False: the daemon adapter reads as before. */
  optedIn: boolean;
  /**
   * Settles once a read has succeeded and the arrangement is applied — after
   * the first attempt, or after whichever Retry worked. Until then the window
   * opens no repository, so nothing can be shown or changed over defaults.
   */
  restored: Promise<void>;
}

/**
 * The window's mount-time restore under the test-only opt-in: switch the
 * store and read the arrangement straight from ClientPersistence, without
 * waiting for — or needing — a daemon connection.
 *
 * A read that fails is never answered with defaults. It is held in the save
 * queue under `RESTORE_KEY`, so the banner shows "arrangement not saved" with
 * the reason and its Retry runs the read again; until a read succeeds, the
 * window is not marked restored, the arrangement queues no write, and
 * `restored` stays unsettled.
 *
 * `claim` answers whether this window may still apply a stored arrangement (it
 * is applied once per window) and takes that right if so — called only after
 * a successful read.
 */
export async function restoreFromTestDeviceState(
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
  repos: () => ReposState,
  claim: () => boolean,
  restore: (state: ApplicationState) => void,
): Promise<TestDeviceStateRestore> {
  if (!(await optInTestDeviceState(invoke, repos))) {
    return { optedIn: false, restored: Promise.resolve() };
  }
  let settle!: () => void;
  const restored = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const attempt = async (): Promise<void> => {
    let stored: ApplicationState;
    try {
      stored = await readStateStrict();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `the stored arrangement could not be read from this device (${reason}); ` +
          'nothing will be saved until it is',
      );
    }
    if (claim()) restore(stored);
    settle();
  };
  queueSave(RESTORE_KEY, null, attempt, IMMEDIATE);
  await flushSaves([RESTORE_KEY]);
  return { optedIn: true, restored };
}
