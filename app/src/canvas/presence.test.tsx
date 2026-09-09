import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ServerEvent } from '@ork/core/types';
import {
  PRESENCE_DOT_CLASS,
  PRESENCE_DOT_COLOR,
  PresenceContext,
  PresenceStore,
  collapseState,
} from './presence.js';
import { NodeMenuBody } from './Prompts.js';

/**
 * The presence picture in the window: the three-way collapse, the store's
 * render-nothing-while-unverified rule, and the node menu's chip — the ONE
 * place the raw vocabulary appears. Spec `01m1ed8t8t`, section "Presence";
 * ruling `01m1eb007s`.
 */

const presence = (
  atc: 'never' | 'connected' | 'lost',
  tethers: { node: string; state: string; lastMsg: string }[],
  // The atc connection generation and the sequence within it. Nothing the
  // collapse does depends on them; they ride on every presence event because
  // a reader has to be able to tell a missed one from a reconnected fleet.
  generation = 1,
  sequence = 1,
): ServerEvent => ({ type: 'presence', atc, tethers, generation, sequence });

describe('the three-way collapse', () => {
  it('maps running to working and needs_you to needs-attention', () => {
    expect(collapseState('running')).toBe('working');
    expect(collapseState('needs_you')).toBe('needs-attention');
  });

  it('lands done AND anything unrecognized on idle — forward compatibility, not a crash', () => {
    expect(collapseState('done')).toBe('idle');
    expect(collapseState('unknown')).toBe('idle');
    expect(collapseState('compacting')).toBe('idle');
    expect(collapseState('')).toBe('idle');
  });
});

describe('nothing animates', () => {
  it('the dot is static paint — no pulse, no transition; this canvas never animates', () => {
    expect(PRESENCE_DOT_CLASS).not.toMatch(/animate|transition|pulse|motion/);
    for (const color of Object.values(PRESENCE_DOT_COLOR)) {
      expect(color).toMatch(/^var\(--color-/);
    }
  });
});

describe('the store', () => {
  it('starts at never with nothing to show', () => {
    const store = new PresenceStore();
    expect(store.atc).toBe('never');
    expect(store.entryFor('N1')).toBeNull();
  });

  it('answers per node while connected', () => {
    const store = new PresenceStore();
    store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: 'building' }]));
    expect(store.atc).toBe('connected');
    expect(store.entryFor('N1')).toEqual({ state: 'running', lastMsg: 'building' });
    expect(store.entryFor('N2')).toBeNull();
  });

  it('renders NOTHING while atc is lost — the table is kept, not trusted', () => {
    const store = new PresenceStore();
    store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: 'x' }]));
    // The wire still carries the table on a lost broadcast; the window's
    // ruling is that no dot and no chip draws from it.
    store.apply(presence('lost', [{ node: 'N1', state: 'running', lastMsg: 'x' }]));
    expect(store.atc).toBe('lost');
    expect(store.entryFor('N1')).toBeNull();
  });

  it('keeps entry identity when nothing changed — the getSnapshot contract', () => {
    const store = new PresenceStore();
    const row = { node: 'N1', state: 'running', lastMsg: 'same' };
    store.apply(presence('connected', [row]));
    const first = store.entryFor('N1');
    store.apply(presence('connected', [{ ...row }]));
    expect(store.entryFor('N1')).toBe(first);
    store.apply(presence('connected', [{ ...row, lastMsg: 'moved' }]));
    expect(store.entryFor('N1')).not.toBe(first);
  });

  it('notifies subscribers on apply, and ignores every other event type', () => {
    const store = new PresenceStore();
    let calls = 0;
    store.subscribe(() => calls++);
    store.apply({ type: 'follow', id: 'N1' });
    store.apply({ type: 'zoom', id: 'N1', newTab: false });
    expect(calls).toBe(0);
    store.apply(presence('connected', []));
    expect(calls).toBe(1);
  });

  it('a node dropped from the table stops answering', () => {
    const store = new PresenceStore();
    store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: '' }]));
    store.apply(presence('connected', []));
    expect(store.entryFor('N1')).toBeNull();
  });
});

describe('the node menu chip', () => {
  const renderMenu = (store: PresenceStore, presenceId: string | null) =>
    renderToStaticMarkup(
      createElement(
        PresenceContext.Provider,
        { value: store },
        createElement(NodeMenuBody, { items: [], onPick: () => {}, presenceId }),
      ),
    );

  it('shows the RAW state string and lastMsg — the one place they appear', () => {
    const store = new PresenceStore();
    store.apply(
      presence('connected', [{ node: 'N1', state: 'needs_you', lastMsg: 'may I run npm?' }]),
    );
    const markup = renderMenu(store, 'N1');
    expect(markup).toContain('needs_you');
    expect(markup).toContain('may I run npm?');
  });

  it('draws nothing for an untethered node, and nothing at all while atc is not connected', () => {
    const store = new PresenceStore();
    store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: 'x' }]));
    expect(renderMenu(store, 'N2')).not.toContain('running');

    store.apply(presence('lost', [{ node: 'N1', state: 'running', lastMsg: 'x' }]));
    expect(renderMenu(store, 'N1')).not.toContain('running');
  });

  it('draws nothing when no id is passed — the mounted-but-idle chrome', () => {
    const store = new PresenceStore();
    store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: 'x' }]));
    expect(renderMenu(store, null)).not.toContain('running');
  });
});
