import { describe, expect, it } from 'vitest';
import { ROOT } from '../data/graph.js';
import {
  DEFAULT_HOPS,
  NEIGHBOURHOOD_HOPS,
  NO_FILTER,
  sameFilter,
  type FilterState,
} from './filter.js';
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
  railIsStrip,
  setHops,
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

  it('draws the anchor chip from the state, named by the canvas', () => {
    // The same arrangement the focus chip uses, and for the same reason: the
    // state has an id, and only the canvas has the graph to name it in.
    const state = filter({ neighbourhood: { anchor: 'anchor-id', hops: 2 } });
    const chips = appliedChips(state, null, 'The parent node');
    expect(chips).toEqual([
      {
        kind: 'neighbourhood',
        key: 'neighbourhood',
        prefix: 'near',
        label: 'The parent node',
        muted: false,
      },
    ]);
  });

  it('falls back to a muted short id when the graph has no title to give', () => {
    // The anchor was deleted, or a sync pull took it out from under the tab.
    // The axis still filters — N1's walk keeps nothing — so hiding the chip
    // would leave a reader an empty canvas and no way back to a full one.
    const state = filter({ neighbourhood: { anchor: '01M12QXF1RD0VFTF19Q4XY4BSH', hops: 1 } });
    const chip = appliedChips(state, null, null)[0]!;
    expect(chip.label).toBe('01m12qxf');
    expect(chip.muted).toBe(true);
  });

  it('sits after every narrowing and before focus — it is a filter, focus is not', () => {
    const state = filter({
      hideArchived: true,
      frontier: true,
      statuses: new Set(['active']),
      text: 'elk',
      neighbourhood: { anchor: 'a', hops: 3 },
      root: 'some-node',
    });
    expect(appliedChips(state, 'a focused node', 'an anchor').map((chip) => chip.key)).toEqual([
      'hide-archived',
      'frontier',
      'status',
      'search',
      'neighbourhood',
      'focus',
    ]);
  });

  it('does not draw one for a title with no anchor behind it', () => {
    // The state is what decides the chip exists; the title only names it. A
    // stale title with the axis off would be a chip for a filter that is not
    // filtering, and its × would clear nothing.
    expect(appliedChips(NO_FILTER, null, 'a leftover title')).toEqual([]);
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

  it('dismissing the anchor chip turns the axis off, and moves nothing else', () => {
    const anchored: FilterState = {
      ...loaded,
      neighbourhood: { anchor: 'a', hops: 3 },
    };
    const chip = appliedChips(anchored, 'title', 'an anchor').find(
      (c) => c.kind === 'neighbourhood',
    )!;
    const next = dismissChip(anchored, chip);
    expect(next.neighbourhood).toBeNull();
    // Every other axis survived — the × on one chip is not a clear-all.
    expect(sameFilter({ ...next, neighbourhood: anchored.neighbourhood }, anchored)).toBe(true);
  });
});

// ── the hops stepper ─────────────────────────────────────────────────────

