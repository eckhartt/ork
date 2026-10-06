import { describe, expect, it } from 'vitest';
import type { ConnectionSettingsRead } from '../remote/bridge.js';
import { ConnectionSettings } from './connections.js';

/**
 * The connection settings' state and actions (owner ruling D2, ticket
 * `01M44WRMWZ`): every change goes through the bridge — the CLI's own
 * configuration code — and reads the settings back; failures say their code
 * and leave nothing claimed; the mode is a next-launch change, said so.
 */

const SERVICE = 'svc_0123456789abcdef';

function bridge(overrides: Record<string, unknown> = {}) {
  const calls: Array<[string, unknown]> = [];
  let read: ConnectionSettingsRead = { mode: 'legacy', profiles: [], associations: [], refused: [] };
  const b = {
    calls,
    setRead: (next: ConnectionSettingsRead) => (read = next),
    settings: async () => (calls.push(['settings', null]), read),
    saveProfile: async (input: unknown) => {
      calls.push(['saveProfile', input]);
      return { profile: { profileId: 'htpc', serviceId: SERVICE, origin: 'https://ork.example', credentialAccount: 'gui', storeHint: 'security add-generic-password -s ork -a gui -w' } };
    },
    associate: async (input: unknown) => {
      calls.push(['associate', input]);
      return { association: { checkout: '/work/a', profileId: 'htpc', serviceId: SERVICE, graphId: 'G1', verifiedAt: 'now' }, graph: { graphId: 'G1', displayName: 'acme/plans', availability: 'available' } };
    },
    setMode: async (mode: unknown) => (calls.push(['setMode', mode]), { mode: mode as 'direct', appliesAt: 'next-launch' as const }),
    graphs: async (profileId: string) => (calls.push(['graphs', profileId]), { serviceId: SERVICE, graphs: [{ graphId: 'G1', displayName: 'acme/plans', availability: 'available' }] }),
    ...overrides,
  };
  return b;
}

describe('connection settings', () => {
  it('saves a profile with trimmed fields, says how to store its key, and reads the settings back', async () => {
    const b = bridge();
    const s = new ConnectionSettings(b as never);
    expect(await s.saveProfile({ profileId: ' htpc ', origin: ' https://ork.example ', serviceId: SERVICE, account: ' gui ', replace: false })).toBe(true);
    expect(b.calls[0]).toEqual(['saveProfile', { profileId: 'htpc', origin: 'https://ork.example', serviceId: SERVICE, account: 'gui', replace: false }]);
    expect(b.calls[1]![0]).toBe('settings');
    expect(s.state.notice).toEqual({ tone: 'ok', text: expect.stringMatching(/not stored by Ork.*security add-generic-password -s ork -a gui -w/) });
  });

  it('a refusal is shown with its code, and nothing is read back as if it saved', async () => {
    const b = bridge({ saveProfile: async () => { throw { code: 'ORK_CONFLICT', message: "profile 'htpc' already exists" }; } });
    const s = new ConnectionSettings(b as never);
    expect(await s.saveProfile({ profileId: 'htpc', origin: 'https://x', serviceId: SERVICE, account: 'gui', replace: false })).toBe(false);
    expect(s.state.notice).toEqual({ tone: 'error', text: "profile 'htpc' already exists (ORK_CONFLICT)" });
    expect(b.calls.some(([op]) => op === 'settings')).toBe(false);
    expect(s.state.busy).toBe(false);
  });

  it('checks a profile by listing its graphs; a missing key is reported, not hidden', async () => {
    const s = new ConnectionSettings(bridge() as never);
    await s.checkProfile('htpc');
    expect(s.state.checks.get('htpc')).toEqual({ state: 'ok', graphs: [{ graphId: 'G1', displayName: 'acme/plans', availability: 'available' }] });
    const failing = new ConnectionSettings(bridge({ graphs: async () => { throw { code: 'ORK_CREDENTIAL_UNAVAILABLE', message: 'no key is stored' }; } }) as never);
    await failing.checkProfile('htpc');
    expect(failing.state.checks.get('htpc')).toEqual({ state: 'failed', code: 'ORK_CREDENTIAL_UNAVAILABLE', message: 'no key is stored' });
  });

  it('associates through the service, and saves the mode for the next launch only', async () => {
    const b = bridge();
    const s = new ConnectionSettings(b as never);
    await s.associate({ profileId: 'htpc', graphId: ' G1 ', checkout: ' /work/a ', replace: false });
    expect(b.calls[0]).toEqual(['associate', { profileId: 'htpc', graphId: 'G1', checkout: '/work/a', replace: false }]);
    expect(s.state.notice?.text).toMatch(/associated with acme\/plans/);
    await s.setMode('direct');
    expect(s.state.pendingMode).toBe('direct');
    expect(s.state.notice?.text).toMatch(/when it next starts/);
  });

  it('one action at a time', async () => {
    let release!: () => void;
    const b = bridge({ setMode: () => new Promise((resolve) => (release = () => resolve({ mode: 'direct', appliesAt: 'next-launch' }))) });
    const s = new ConnectionSettings(b as never);
    const first = s.setMode('direct');
    expect(await s.setMode('legacy')).toBe(false);
    release();
    expect(await first).toBe(true);
  });

  it('a settings read that fails is shown, not replaced by defaults', async () => {
    const s = new ConnectionSettings(bridge({ settings: async () => { throw { code: 'ORK_DEVICE_STATE_INVALID', message: 'the profile record is unreadable' }; } }) as never);
    await s.load();
    expect(s.state).toMatchObject({ read: null, loadError: 'the profile record is unreadable' });
  });
});
