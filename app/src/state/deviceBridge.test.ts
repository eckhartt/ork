import { describe, expect, it } from 'vitest';
import { emptyDeviceState } from '@ork/core/types';
import { DeviceStateError, nativeDeviceStateBridge, type DeviceStateInvoke } from './deviceBridge.js';

/**
 * The page's half of the native bridge (`01M44WRCFC`): exactly one chassis
 * command, the four store operations as its requests, and every rejection
 * turned into an error carrying a code. The chassis half and the real
 * round trip through the CLI are `src-tauri/src/device_state.rs`.
 */

function recording(answer: (request: unknown) => unknown) {
  const seen: { command: string; request: unknown }[] = [];
  const invoke: DeviceStateInvoke = async (command, args) => {
    seen.push({ command, request: args.request });
    return answer(args.request);
  };
  return { seen, bridge: nativeDeviceStateBridge(invoke) };
}

const A = { serviceId: 'svc-1', graphId: 'G1' };

describe('the native device-state bridge, from the page', () => {
  it('sends each operation as one device_state request', async () => {
    const { seen, bridge } = recording(() => emptyDeviceState());
    await bridge.readState();
    await bridge.patchState({ open: [A], selected: A });
    await bridge.readView(A);
    await bridge.writeView(A, { presentation: { viewMode: 'tree' } });
    expect(seen).toEqual([
      { command: 'device_state', request: { op: 'readState' } },
      { command: 'device_state', request: { op: 'patchState', patch: { open: [A], selected: A } } },
      { command: 'device_state', request: { op: 'readView', ref: A } },
      { command: 'device_state', request: { op: 'writeView', ref: A, patch: { presentation: { viewMode: 'tree' } } } },
    ]);
  });

  it('keeps the store’s refusal code', async () => {
    const { bridge } = recording(() => {
      throw { code: 'ORK_DEVICE_STATE_WRITE_FAILED', message: 'could not write state.json — nothing was saved' };
    });
    await expect(bridge.patchState({ selected: null })).rejects.toMatchObject({
      name: 'DeviceStateError',
      code: 'ORK_DEVICE_STATE_WRITE_FAILED',
    });
  });

  it('turns any other rejection into an unconfirmed bridge failure', async () => {
    const { bridge } = recording(() => {
      throw 'ipc closed';
    });
    const failure = await bridge.readState().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(DeviceStateError);
    expect(failure).toMatchObject({ code: 'ORK_DEVICE_STATE_BRIDGE' });
  });
});
