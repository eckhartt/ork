import { describe, expect, it } from 'vitest';
import {
  clampSelection,
  isRecent,
  moveSelection,
  NO_SELECTION,
  openable,
  recentsIntent,
  spawnsWorkspace,
  type RecentRepo,
} from './recentRepos.js';

/**
 * What the list decides, without a chassis: where the selection sits, what a
 * keypress means, and which rows an open is allowed to act on.
 */

const repo = (path: string, missing = false): RecentRepo => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  lastOpened: '2026-08-14T09:00:00Z',
  missing,
});

const THREE = [repo('/work/a'), repo('/work/b'), repo('/work/c')];

describe('selection', () => {
  it('preselects the first entry', () => {
    expect(clampSelection(THREE.length, 0)).toBe(0);
  });

  it('has nothing to select in an empty list', () => {
    expect(clampSelection(0, 0)).toBe(NO_SELECTION);
  });

  it('keeps a selection in range when the list shrinks under it', () => {
    // A removal is the ordinary way this happens.
    expect(clampSelection(2, 5)).toBe(1);
  });

  it('moves one entry at a time and stops at either end', () => {
    expect(moveSelection(3, 0, 1)).toBe(1);
    expect(moveSelection(3, 2, 1)).toBe(2);
    expect(moveSelection(3, 0, -1)).toBe(0);
  });

  it('moves from nothing selected onto the first entry', () => {
    expect(moveSelection(3, NO_SELECTION, 1)).toBe(1);
  });
});

describe('keys', () => {
  it('reads Return as an open and the arrows as a move', () => {
    expect(recentsIntent('Enter')).toBe('open');
    expect(recentsIntent('ArrowUp')).toBe('previous');
    expect(recentsIntent('ArrowDown')).toBe('next');
  });

  it('means nothing by anything else', () => {
    for (const key of ['a', 'Escape', 'Tab', ' ']) expect(recentsIntent(key)).toBeNull();
  });
});

describe('what an open acts on', () => {
  it('opens the entry at the index', () => {
    expect(openable(THREE, 1)?.path).toBe('/work/b');
  });

  it('opens nothing for a path that is gone', () => {
    expect(openable([repo('/work/gone', true)], 0)).toBeNull();
  });

  it('opens nothing when there is no entry there', () => {
    expect(openable(THREE, 9)).toBeNull();
    expect(openable([], NO_SELECTION)).toBeNull();
  });
});

describe('what the failure zone asks', () => {
  it('knows the failed path is on the list', () => {
    expect(isRecent(THREE, '/work/b')).toBe(true);
  });

  it('knows a repo opened from somewhere else is not', () => {
    expect(isRecent(THREE, '/work/elsewhere')).toBe(false);
  });
});

describe('spawnsWorkspace', () => {
  /**
   * Rule 5 of decision `01M11DYFC3`: a plain click replaces the repo in this
   * window, a modified one opens a workspace of its own. Plain being the
   * replace is what keeps the single-window habit the app taught.
   */
  it('is replace for a plain click', () => {
    expect(spawnsWorkspace({})).toBe(false);
    expect(spawnsWorkspace({ metaKey: false, ctrlKey: false, shiftKey: false })).toBe(false);
  });

  it('is spawn for the three modifiers that open a new window everywhere else', () => {
    expect(spawnsWorkspace({ metaKey: true })).toBe(true);
    expect(spawnsWorkspace({ ctrlKey: true })).toBe(true);
    expect(spawnsWorkspace({ shiftKey: true })).toBe(true);
  });

  it('is spawn for any combination of them', () => {
    expect(spawnsWorkspace({ metaKey: true, shiftKey: true })).toBe(true);
  });

  it('reads a real event without being handed one', () => {
    // The shape is the overlap with KeyboardEvent and MouseEvent, so the same
    // rule answers Shift+Return and Cmd-click without either caller unpacking
    // its event first.
    const asKeyboard = { key: 'Enter', metaKey: false, ctrlKey: false, shiftKey: true };
    expect(spawnsWorkspace(asKeyboard)).toBe(true);
  });
});
