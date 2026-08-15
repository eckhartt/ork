import { describe, expect, it } from 'vitest';
import { readActivityOpen } from './activityPrefs.js';
import {
  DEFAULT_RAIL_MODE,
  readRailMode,
  toggleRailMode,
  writeRailMode,
  type RailMode,
} from './railPrefs.js';
import { readView } from './viewMode.js';

/**
 * The rail's manual shape, as a stored preference.
 *
 * A pin that came undone on every reload would not be a pin, so this is the
 * half of the feature the reader notices only when it is missing — and the half
 * that can quietly break the rest of the `layout/` document if it writes the
 * file the wrong way.
 */

describe('readRailMode', () => {
  it('lets the width decide until something says otherwise', () => {
    expect(DEFAULT_RAIL_MODE).toBe('auto');
    expect(readRailMode({})).toBe('auto');
  });

  it('reads the mode back out of its own key', () => {
    expect(readRailMode({ rail: { mode: 'collapsed' } })).toBe('collapsed');
    expect(readRailMode({ rail: { mode: 'auto' } })).toBe('auto');
  });

  it.each([
    ['nothing at all', null],
    ['a string', 'collapsed'],
    ['an array', []],
    ['the key holding something else', { rail: 'collapsed' }],
    ['a mode nobody recognises', { rail: { mode: 'expanded' } }],
    ['a mode of the wrong type', { rail: { mode: 3 } }],
    ['an empty object under the key', { rail: {} }],
  ])('answers with the default rather than throwing: %s', (_what, stored) => {
    // The file is on a branch a person can edit and a merge can conflict over.
    // "Let the width decide" is the one answer that is never wrong.
    expect(readRailMode(stored)).toBe('auto');
  });

  it('reads back exactly what was written, both ways', () => {
    for (const mode of ['auto', 'collapsed'] as const) {
      expect(readRailMode(writeRailMode(null, mode))).toBe(mode);
    }
  });
});

describe('writeRailMode', () => {
  it('leaves every other key in the document alone', () => {
    // The whole reason each preference owns one key: the page's single writer
    // saves the file, and a key that replaced the document would delete the
    // rest of it a save at a time, with a commit each.
    const stored = {
      view: { mode: 'tree', direction: 'DOWN' },
      activity: { open: true },
      split: { panel: 421 },
    };
    const next = writeRailMode(stored, 'collapsed');
    expect(readView(next)).toEqual({ mode: 'tree', direction: 'DOWN' });
    expect(readActivityOpen(next)).toBe(true);
    expect(next.split).toEqual({ panel: 421 });
  });

  it('does not mutate what it was handed', () => {
    const stored = { view: { mode: 'tree' } };
    writeRailMode(stored, 'collapsed');
    expect(stored).toEqual({ view: { mode: 'tree' } });
  });

  it('starts a document from an unreadable one rather than refusing', () => {
    expect(writeRailMode('not a document', 'collapsed')).toEqual({ rail: { mode: 'collapsed' } });
  });
});

describe('toggleRailMode', () => {
  it('flips between the two modes and only those two', () => {
    expect(toggleRailMode('auto')).toBe('collapsed');
    expect(toggleRailMode('collapsed')).toBe('auto');
  });

  it('is its own inverse — one button, no third state to get stuck in', () => {
    for (const mode of ['auto', 'collapsed'] as const) {
      expect(toggleRailMode(toggleRailMode(mode))).toBe(mode);
    }
  });

  it('never asks for a rail pinned OPEN', () => {
    // There is deliberately no `expanded`: a strip on a genuinely narrow region
    // is protecting the canvas, and pinning the rail open there would crush the
    // thing the rail is a control for.
    const reachable = new Set<RailMode>(['auto', toggleRailMode('auto'), toggleRailMode('collapsed')]);
    expect([...reachable].sort()).toEqual(['auto', 'collapsed']);
  });
});
