import { describe, expect, it } from 'vitest';
import { DEFAULT_RAIL_MODE, toggleRailMode, type RailMode } from './railPrefs.js';

/**
 * The rail's manual shape, as a stored preference.
 *
 * A pin that came undone on every restart would not be a pin. Where the mode
 * is stored is `state/arrangement.ts` and what a stored value may be is
 * `@ork/core`'s `viewState`; what is left here is the default and the toggle.
 */

describe('the rail mode', () => {
  it('lets the width decide until something says otherwise', () => {
    // The default the specification names: rail auto. What a stored value
    // means is `@ork/core`'s `viewState`, and it is validated there.
    expect(DEFAULT_RAIL_MODE).toBe('auto');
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
