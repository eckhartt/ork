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
import { setCurrentRepo } from '../launch/repoScope.js';

/**
 * The presence picture in the window: the three-way collapse, the store's
 * render-nothing-while-unverified rule, and the node menu's chip — the ONE
 * place the raw vocabulary appears. Spec `01m1ed8t8t`, section "Presence";
 * ruling `01m1eb007s`.
 */

/**
 * The registration this window has selected, for the whole file.
 *
 * Presence is repository-qualified (`01M21W88E2`): the daemon sends the whole
 * machine's table and the store answers only for the selected repository, so
 * every fixture below has to say which repository it is standing in.
 */
const REPO = 'reg-selected';
setCurrentRepo(REPO);

const presence = (
  atc: 'never' | 'connected' | 'lost',
  tethers: { node: string; state: string; lastMsg: string; registration?: string }[],
  // The atc connection generation and the sequence within it. Nothing the
  // collapse does depends on them; they ride on every presence event because
  // a reader has to be able to tell a missed one from a reconnected fleet.
  generation = 1,
  sequence = 1,
): ServerEvent => ({
  type: 'presence',
  atc,
  tethers: tethers.map((t) => ({ registration: REPO, ...t })),
  generation,
  sequence,
});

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

  it('notifies subscribers on apply, and ignores every event that is not the fleet', () => {
    const store = new PresenceStore();
    let calls = 0;
    store.subscribe(() => calls++);
    expect(store.apply({ type: 'session', sessionId: 's', event: null })).toEqual({ kind: 'ignored' });
    expect(store.apply({ type: 'pty', ptyId: 'p', data: 'x' })).toEqual({ kind: 'ignored' });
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

  it('answers only for the selected repository — two clones share node IDs', () => {
    // The daemon sends the whole machine's table: one listener, every open
    // repository. A worker on the *other* clone's node with the same ID must
    // not light this canvas up (`01M21RJYQP`, decision 3: "so that matching
    // node IDs do not alias drafts or tethers").
    const store = new PresenceStore();
    store.apply(
      presence('connected', [
        { node: 'SHARED', state: 'running', lastMsg: 'mine', registration: REPO },
        { node: 'SHARED', state: 'needs_you', lastMsg: 'theirs', registration: 'reg-other' },
        { node: 'THEIRS', state: 'running', lastMsg: 'theirs only', registration: 'reg-other' },
      ]),
    );
    expect(store.entryFor('SHARED')).toEqual({ state: 'running', lastMsg: 'mine' });
    expect(store.entryFor('THEIRS')).toBeNull();

    // …and switching to that repository shows its rows, from the picture the
    // store already holds — a switch must not wait for a fresh event.
    setCurrentRepo('reg-other');
    try {
      expect(store.entryFor('SHARED')).toEqual({ state: 'needs_you', lastMsg: 'theirs' });
      expect(store.entryFor('THEIRS')).toEqual({ state: 'running', lastMsg: 'theirs only' });
    } finally {
      setCurrentRepo(REPO);
    }
  });

  it('shows nothing at all with no repository selected — the welcome screen', () => {
    const store = new PresenceStore();
    store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: 'x' }]));
    setCurrentRepo(null);
    try {
      expect(store.entryFor('N1')).toBeNull();
    } finally {
      setCurrentRepo(REPO);
    }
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

/**
 * The fleet sequence: how this window tells "I missed one" from "atc went away
 * and came back", and what it does about either.
 *
 * Specification `01M21RJYQP`, decision 4: "Presence and attachment events
 * carry the ATC listener connection generation and a per-generation strictly
 * increasing sequence … A gap or generation change makes the UI refresh
 * presence from the next settled snapshot; it never synthesizes an
 * attachment."
 */
describe('the fleet sequence', () => {
  const attach = (generation: number, sequence: number): ServerEvent => ({
    type: 'attach',
    registration: REPO,
    checkout: '/tmp/repo',
    node: 'N1',
    generation,
    sequence,
  });

  it('takes the first event of a generation as a baseline, not as a gap', () => {
    // A stream attaching mid-connection reads whatever number the last
    // broadcast reached, so a window that opened at 47 has missed nothing.
    const store = new PresenceStore();
    expect(store.apply(presence('connected', [], 3, 47))).toEqual({ kind: 'applied' });
    expect(store.awaitingRefresh).toBe(false);
  });

  it('calls a hole in one generation a gap', () => {
    const store = new PresenceStore();
    store.apply(presence('connected', [], 3, 47));
    expect(store.apply(presence('connected', [], 3, 48))).toEqual({ kind: 'applied' });
    expect(store.apply(presence('connected', [], 3, 50))).toEqual({ kind: 'gap' });
  });

  it('counts attachments too — one counter, or a lost attach hides in it', () => {
    // The two families share a sequence because they are two kinds of fact
    // about one listener. Counting only presence would let an attachment go
    // missing without leaving a hole anywhere a reader could see.
    const store = new PresenceStore();
    store.apply(presence('connected', [], 1, 1));
    expect(store.apply(attach(1, 2))).toEqual({ kind: 'applied' });
    expect(store.apply(presence('connected', [], 1, 3))).toEqual({ kind: 'applied' });
    expect(store.apply(attach(1, 5))).toEqual({ kind: 'gap' });
  });

  it('calls a new generation a reconnect, which is a different question', () => {
    // Only this one means the listener disconnected — the fact that cancels a
    // pending follow. A gap inside one connection does not.
    const store = new PresenceStore();
    store.apply(presence('connected', [], 3, 9));
    expect(store.apply(presence('connected', [], 4, 1))).toEqual({ kind: 'reconnected' });
  });

  it('stops showing the table after a gap it cannot fill, until a whole one arrives', () => {
    // A gap seen on an `attach` is the case that matters: an attachment
    // carries no table, so the window knows it missed something and has
    // nothing to replace the picture with. Stale liveness shown as live is
    // worse than none — the same rule the disconnected case follows.
    const store = new PresenceStore();
    store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: '' }], 1, 1));
    expect(store.entryFor('N1')).not.toBeNull();
    store.apply(attach(1, 4));
    expect(store.awaitingRefresh).toBe(true);
    expect(store.entryFor('N1')).toBeNull();
    // The next settled snapshot IS the refresh: the daemon sends the whole
    // table on every change, so there is nothing to ask for.
    store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: '' }], 1, 5));
    expect(store.awaitingRefresh).toBe(false);
    expect(store.entryFor('N1')).not.toBeNull();
  });

  it('synthesizes no attachment from a refresh', () => {
    // The store has one entry point and it takes wire events. There is no
    // path from a presence table to an attachment, which is what "it never
    // synthesizes an attachment" has to mean in code.
    const store = new PresenceStore();
    const steps = [
      store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: '' }], 2, 1)),
      store.apply(presence('connected', [{ node: 'N1', state: 'running', lastMsg: '' }], 2, 2)),
    ];
    expect(steps.every((step) => step.kind === 'applied')).toBe(true);
  });
});
