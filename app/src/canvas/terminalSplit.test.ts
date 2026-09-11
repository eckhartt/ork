import { describe, expect, it } from 'vitest';
import { MIN_CANVAS_WIDTH } from './splitPane.js';
import {
  DEFAULT_TERMINAL_WIDTH,
  MIN_TERMINAL_WIDTH,
  clampTerminalWidth,
} from './terminalSplit.js';

/**
 * The terminal's half of the split, which is the panel's arithmetic with one
 * extra fact in it: there are three regions in the row now, not two, and each
 * divider may only bargain with the canvas over what the OTHER pane has left.
 * That subtraction is the caller's, so what is pinned here is that the clamp
 * respects whatever total it is handed — and that the floors hold when the
 * total is too small for anyone to be happy.
 */

describe('the terminal width', () => {
  it('defaults to the width the specification names', () => {
    expect(DEFAULT_TERMINAL_WIDTH).toBe(600);
  });
});


describe('where a drag may put the divider', () => {
  const WIDE = 1600;

  it('gives the drag what it asked for in the middle of the range', () => {
    expect(clampTerminalWidth(700, WIDE)).toBe(700);
    expect(clampTerminalWidth(700.4, WIDE)).toBe(700);
  });

  it('never narrows the pane past its floor', () => {
    expect(clampTerminalWidth(0, WIDE)).toBe(MIN_TERMINAL_WIDTH);
    expect(clampTerminalWidth(-9000, WIDE)).toBe(MIN_TERMINAL_WIDTH);
  });

  it('never takes the canvas below its own minimum', () => {
    expect(clampTerminalWidth(WIDE, WIDE)).toBe(WIDE - MIN_CANVAS_WIDTH);
  });

  /**
   * The three-region case, expressed the way the page expresses it: `total` is
   * the row LESS the open node panel. A 1280 window with a 416px panel leaves
   * 864 to share, so the terminal may reach 384 and not a pixel more.
   */
  it('bargains only over what the other pane has left', () => {
    expect(clampTerminalWidth(900, 1280 - 416)).toBe(1280 - 416 - MIN_CANVAS_WIDTH);
  });

  it('keeps its floor when the row cannot satisfy everybody', () => {
    // 600 to share between a 320 pane and a 480 canvas: somebody loses, and
    // the rule is that the pane keeps its floor and the canvas is squeezed.
    expect(clampTerminalWidth(500, 600)).toBe(MIN_TERMINAL_WIDTH);
    expect(clampTerminalWidth(100, 600)).toBe(MIN_TERMINAL_WIDTH);
    expect(clampTerminalWidth(500, 0)).toBe(MIN_TERMINAL_WIDTH);
  });

  it('defaults to a width that actually fits eighty columns', () => {
    // ~7.22px per column at the pane's 12px monospace, plus 16px of padding.
    expect(DEFAULT_TERMINAL_WIDTH).toBeGreaterThanOrEqual(Math.ceil(80 * 7.22) + 16);
  });
});
