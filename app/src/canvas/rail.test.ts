import { describe, expect, it } from 'vitest';
import { ROOT } from '../data/graph.js';
import { NO_FILTER, sameFilter, type FilterState } from './filter.js';
import { graph, node } from './fixture.js';
import {
  COLLAPSE_BELOW,
  EXPAND_ABOVE,
  RAIL_WIDTH,
  STRIP_WIDTH,
  anythingToClear,
  appliedChips,
  clearAllFilters,
  countAnchor,
  dismissChip,
  facetCounts,
  facetLabel,
  overflowChips,
  railCollapsedNext,
  toggleGroupAll,
} from './rail.js';
import { buildTree } from './tree.js';
import { restingFilter } from './visibility.js';
import { NO_FACETS } from './wayfinder.js';

const filter = (over: Partial<FilterState>): FilterState => ({ ...NO_FILTER, ...over });

// ── the applied cluster is a projection of the filter state ──────────────

describe('appliedChips', () => {
  it('derives nothing from the empty filter', () => {
    expect(appliedChips(NO_FILTER, null)).toEqual([]);
  });

  it('shows the pre-engaged defaults — they really do drop nodes', () => {
    const resting = restingFilter(['session']);
    const chips = appliedChips(resting, null);
    expect(chips.map((chip) => chip.key)).toEqual(['hide-archived', 'hide-session']);
    expect(chips.map((chip) => chip.label)).toEqual(['hide archived', 'hide session']);
  });

  it('is one chip per narrowing, focus last, hidden types sorted', () => {
    const state = filter({
      statuses: new Set(['active']),
      types: new Set(['feature', 'bug']),
      hiddenTypes: new Set(['session', 'doc']),
      frontier: true,
      needsMe: true,
      hideArchived: true,
      text: '  elkjs  ',
      root: 'some-node',
    });
    const chips = appliedChips(state, 'feature requests');
    expect(chips.map((chip) => chip.key)).toEqual([
      'hide-archived',
      'hide-doc',
      'hide-session',
      'frontier',
      'needs-you',
      'status',
      'type',
      'search',
      'focus',
    ]);
    const byKey = new Map(chips.map((chip) => [chip.key, chip]));
    expect(byKey.get('status')!.label).toBe('status: active');
    expect(byKey.get('type')!.label).toBe('type: 2');
    expect(byKey.get('search')!.label).toBe('search: “elkjs”');
    expect(byKey.get('focus')).toMatchObject({ prefix: 'focused', label: 'feature requests' });
  });

  it('shows the focus chip only when the canvas says something is focused', () => {
    // The root can be set while the projection has nothing to name (a stale
    // id); the canvas's focusTitle is the one honest signal.
    expect(appliedChips(filter({ root: 'gone' }), null)).toEqual([]);
    expect(appliedChips(NO_FILTER, 'a title').map((chip) => chip.kind)).toEqual(['focus']);
  });

  it('is derived, not stored: the same state always projects the same chips', () => {
    const state = filter({ frontier: true, text: 'x' });
    expect(appliedChips(state, null)).toEqual(appliedChips(state, null));
  });
});

describe('dismissChip', () => {
  const loaded = filter({
    statuses: new Set(['active']),
    types: new Set(['feature']),
    hiddenTypes: new Set(['session']),
    frontier: true,
    needsMe: true,
    hideArchived: true,
    text: 'q',
    root: 'r',
  });

  it('removes exactly the dismissed narrowing and nothing else', () => {
    const chips = appliedChips(loaded, 'title');
    for (const chip of chips) {
      const next = dismissChip(loaded, chip);
      // The dismissed chip is gone from the re-derived cluster…
      expect(appliedChips(next, chip.kind === 'focus' ? null : 'title').map((c) => c.key)).toEqual(
        chips.filter((c) => c.key !== chip.key).map((c) => c.key),
      );
      // …and every other field survived.
      expect(sameFilter(next, loaded)).toBe(false);
    }
  });

  it('dismissing a pre-engaged hide chip reveals that type', () => {
    const resting = restingFilter(['session']);
    const chip = appliedChips(resting, null).find((c) => c.key === 'hide-session')!;
    const next = dismissChip(resting, chip);
    expect(next.hiddenTypes.has('session')).toBe(false);
    expect(next.hideArchived).toBe(true);
  });

  it('dismissing the focus chip clears the root — unfocus rides onChange', () => {
    const chip = appliedChips(loaded, 'title').find((c) => c.kind === 'focus')!;
    expect(dismissChip(loaded, chip).root).toBe(ROOT);
  });
});