describe('setHops', () => {
  const anchored = filter({ neighbourhood: { anchor: 'a', hops: DEFAULT_HOPS } });

  it('changes the reach and keeps the anchor, for every step the ruling allows', () => {
    for (const hops of NEIGHBOURHOOD_HOPS) {
      const next = setHops(anchored, hops);
      expect(next.neighbourhood).toEqual({ anchor: 'a', hops });
    }
  });

  it('is a step, not a reset: nothing else on the filter moves', () => {
    const loaded = filter({
      statuses: new Set(['active']),
      text: 'elk',
      hideArchived: true,
      neighbourhood: { anchor: 'a', hops: 1 },
      root: 'r',
    });
    const next = setHops(loaded, 3);
    expect(sameFilter({ ...next, neighbourhood: loaded.neighbourhood }, loaded)).toBe(true);
  });

  it('does nothing without an anchor — a step has nothing to be near', () => {
    // The stepper does not draw in that state; this says the same thing rather
    // than inventing an anchor for a reach to be measured from.
    expect(setHops(NO_FILTER, 3)).toBe(NO_FILTER);
  });

  it('round-trips through the chip: a stepped filter still draws one anchor', () => {
    const chips = appliedChips(setHops(anchored, 3), null, 'an anchor');
    expect(chips.map((chip) => chip.key)).toEqual(['neighbourhood']);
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

  it('clear all drops the anchor, and the cluster says so before it does', () => {
    // The gap N1 left, closed from both ends. `anythingToClear` has counted
    // this axis since the axis existed, so the moment an anchor is set the
    // cluster offers a clear — and until the chip below existed that clear was
    // lit with nothing on screen explaining what it would take away.
    const anchored: FilterState = {
      ...resting,
      neighbourhood: { anchor: 'a', hops: DEFAULT_HOPS },
    };
    expect(anythingToClear(anchored, resting)).toBe(true);
    expect(appliedChips(anchored, null, 'an anchor').map((chip) => chip.kind)).toContain(
      'neighbourhood',
    );
    expect(clearAllFilters(anchored, resting).neighbourhood).toBeNull();
  });

  it('the chip and clear all land in the same place — one anchor, two ways off', () => {
    const anchored: FilterState = {
      ...resting,
      neighbourhood: { anchor: 'a', hops: 3 },
    };
    const chip = appliedChips(anchored, null, 'an anchor').find(
      (c) => c.kind === 'neighbourhood',
    )!;
    expect(sameFilter(dismissChip(anchored, chip), clearAllFilters(anchored, resting))).toBe(true);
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

// ── the manual pin composes around the hysteresis ────────────────────────

describe('railIsStrip', () => {
  it('defers to the width, exactly, in auto', () => {
    // Today's behaviour is not re-derived by the manual mode — it is passed
    // through. `auto` must be the identity on the hysteresis's answer.
    expect(railIsStrip('auto', false)).toBe(false);
    expect(railIsStrip('auto', true)).toBe(true);
  });

  it('pins the strip whatever the width says', () => {
    expect(railIsStrip('collapsed', false)).toBe(true);
    expect(railIsStrip('collapsed', true)).toBe(true);
  });

  it('pinned, no width can expand the rail', () => {
    // The pin survives every width the region can take, in either direction of
    // the hysteresis — which is what "survives width changes" means.
    for (let width = 0; width <= 2000; width += 1) {
      for (const showing of [false, true]) {
        expect(railIsStrip('collapsed', railCollapsedNext(width, showing))).toBe(true);
      }
    }
  });

  it('in auto, the whole hysteresis still holds — the pin forked nothing', () => {
    for (let width = 0; width <= 2000; width += 1) {
      for (const showing of [false, true]) {
        expect(railIsStrip('auto', railCollapsedNext(width, showing))).toBe(
          railCollapsedNext(width, showing),
        );
      }
    }
  });

  it('unpinning lands on a shape the width already agrees with', () => {
    // The page feeds the SHAPE ON SCREEN back into the transition, so while
    // the pin is on, the auto answer is `railCollapsedNext(width, true)` — the
    // strip's own reading. Letting go must not then flip: one settle, no flap.
    for (let width = 0; width <= 2000; width += 1) {
      const pinned = railCollapsedNext(width, true);
      const released = railIsStrip('auto', pinned);
      // Whatever it lands on, the next measurement beside that shape agrees.
      const measuredWidth = released ? width : width - (RAIL_WIDTH - STRIP_WIDTH);
      expect(railCollapsedNext(measuredWidth, released)).toBe(released);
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

// ── the recency chip ─────────────────────────────────────────────────────

describe('the touched-within chip', () => {
  const resting = restingFilter([]);

  it('is absent at any and present at every window', () => {
    expect(appliedChips(NO_FILTER, null).map((c) => c.kind)).not.toContain('touched');
    for (const days of [7, 30, 90] as const) {
      const chip = appliedChips(filter({ touchedWithin: days }), null).find(
        (c) => c.kind === 'touched',
      );
      expect(chip?.label).toBe(`touched: ${days}d`);
    }
  });

  it('clears exactly its own axis when dismissed', () => {
    const state = filter({ touchedWithin: 30, frontier: true, text: 'elk' });
    const chip = appliedChips(state, null).find((c) => c.kind === 'touched')!;
    const next = dismissChip(state, chip);
    expect(next.touchedWithin).toBeNull();
    expect(next.frontier).toBe(true);
    expect(next.text).toBe('elk');
  });

  it('agrees with clear all: setting it offers a clear, dismissing withdraws it', () => {
    // The gap N1's close-out named on its own axis: `anythingToClear` counting
    // a narrowing the cluster draws no chip for would light up "clear all" with
    // nothing saying why.
    const state = filter({ touchedWithin: 7 });
    expect(anythingToClear(state, resting)).toBe(true);
    expect(appliedChips(state, null).some((c) => c.kind === 'touched')).toBe(true);
    expect(clearAllFilters(state, resting).touchedWithin).toBeNull();
    expect(anythingToClear(clearAllFilters(state, resting), resting)).toBe(false);
  });

  it('is counted by the facet dropdowns, which narrow against it', () => {
    const now = Date.parse('2026-08-28T12:00:00Z');
    const tree = buildTree(
      graph(
        node('fresh', { type: 'feature', lastActivity: new Date(now - 86_400_000).toISOString() }),
        node('old', { type: 'doc', status: 'planned', lastActivity: '2020-01-01T00:00:00Z' }),
      ),
    );
    // The type dropdown counts with `types` cleared but the recency window
    // still on, which is what makes the number say what clicking would show.
    const counts = facetCounts(tree, filter({ touchedWithin: 7 }), NO_FACETS, now);
    expect(counts.type.get('doc')).toBeUndefined();
    expect(counts.type.get('feature')).toBe(1);
  });
});
