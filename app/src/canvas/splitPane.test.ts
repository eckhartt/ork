import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PANEL_WIDTH,
  MIN_CANVAS_WIDTH,
  MIN_PANEL_WIDTH,
  clampPanelWidth,
} from './splitPane.js';

describe('the panel width', () => {
  it('defaults to the width the specification names', () => {
    expect(DEFAULT_PANEL_WIDTH).toBe(416);
  });
});


describe('the divider clamp', () => {
  const total = 1440;

  it('passes a width both regions can afford', () => {
    expect(clampPanelWidth(520, total)).toBe(520);
  });

  it('stops at the panel minimum', () => {
    expect(clampPanelWidth(0, total)).toBe(MIN_PANEL_WIDTH);
    expect(clampPanelWidth(-100, total)).toBe(MIN_PANEL_WIDTH);
  });

  it('stops where the canvas keeps its minimum', () => {
    expect(clampPanelWidth(total, total)).toBe(total - MIN_CANVAS_WIDTH);
  });

  it('lets the panel keep its floor when the window cannot fit both', () => {
    // One readable region beside a squeezed one beats two unusable halves.
    expect(clampPanelWidth(600, MIN_PANEL_WIDTH + 100)).toBe(MIN_PANEL_WIDTH);
  });

  it('answers in whole pixels', () => {
    expect(clampPanelWidth(520.6, total)).toBe(521);
  });
});