// ── clear all vs the resting state ───────────────────────────────────────

describe('clearAllFilters', () => {
  const resting = restingFilter(['session']);

  it('returns to RESTING, never NO_FILTER — the repo defaults come back', () => {
    const state: FilterState = {
      ...resting,
      statuses: new Set(['active']),
      hiddenTypes: new Set(), // the user revealed the hidden type…
      hideArchived: false, // …and archived
      text: 'q',
    };
    const cleared = clearAllFilters(state, resting);
    expect(sameFilter(cleared, resting)).toBe(true);
    expect(cleared.hiddenTypes.has('session')).toBe(true);
    expect(cleared.hideArchived).toBe(true);
  });

  it('focus survives clear all — it is canvas state with its own dismiss', () => {
    const state = { ...resting, frontier: true, root: 'kept' };
    expect(clearAllFilters(state, resting).root).toBe('kept');
  });

  it('anythingToClear is false at rest, focused or not', () => {
    expect(anythingToClear(resting, resting)).toBe(false);
    expect(anythingToClear({ ...resting, root: 'x' }, resting)).toBe(false);
    expect(anythingToClear({ ...resting, frontier: true }, resting)).toBe(true);
    // A dismissed pre-engaged default is a deviation too: clear all re-hides.
    expect(anythingToClear({ ...resting, hiddenTypes: new Set() }, resting)).toBe(true);
  });
});

// ── rail collapse is a pure function of the region's width ───────────────

describe('railCollapsedNext', () => {
  it('collapses the wide rail only below the collapse line', () => {
    expect(railCollapsedNext(COLLAPSE_BELOW, false)).toBe(false);
    expect(railCollapsedNext(COLLAPSE_BELOW - 1, false)).toBe(true);
  });

  it('expands the strip only at the expand line', () => {
    expect(railCollapsedNext(EXPAND_ABOVE, true)).toBe(false);
    expect(railCollapsedNext(EXPAND_ABOVE - 1, true)).toBe(true);
  });

  it('matches the design reference: a 640px frame shows the strip', () => {
    // The region beside the wide rail in a 640px window.
    expect(railCollapsedNext(640 - RAIL_WIDTH, false)).toBe(true);
  });

  it('never oscillates: collapsing widens the region and must not undo itself', () => {
    const reclaimed = RAIL_WIDTH - STRIP_WIDTH;
    for (let width = 0; width <= 2000; width += 1) {
      if (railCollapsedNext(width, false)) {
        // Collapsing handed the region the difference; it must stay collapsed.
        expect(railCollapsedNext(width + reclaimed, true)).toBe(true);
      }
      if (!railCollapsedNext(width, true)) {
        // Expanding took the difference back; it must stay expanded.
        expect(railCollapsedNext(width - reclaimed, false)).toBe(false);
      }
    }
  });
});

// ── the count anchor ─────────────────────────────────────────────────────

describe('countAnchor', () => {
  it('shows both lines even when nothing is filtered and the numbers agree', () => {
    expect(countAnchor(214, 214, false)).toEqual({
      shown: 214,
      total: 214,
      sub: 'of 214 nodes',
      missing: false,
    });
  });

  it('flags an empty result only when something narrowed it', () => {
    expect(countAnchor(0, 214, true).missing).toBe(true);
    expect(countAnchor(0, 0, false).missing).toBe(false);
  });

  it('speaks singular for a one-node graph', () => {
    expect(countAnchor(1, 1, false).sub).toBe('of 1 node');
  });
});

// ── per-group all ────────────────────────────────────────────────────────

