import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConnectionSettingsView, type ConnectionSettingsViewProps } from './ConnectionSettings.js';
import type { ConnectionSettingsState } from './connections.js';

/**
 * The connection settings panel as markup: what it offers, and — as much the
 * point — that it never asks for a key.
 */

const SERVICE = 'svc_0123456789abcdef';
const base: ConnectionSettingsState = {
  loading: false,
  read: {
    mode: 'legacy',
    profiles: [{ profileId: 'htpc', serviceId: SERVICE, origin: 'https://ork.example', credentialAccount: 'gui-key', storeHint: 'secret-tool store --label=x service ork account gui-key' }],
    associations: [{ checkout: '/work/plans', profileId: 'htpc', serviceId: SERVICE, graphId: '01J00000000000000000000001', verifiedAt: 'now' }],
    refused: [],
  },
  loadError: null,
  busy: false,
  notice: null,
  checks: new Map(),
  pendingMode: null,
};
const noop = () => {};
const render = (over: Partial<ConnectionSettingsViewProps> = {}, state: Partial<ConnectionSettingsState> = {}) =>
  renderToStaticMarkup(
    createElement(ConnectionSettingsView, {
      state: { ...base, ...state },
      windowMode: 'legacy',
      suggestedCheckout: null,
      onClose: noop,
      onSaveProfile: noop,
      onCheckProfile: noop,
      onAssociate: noop,
      onSetMode: noop,
      ...over,
    }),
  );

describe('the connection settings panel', () => {
  it('shows profiles by label and how to store a key, and associations — with no field for a key', () => {
    const out = render();
    expect(out).toContain('htpc');
    expect(out).toContain('key label gui-key');
    expect(out).toContain('secret-tool store --label=x service ork account gui-key');
    expect(out).toContain('/work/plans → 01J00000000000000000000001');
    expect(out).not.toMatch(/type="password"/);
    expect(out).not.toMatch(/placeholder="[^"]*\b(?:token|secret)\b/i);
    expect(out).toContain('key label in the OS credential store (not the key)');
  });

  it('says the mode applies at the next launch, and which mode this window started in', () => {
    const out = render({ windowMode: 'legacy' }, { pendingMode: 'direct' });
    expect(out).toContain('This window started in legacy mode; the saved change applies when it next starts');
  });

  it('reports a failed check and a refused action with their codes', () => {
    const out = render({}, {
      checks: new Map([['htpc', { state: 'failed', code: 'ORK_CREDENTIAL_UNAVAILABLE', message: 'no key is stored' }]]),
      notice: { tone: 'error', text: 'graph is suspended (ORK_UNAVAILABLE)' },
    });
    expect(out).toContain('no key is stored (ORK_CREDENTIAL_UNAVAILABLE)');
    expect(out).toContain('graph is suspended (ORK_UNAVAILABLE)');
  });

  it('offers the selected checkout for association, and graphs only once the service listed them', () => {
    expect(render({ suggestedCheckout: '/work/other' })).toContain('value="/work/other"');
    const listed = render({}, { checks: new Map([['htpc', { state: 'ok', graphs: [{ graphId: 'G1', displayName: 'acme/plans', availability: 'available' }, { graphId: 'G2', displayName: 'acme/old', availability: 'suspended' }] }]]) });
    expect(listed).toContain('acme/plans (available)');
    expect(listed).toMatch(/<option value="G2" disabled="">acme\/old \(suspended\)/);
  });

  it('says when the settings could not be read', () => {
    expect(render({}, { read: null, loadError: 'unreadable record' })).toContain('the settings could not be read: unreadable record');
  });
});
