import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FilterRail, type FilterRailProps } from './FilterRail.js';
import { NO_FILTER } from './filter.js';
import { NO_FACET_COUNTS } from './rail.js';
import { DEFAULT_VIEW } from './viewMode.js';
import { restingFilter } from './visibility.js';

/**
 * The camera lock, as a control.
 *
 * It is in the rail's *view* group rather than among the filters, and it is on
 * the collapsed strip rather than behind the strip's popover — a locked camera
 * is a mode, and a mode that only shows itself when you go looking for it is a
 * canvas that has silently stopped following you. Both placements are pinned
 * here because both are decisions somebody will otherwise "tidy up".
 */

const props = (over: Partial<FilterRailProps> = {}): FilterRailProps => ({
  collapsed: false,
  state: NO_FILTER,
  onChange: () => {},
  types: ['feature'],
  statuses: [],
  hiddenDefaults: [],
  resting: restingFilter([]),
  focusTitle: null,
  showing: { shown: 3, total: 3 },
  counts: NO_FACET_COUNTS,
  view: DEFAULT_VIEW,
  onViewChange: () => {},
  onCollapseAll: () => {},
  onExpandAll: () => {},
  activityOpen: false,
  onToggleActivity: () => {},
  terminalOpen: false,
  onToggleTerminal: () => {},
  cameraLocked: false,
  onToggleCameraLock: () => {},
  ...over,
});

const render = (over: Partial<FilterRailProps> = {}) =>
  renderToStaticMarkup(createElement(FilterRail, props(over)));

describe('the camera lock in the rail', () => {
  it('is on the wide rail, reading its own state back', () => {
    expect(render()).toContain('camera lock');
    expect(render({ cameraLocked: true })).toContain('camera locked');
  });

  it('is on the collapsed strip too, not hidden behind its popover', () => {
    const strip = render({ collapsed: true });
    expect(strip).toContain('camera unlocked');
    expect(render({ collapsed: true, cameraLocked: true })).toContain('camera locked');
  });

  it('says what it stops, in both shapes', () => {
    // The question someone whose canvas stopped following them will ask is
    // why, so the tooltip answers that rather than restating the state.
    for (const collapsed of [false, true]) {
      expect(render({ collapsed })).toContain('stop moving it');
      expect(render({ collapsed, cameraLocked: true })).toContain('stays where you put it');
    }
  });

  it('is not a filter: it never appears in the applied cluster', () => {
    // `clear all filters` must not silently unlock the camera, and a lock chip
    // beside `hide archived` would say that it does.
    const locked = render({ cameraLocked: true, state: { ...NO_FILTER, frontier: true } });
    const cluster = locked.indexOf('applied');
    // The cluster is there to be checked — a narrowed filter always draws one.
    expect(cluster).toBeGreaterThan(0);
    expect(locked.slice(cluster)).not.toContain('camera');
  });
});
