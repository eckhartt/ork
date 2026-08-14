import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PANEL_WIDTH,
  MIN_CANVAS_WIDTH,
  MIN_PANEL_WIDTH,
  clampPanelWidth,
  readPanelWidth,
  writePanelWidth,
} from './splitPane.js';

describe('split pane width', () => {
  it('reads a stored width back', () => {
    expect(readPanelWidth({ split: { width: 520 } })).toBe(520);
  });

  it('falls back to the default for anything it cannot read', () => {
    // A layout file is on a branch people and merges can both touch, and an
    // older build could have written it. None of that is worth a canvas that
    // will not open.
    for (const stored of [
      null,
      undefined,
      42,
      'wide',
      [],
      {},
      { split: null },
      { split: 520 },
      { split: {} },
      { split: { width: 'wide' } },
      { split: { width: Number.NaN } },
      { split: { width: Number.POSITIVE_INFINITY } },
    ]) {
      expect(readPanelWidth(stored)).toBe(DEFAULT_PANEL_WIDTH);
    }
  });

  it('clamps a stored sliver up to the minimum', () => {
    // A panel too narrow to grab the divider of would be stuck that way.
    expect(readPanelWidth({ split: { width: 12 } })).toBe(MIN_PANEL_WIDTH);
    expect(readPanelWidth({ split: { width: -500 } })).toBe(MIN_PANEL_WIDTH);
  });

  it('keeps everything else in the layout file', () => {
    // Canvas state accumulates. A writer that replaced the document with its
    // own one key would delete the rest of it a commit at a time.
    const stored = { view: { mode: 'tree', direction: 'DOWN' }, visibility: { reveal: ['note'] } };
    expect(writePanelWidth(stored, 520)).toEqual({
      view: { mode: 'tree', direction: 'DOWN' },
      visibility: { reveal: ['note'] },
      split: { width: 520 },
    });
  });

  it('writes a whole file from nothing at all', () => {
    expect(writePanelWidth(null, DEFAULT_PANEL_WIDTH)).toEqual({
      split: { width: DEFAULT_PANEL_WIDTH },
    });
  });

  it('round-trips', () => {
    for (const width of [MIN_PANEL_WIDTH, DEFAULT_PANEL_WIDTH, 700]) {
      expect(readPanelWidth(writePanelWidth({}, width))).toBe(width);
    }
  });

  it('writes whole pixels — this goes out as a commit', () => {
    expect(writePanelWidth({}, 520.4)).toEqual({ split: { width: 520 } });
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
