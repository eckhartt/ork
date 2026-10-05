import type { DeviceState, DeviceStatePatch, DeviceView, DeviceViewPatch, GraphRef } from '@ork/core/types';
import type { DeviceStateBridge } from './arrangement.js';

/**
 * The page's half of the native ClientPersistence bridge (`01M44WRCFC`).
 *
 * Each call is one `device_state` chassis command, which runs the CLI's
 * `device-state bridge` — no daemon involved. The request names one of four
 * store operations and its arguments, never a path or a home. A rejection is
 * the store's own `ORK_DEVICE_STATE_*` refusal or the bridge's
 * `ORK_DEVICE_STATE_BRIDGE`, and either way nothing is confirmed saved — the
 * arrangement keeps that save pending.
 */

/** The chassis invoke, narrowed: one command, one argument. */
export type DeviceStateInvoke = (command: 'device_state', args: { request: unknown }) => Promise<unknown>;

/** A chassis rejection, as the error the save banner and its Retry read. */
export class DeviceStateError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'DeviceStateError';
  }
}

function rejection(err: unknown): DeviceStateError {
  if (typeof err === 'object' && err !== null) {
    const { code, message } = err as { code?: unknown; message?: unknown };
    if (typeof code === 'string') {
      return new DeviceStateError(typeof message === 'string' ? message : code, code);
    }
  }
  const text = err instanceof Error ? err.message : String(err);
  return new DeviceStateError(`${text} — nothing is confirmed saved`, 'ORK_DEVICE_STATE_BRIDGE');
}

export function nativeDeviceStateBridge(invoke: DeviceStateInvoke): DeviceStateBridge {
  const call = async <T>(request: Record<string, unknown>): Promise<T> => {
    try {
      return (await invoke('device_state', { request })) as T;
    } catch (err) {
      throw rejection(err);
    }
  };
  return {
    readState: () => call<DeviceState>({ op: 'readState' }),
    patchState: (patch: DeviceStatePatch) => call<DeviceState>({ op: 'patchState', patch }),
    readView: (ref: GraphRef) => call<{ view: DeviceView; refusal: string | null }>({ op: 'readView', ref }),
    writeView: (ref: GraphRef, patch: DeviceViewPatch) => call({ op: 'writeView', ref, patch }),
  };
}
