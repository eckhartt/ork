import { describe, expect, it } from 'vitest';
import { hiddenByDefaultTypes } from '@ork/core/types';
import { ROOT } from '../data/graph.js';
import { NO_FILTER, hasPredicates, isNarrowed, projectTree } from './filter.js';
import { TEST_CONFIG, graph, node } from './fixture.js';
import { buildTree } from './tree.js';
import {
  DEFAULT_HIDE_ARCHIVED,
  NO_DEVIATIONS,
  deviationsFrom,
  hiddenTypesFor,
  hideArchivedFor,
  restingFilter,
  sameVisibility,
  type VisibilityDeviations,
} from './visibility.js';

/** The list the daemon's hello engages, resolved by core's own shared helper. */
const DEFAULTS = hiddenByDefaultTypes(TEST_CONFIG);

const deviations = (over: Partial<VisibilityDeviations> = {}): VisibilityDeviations => ({
  ...NO_DEVIATIONS,
  ...over,
});

describe('the canvas starts hidden', () => {
  it('hides archived by default — the flag axis default lives beside the toggle', () => {
    expect(DEFAULT_HIDE_ARCHIVED).toBe(true);
    expect(hideArchivedFor(NO_DEVIATIONS)).toBe(true);
  });

  it('starts with the config’s hidden types engaged, from the config alone', () => {
    // The fixture mirrors the seed: session is the hidden type. Read through
    // core's shared helper so this canvas and the CLI cannot disagree.
    expect(DEFAULTS).toEqual(['session']);
    expect([...hiddenTypesFor(DEFAULTS, NO_DEVIATIONS)]).toEqual(['session']);
  });

  it('rests as a real filter state: pre-engaged toggles, everything else off', () => {
    const resting = restingFilter(DEFAULTS);
    expect([...resting.hiddenTypes]).toEqual(['session']);
    expect(resting.hideArchived).toBe(true);
    expect(resting.statuses.size).toBe(0);
    expect(resting.types.size).toBe(0);
    expect(resting.text).toBe('');
    expect(resting.root).toBe(ROOT);
    // The resting state IS a narrowing — that is the honest-counts rule: the
    // bar says "N of M" over hidden sessions with nobody having clicked.
    expect(hasPredicates(resting)).toBe(true);
    expect(isNarrowed(resting)).toBe(true);
  });

  it('projects the resting state with sessions and archived off the canvas', () => {
    // Filter init from config, end to end: the same projection every other
    // predicate uses, with no second visibility system anywhere.
    const tree = buildTree(
      graph(
        node('plan', { type: 'feature', status: 'active', title: 'the plan' }),
        node('rec', { type: 'session', title: 'close-out' }),
        node('boxed', { type: 'feature', status: 'done', archived: true }),
      ),
    );
    const projected = projectTree(tree, restingFilter(DEFAULTS));
    expect(projected.tree.ordered.map((n) => n.fm.id)).toEqual(['plan']);
    expect(projected.narrowed).toBe(true);
  });

  it('rests at NO_FILTER when the config hides nothing', () => {
    const resting = restingFilter([]);
    expect(resting.hiddenTypes.size).toBe(0);
    // Archived still starts hidden: that default is the surface's, not the
    // config's.
    expect(resting.hideArchived).toBe(true);
  });
});

describe('deviations', () => {
  it('is the toggles XOR the defaults, both directions', () => {
    // Reveal a hidden type, hide archived stays: one deviation.
    expect(
      deviationsFrom(DEFAULTS, new Set<string>(), DEFAULT_HIDE_ARCHIVED),
    ).toEqual({ reveal: new Set(['session']), showArchived: false });
    // Nothing touched: no deviations.
    expect(deviationsFrom(DEFAULTS, new Set(['session']), DEFAULT_HIDE_ARCHIVED)).toEqual(
      NO_DEVIATIONS,
    );
    // Show archived: the flag deviates.
    expect(deviationsFrom(DEFAULTS, new Set(['session']), !DEFAULT_HIDE_ARCHIVED)).toEqual({
      reveal: new Set(),
      showArchived: true,
    });
  });

  it('round-trips: effective state → deviations → the same effective state', () => {
    for (const hidden of [new Set<string>(), new Set(['session'])]) {
      for (const hideArchived of [true, false]) {
        const dev = deviationsFrom(DEFAULTS, hidden, hideArchived);
        expect([...hiddenTypesFor(DEFAULTS, dev)].sort()).toEqual([...hidden].sort());
        expect(hideArchivedFor(dev)).toBe(hideArchived);
      }
    }
  });

  it('cannot record a deviation for a type the config does not hide', () => {
    // The bar has no toggle for such a type, and the persistence cannot
    // manufacture one: hiding a visible type is the include facet's job,
    // which is workspace state and never stored.
    const dev = deviationsFrom(DEFAULTS, new Set(['session', 'doc']), true);
    expect(dev).toEqual(NO_DEVIATIONS);
  });

  describe('a config change wins wherever the owner never touched', () => {
    it('hides a newly hidden type on a canvas with unrelated deviations', () => {
      const dev = deviations({ showArchived: true });
      expect([...hiddenTypesFor(['session', 'research'], dev)].sort()).toEqual([
        'research',
        'session',
      ]);
    });

    it('reads a stored reveal as inert once the config stops hiding the type', () => {
      // The deviation subtracts from the default list; a type no longer on the
      // list has nothing to subtract from — it is visible because the config
      // says so, not hidden because a stale file remembered the opposite.
      const dev = deviations({ reveal: new Set(['session']) });
      expect([...hiddenTypesFor([], dev)]).toEqual([]);
      expect([...hiddenTypesFor(['research'], dev)]).toEqual(['research']);
    });

    it('drops the stale reveal on the next save, computed against the live defaults', () => {
      // Self-cleaning: what is persisted is always the deviation from the
      // config of the day, so withdrawn defaults leave no residue behind.
      const stale = deviations({ reveal: new Set(['session']) });
      const effective = hiddenTypesFor(['research'], stale);
      const saved = deviationsFrom(['research'], effective, DEFAULT_HIDE_ARCHIVED);
      expect(saved).toEqual(NO_DEVIATIONS);
    });
  });
});


describe('the resting state against NO_FILTER', () => {
  it('differs only on the pre-engaged axes', () => {
    const resting = restingFilter(DEFAULTS);
    expect({ ...resting, hiddenTypes: NO_FILTER.hiddenTypes, hideArchived: false }).toEqual(
      NO_FILTER,
    );
  });
});
