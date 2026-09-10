import { describe, expect, it } from 'vitest';
import { DEFAULT_VIEW, sameView } from './viewMode.js';

/**
 * What is left of the view mode once it stopped living in a `layout/` document
 * on the data branch (`01M21W86W9`): the default, and the comparison a save
 * decides on. Reading and writing a stored view is `@ork/core`'s `viewState`,
 * which the daemon validates with and which is tested there.
 */

describe('canvas view mode', () => {
  it('defaults to nested, left to right', () => {
    expect(DEFAULT_VIEW).toEqual({ mode: 'nested', direction: 'RIGHT' });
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
