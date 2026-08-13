import { describe, expect, it } from 'vitest';
import { DEFAULT_VIEW, readView, sameView, writeView } from './viewMode.js';

describe('canvas view mode', () => {
  it('defaults to nested, left to right', () => {
    expect(DEFAULT_VIEW).toEqual({ mode: 'nested', direction: 'RIGHT' });
  });

  it('reads a stored view back', () => {
    expect(readView({ view: { mode: 'tree', direction: 'DOWN' } })).toEqual({
      mode: 'tree',
      direction: 'DOWN',
    });
  });

  it('falls back to the default for anything it cannot read', () => {
    // A layout file is on a branch people and merges can both touch, and an
    // older build could have written it. None of that is worth a canvas that
    // will not open.
    for (const stored of [null, undefined, 42, 'tree', [], {}, { view: null }, { view: 'tree' }]) {
      expect(readView(stored)).toEqual(DEFAULT_VIEW);
    }
  });

  it('takes the half it recognises when only one field is bad', () => {
    expect(readView({ view: { mode: 'tree', direction: 'sideways' } })).toEqual({
      mode: 'tree',
      direction: 'RIGHT',
    });
    expect(readView({ view: { mode: 'radial', direction: 'DOWN' } })).toEqual({
      mode: 'nested',
      direction: 'DOWN',
    });
  });

  it('keeps everything else in the layout file', () => {
    // Canvas state accumulates. A writer that replaced the document with its
    // own one key would delete the rest of it a commit at a time.
    const stored = { camera: { x: 1, y: 2 }, panes: ['a'] };
    expect(writeView(stored, { mode: 'tree', direction: 'DOWN' })).toEqual({
      camera: { x: 1, y: 2 },
      panes: ['a'],
      view: { mode: 'tree', direction: 'DOWN' },
    });
  });

  it('writes a whole file from nothing at all', () => {
    expect(writeView(null, DEFAULT_VIEW)).toEqual({ view: DEFAULT_VIEW });
  });

  it('round-trips', () => {
    for (const mode of ['nested', 'tree'] as const) {
      for (const direction of ['RIGHT', 'DOWN'] as const) {
        expect(readView(writeView({}, { mode, direction }))).toEqual({ mode, direction });
      }
    }
  });

  it('compares by value, which is what a save decides on', () => {
    expect(sameView({ mode: 'tree', direction: 'RIGHT' }, { mode: 'tree', direction: 'RIGHT' })).toBe(
      true,
    );
    expect(sameView({ mode: 'tree', direction: 'RIGHT' }, { mode: 'tree', direction: 'DOWN' })).toBe(
      false,
    );
  });
});