describe('toggleGroupAll', () => {
  const group = ['a', 'b', 'c'];

  it('selects the whole group from nothing', () => {
    expect([...toggleGroupAll(new Set(), group)].sort()).toEqual(['a', 'b', 'c']);
  });

  it('completes a partial selection rather than clearing it', () => {
    expect([...toggleGroupAll(new Set(['b']), group)].sort()).toEqual(['a', 'b', 'c']);
  });

  it('clears the group when every name is already selected', () => {
    expect([...toggleGroupAll(new Set(group), group)]).toEqual([]);
  });

  it('leaves selections outside the group alone, both ways', () => {
    expect([...toggleGroupAll(new Set(['z']), group)].sort()).toEqual(['a', 'b', 'c', 'z']);
    expect([...toggleGroupAll(new Set(['a', 'b', 'c', 'z']), group)]).toEqual(['z']);
  });
});

// ── facet labels ─────────────────────────────────────────────────────────

describe('facetLabel', () => {
  it('reads any, the one name, or the count', () => {
    expect(facetLabel('status', new Set())).toBe('status: any');
    expect(facetLabel('status', new Set(['active']))).toBe('status: active');
    expect(facetLabel('type', new Set(['a', 'b', 'c']))).toBe('type: 3');
  });
});

// ── overflow grouping (horizontal placement only) ────────────────────────

describe('overflowChips', () => {
  it('shows everything at or under the limit', () => {
    expect(overflowChips([1, 2, 3])).toEqual({ lead: [1, 2, 3], rest: [] });
  });

  it('folds the remainder beyond the limit', () => {
    expect(overflowChips([1, 2, 3, 4, 5, 6])).toEqual({ lead: [1, 2, 3], rest: [4, 5, 6] });
  });
});

// ── predictive dropdown counts ───────────────────────────────────────────

describe('facetCounts', () => {
  const tree = buildTree(
    graph(
      node('f1', { type: 'feature', status: 'todo' }),
      node('f2', { type: 'feature', status: 'done' }),
      node('b1', { type: 'bug', status: 'todo' }),
      node('d1', { type: 'doc', status: 'filed' }),
      node('parent', { type: 'group', status: 'todo' }),
      node('child', { type: 'feature', status: 'todo', parent: 'parent' }),
    ),
  );

  it('counts the whole graph when nothing is filtered', () => {
    const { status, type } = facetCounts(tree, NO_FILTER, NO_FACETS);
    expect(status.get('todo')).toBe(4);
    expect(status.get('done')).toBe(1);
    expect(status.get('filed')).toBe(1);
    expect(type.get('feature')).toBe(3);
    expect(type.get('doc')).toBe(1);
  });

  it('predicts against the OTHER filters: a type narrowing shapes status counts', () => {
    const { status, type } = facetCounts(tree, filter({ types: new Set(['feature']) }), NO_FACETS);
    expect(status.get('todo')).toBe(2); // f1 and child — bugs and groups gone
    expect(status.get('filed')).toBeUndefined();
    // …but the type facet ignores its own selection, so every click is priced.
    expect(type.get('bug')).toBe(1);
    expect(type.get('feature')).toBe(3);
  });

  it('a facet never counts against its own selection', () => {
    const { status } = facetCounts(tree, filter({ statuses: new Set(['done']) }), NO_FACETS);
    // Selecting done must not zero the todo count — the number predicts
    // what clicking todo would add.
    expect(status.get('todo')).toBe(4);
  });

  it('an engaged hide toggle honestly zeroes that type', () => {
    const { type } = facetCounts(tree, filter({ hiddenTypes: new Set(['doc']) }), NO_FACETS);
    // Including a type the same intersection excludes selects nothing, and
    // the count says so — the row stays visible, greyed, at 0.
    expect(type.get('doc')).toBeUndefined();
    expect(type.get('feature')).toBe(3);
  });

  it('focus scopes the counts to the subtree', () => {
    const { status, type } = facetCounts(tree, filter({ root: 'parent' }), NO_FACETS);
    expect(type.get('feature')).toBe(1); // only child
    expect(status.get('todo')).toBe(2); // parent + child
    expect(status.get('done')).toBeUndefined();
  });

  it('a stale focus root falls back to the whole graph, like the projection', () => {
    const { type } = facetCounts(tree, filter({ root: 'deleted' }), NO_FACETS);
    expect(type.get('feature')).toBe(3);
  });
});
