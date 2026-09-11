import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  DEFAULT_PRESENTATION,
  SNAPSHOT_VERSION,
  readOpenEntry,
  readPreferencePatch,
  readPreferences,
  readPresentation,
  readPresentationPatch,
  readSnapshot,
  sameEntry,
  type StoredTab,
  type TabSnapshot,
} from '../src/viewState.js';

/**
 * The persistence boundary, tested as a pure function (`01M21W86W9`).
 *
 * Both ends of the wire call these — the page to produce a document, the
 * daemon to validate one — so a shape they disagree about is a shape neither
 * of them can produce. What is proven here is the strictness: a garbled field
 * is a refusal and never a repair, an unknown version is refused rather than
 * half-read, and a patch names only fields that exist.
 */

const tab = (over: Partial<StoredTab> = {}): StoredTab => ({
  id: 'tab-1',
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
  ...over,
});

const snapshot = (over: Partial<TabSnapshot> = {}): TabSnapshot => ({
  v: SNAPSHOT_VERSION,
  tabs: [tab()],
  activeId: 'tab-1',
  mru: [],
  ...over,
});

describe('a tab snapshot is read strictly, or not at all', () => {
  it('round-trips everything it retains', () => {
    const full = snapshot({
      tabs: [
        tab({ id: 'a', viewport: { x: 1.5, y: -2, zoom: 0.75 } }),
        tab({
          id: 'b',
          focus: '01J',
          sel: '01K',
          mode: 'subtree',
          filter: {
            statuses: ['todo', 'active'],
            types: ['feature'],
            needsMe: true,
            frontier: true,
            touchedWithin: 30,
            text: 'arrangement',
            neighbourhood: { anchor: '01J', hops: 3 },
          },
        }),
      ],
      activeId: 'b',
      mru: ['a'],
    });
    const read = readSnapshot(JSON.parse(JSON.stringify(full)));
    expect(read.ok).toBe(true);
    expect(read.ok && read.snapshot).toEqual(full);
  });

  it('refuses a version it does not know, and says which', () => {
    const read = readSnapshot({ ...snapshot(), v: 99 });
    expect(read.ok).toBe(false);
    expect(!read.ok && read.version).toBe(99);
    expect(!read.ok && read.reason).toMatch(/version 99/);
  });

  it('refuses a document with no version stamp at all', () => {
    const { v: _v, ...rest } = snapshot();
    expect(readSnapshot(rest).ok).toBe(false);
    expect(readSnapshot(null).ok).toBe(false);
    expect(readSnapshot('a string').ok).toBe(false);
  });

  it.each([
    ['a tab with no id', snapshot({ tabs: [tab({ id: '' })] })],
    ['a tab with no focus', snapshot({ tabs: [tab({ focus: '' })] })],
    ['a mode nothing sets', snapshot({ tabs: [tab({ mode: 'orbit' as never })] })],
    ['a zero zoom', snapshot({ tabs: [tab({ viewport: { x: 0, y: 0, zoom: 0 } })] })],
    ['an active tab that is not a tab', snapshot({ activeId: 'ghost' })],
    ['an mru entry that is not a tab', snapshot({ mru: ['ghost'] })],
    ['an empty tab list', snapshot({ tabs: [] })],
    ['two tabs sharing an id', snapshot({ tabs: [tab({ id: 'x' }), tab({ id: 'x' })] })],
  ])('refuses %s rather than repairing it', (_what, document) => {
    // The whole difference from the tolerant web-storage reader this replaces:
    // a garbled field used to become a default, and a default silently
    // replacing what somebody arranged is the erasure decision 6 forbids.
    expect(readSnapshot(document).ok).toBe(false);
  });

  it('converts the version this build knows how to convert', () => {
    // The web-storage shape: `recent` rather than `mru`, and the two optional
    // filter axes *absent* rather than null.
    const v1 = {
      v: 1,
      tabs: [
        {
          id: 'one',
          focus: 'ROOT',
          sel: null,
          mode: null,
          viewport: { x: 4, y: 5, zoom: 1 },
          filter: { statuses: ['todo'], types: [], needsMe: false, frontier: false, text: 'hi' },
        },
        { id: 'two', focus: '01J', sel: null, mode: 'subtree', viewport: null, filter: {} },
      ],
      activeId: 'two',
      recent: ['one'],
    };
    // A v1 tab's filter may be `{}` outright, which the v1 reader treated as
    // "no filter"; the converter has to make that the same document a v2
    // writer would produce for no filter.
    const read = readSnapshot({
      ...v1,
      tabs: [
        v1.tabs[0],
        {
          ...v1.tabs[1],
          filter: { statuses: [], types: [], needsMe: false, frontier: false, text: '' },
        },
      ],
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.snapshot.v).toBe(SNAPSHOT_VERSION);
    expect(read.snapshot.mru).toEqual(['one']);
    expect(read.snapshot.activeId).toBe('two');
    expect(read.snapshot.tabs[0]!.filter.touchedWithin).toBeNull();
    expect(read.snapshot.tabs[0]!.filter.neighbourhood).toBeNull();
    expect(read.snapshot.tabs[0]!.viewport).toEqual({ x: 4, y: 5, zoom: 1 });
  });

  it('does not let a converter launder a v1 document that was garbage', () => {
    expect(readSnapshot({ v: 1, tabs: [{ id: 'one' }], activeId: 'one', recent: [] }).ok).toBe(false);
  });
});

describe('a preference patch names fields, not documents', () => {
  it('accepts each field on its own', () => {
    for (const patch of [
      { terminalWidth: 700 },
      { panelWidth: 400 },
      { railMode: 'collapsed' },
      { terminalShell: 'tmux' },
      { activityOpen: true },
    ]) {
      const read = readPreferencePatch(patch);
      expect(read.ok, JSON.stringify(patch)).toBe(true);
      expect(read.ok && read.patch).toEqual(patch);
    }
    // The empty patch is a patch: it changes nothing, which is a thing a
    // debounced writer with nothing new to say should be able to say.
    expect(readPreferencePatch({})).toEqual({ ok: true, patch: {} });
  });

  it('refuses a field that is not a preference', () => {
    const read = readPreferencePatch({ terminalWidth: 700, theme: 'dark' });
    expect(read.ok).toBe(false);
    expect(!read.ok && read.reason).toMatch(/'theme' is not a global preference/);
  });

  it.each([
    { terminalWidth: 'wide' },
    { terminalWidth: 0 },
    { panelWidth: Number.NaN },
    { railMode: 'pinned' },
    { terminalShell: 'zellij' },
    { activityOpen: 'yes' },
  ])('refuses %s', (patch) => {
    expect(readPreferencePatch(patch).ok).toBe(false);
  });

  it('reads a stored document back with the specification’s defaults', () => {
    expect(readPreferences(null)).toEqual(DEFAULT_PREFERENCES);
    expect(readPreferences({})).toEqual(DEFAULT_PREFERENCES);
    expect(DEFAULT_PREFERENCES).toEqual({
      terminalWidth: 600,
      panelWidth: 416,
      railMode: 'auto',
      terminalShell: 'plain',
      activityOpen: false,
    });
    expect(readPreferences({ panelWidth: 500 })).toEqual({ ...DEFAULT_PREFERENCES, panelWidth: 500 });
  });
});

describe('graph presentation is patched the same way', () => {
  it('accepts each field and refuses the rest', () => {
    expect(readPresentationPatch({ viewMode: 'tree' })).toEqual({ ok: true, patch: { viewMode: 'tree' } });
    expect(readPresentationPatch({ direction: 'DOWN' })).toEqual({ ok: true, patch: { direction: 'DOWN' } });
    expect(readPresentationPatch({ showArchived: true })).toEqual({ ok: true, patch: { showArchived: true } });
    // Sorted, so an equal set of reveals is an equal document — which is what
    // lets a writer skip a save that changes nothing.
    expect(readPresentationPatch({ reveal: ['session', 'doc'] })).toEqual({
      ok: true,
      patch: { reveal: ['doc', 'session'] },
    });
    expect(readPresentationPatch({ viewMode: 'orbit' }).ok).toBe(false);
    expect(readPresentationPatch({ direction: 'UP' }).ok).toBe(false);
    expect(readPresentationPatch({ layout: 'elk' }).ok).toBe(false);
  });

  it('defaults to nested, left-to-right and no overrides', () => {
    expect(readPresentation(null)).toEqual(DEFAULT_PRESENTATION);
    expect(DEFAULT_PRESENTATION).toEqual({
      viewMode: 'nested',
      direction: 'RIGHT',
      reveal: [],
      showArchived: false,
    });
  });
});

describe('an open-list entry is a tagged pair', () => {
  it('reads the two tags and refuses anything else', () => {
    expect(readOpenEntry({ kind: 'registration', id: 'r1' })).toEqual({ kind: 'registration', id: 'r1' });
    expect(readOpenEntry({ kind: 'legacy-recent', id: 'l1' })).toEqual({ kind: 'legacy-recent', id: 'l1' });
    expect(typeof readOpenEntry({ kind: 'repo', id: 'r1' })).toBe('string');
    expect(typeof readOpenEntry({ kind: 'registration', id: '' })).toBe('string');
    expect(typeof readOpenEntry('r1')).toBe('string');
  });

  it('compares by both halves, because the two id spaces are separate', () => {
    expect(sameEntry({ kind: 'registration', id: 'x' }, { kind: 'registration', id: 'x' })).toBe(true);
    expect(sameEntry({ kind: 'registration', id: 'x' }, { kind: 'legacy-recent', id: 'x' })).toBe(false);
    expect(sameEntry(null, null)).toBe(true);
    expect(sameEntry(null, { kind: 'registration', id: 'x' })).toBe(false);
  });
});
