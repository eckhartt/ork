import { describe, expect, it } from 'vitest';
import type { OrkConfig } from '@ork/core/types';
import { TEST_CONFIG, node } from '../canvas/fixture.js';
import { isFrozen, statusFacetGroups, statusOptionsFor } from './taxonomy.js';

/**
 * The app's reading of the repo's status taxonomy.
 *
 * These are the questions the node panel and the filter bar ask, and the whole
 * point of asking them here is that no answer is written down in a component:
 * rename a status in `config.yml` and the picker, the facet and the freeze
 * banner follow, because none of them knows a status word.
 */

const names = (config: OrkConfig | null, type: string, status = 'todo'): string[] =>
  statusOptionsFor(node('a', { type, status, config: config ?? undefined }), config).map(
    (option) => option.name,
  );

describe('statusOptionsFor', () => {
  it('offers exactly the type’s declared names, in declaration order', () => {
    expect(names(TEST_CONFIG, 'feature')).toEqual(['todo', 'active', 'done', 'dropped']);
  });

  it('offers a decision ruling words and a doc document words', () => {
    // The asymmetry, both ways round: `done` is a feature word and no part of a
    // decision's vocabulary, and `ruled` is the reverse.
    expect(names(TEST_CONFIG, 'decision', 'proposed')).toEqual([
      'proposed',
      'deciding',
      'ruled',
      'moot',
    ]);
    expect(names(TEST_CONFIG, 'decision', 'proposed')).not.toContain('done');
    expect(names(TEST_CONFIG, 'doc', 'planned')).toEqual([
      'planned',
      'draft',
      'living',
      'filed',
      'retired',
    ]);
  });

  it('offers a session its one status, which it is born at', () => {
    expect(names(TEST_CONFIG, 'session', 'closed')).toEqual(['closed']);
  });

  it('keeps a node’s own undeclared status on the list, marked', () => {
    // A `<select>` whose value is not among its options renders blank, and a
    // panel that showed nothing where the file says `wat` would be hiding the
    // problem the graph has already reported.
    const options = statusOptionsFor(
      node('a', { type: 'feature', status: 'somebodys-typo' }),
      TEST_CONFIG,
    );
    expect(options.map((o) => o.name)).toEqual([
      'todo',
      'active',
      'done',
      'dropped',
      'somebodys-typo',
    ]);
    expect(options.at(-1)).toEqual({ name: 'somebodys-typo', declared: false });
    expect(options.every((o) => o.declared || o.name === 'somebodys-typo')).toBe(true);
  });

  it('falls back to the pre-rework words for a type that declares none', () => {
    // An unmigrated branch still has a working picker; the words on it are that
    // branch's own.
    const legacy: OrkConfig = { edgeTypes: [], types: { feature: {} } };
    expect(names(legacy, 'feature', 'idea')).toEqual(['idea', 'active', 'done', 'archived']);
  });

  it('offers the same fallback before the daemon has said hello', () => {
    expect(names(null, 'feature', 'idea')).toEqual(['idea', 'active', 'done', 'archived']);
  });
});

describe('isFrozen', () => {
  const decision = (status: string, over: Parameters<typeof node>[1] = {}) =>
    node('a', { type: 'decision', status, ...over });

  it('freezes a decision at either terminal category', () => {
    // Both, which is the whole reason the config key stopped being called
    // `freezeAtDone`: a moot question is as settled as a ruled one, and a dead
    // question that could be quietly edited into a new one is the failure.
    expect(isFrozen(decision('ruled'), TEST_CONFIG)).toBe(true);
    expect(isFrozen(decision('moot'), TEST_CONFIG)).toBe(true);
  });

  it('leaves a decision open until it gets there', () => {
    expect(isFrozen(decision('proposed'), TEST_CONFIG)).toBe(false);
    expect(isFrozen(decision('deciding'), TEST_CONFIG)).toBe(false);
  });

  it('never freezes a type that does not ask to be frozen', () => {
    // A living document is at a done-category status forever and is edited
    // forever; the marker is the type's, not the category's.
    expect(isFrozen(node('a', { type: 'doc', status: 'living' }), TEST_CONFIG)).toBe(false);
    expect(isFrozen(node('a', { type: 'doc', status: 'filed' }), TEST_CONFIG)).toBe(false);
    expect(isFrozen(node('a', { type: 'feature', status: 'done' }), TEST_CONFIG)).toBe(false);
  });

  it('does not freeze on the archived flag', () => {
    // Archiving is visibility, not a verdict — and the archived flag is the one
    // edit a frozen node still accepts, in both directions.
    expect(isFrozen(decision('proposed', { archived: true }), TEST_CONFIG)).toBe(false);
    expect(isFrozen(decision('ruled', { archived: true }), TEST_CONFIG)).toBe(true);
  });

  it('freezes nothing before the daemon has said hello', () => {
    // The rule is in the config. Unknown is not "assume shut" — the store is
    // the thing that actually refuses the write, and it will say so.
    expect(isFrozen(decision('ruled'), null)).toBe(false);
  });

  it('freezes nothing on a status no type declares', () => {
    expect(isFrozen(decision('somebodys-typo'), TEST_CONFIG)).toBe(false);
  });
});

describe('statusFacetGroups', () => {
  it('groups every declared name in the repo by its category', () => {
    expect(statusFacetGroups(TEST_CONFIG)).toEqual([
      { category: 'todo', names: ['todo', 'planned', 'proposed'] },
      { category: 'active', names: ['active', 'draft', 'deciding'] },
      { category: 'done', names: ['done', 'living', 'filed', 'closed', 'ruled'] },
      { category: 'dropped', names: ['dropped', 'retired', 'moot'] },
    ]);
  });

  it('lists a name once however many types declare it', () => {
    // feature, bug, spike, research and group all say `done`; the facet is a
    // list of options, and two identical checkboxes are one broken control.
    const done = statusFacetGroups(TEST_CONFIG).find((group) => group.category === 'done')!;
    expect(done.names.filter((name) => name === 'done')).toHaveLength(1);
  });

  it('puts both of a doc’s done-category words under one heading', () => {
    // The grouping doing the work a flat list cannot: `living` and `filed` are
    // one state in two words, and so is a feature's `done` beside them.
    const done = statusFacetGroups(TEST_CONFIG).find((group) => group.category === 'done')!;
    expect(done.names).toEqual(expect.arrayContaining(['living', 'filed', 'done', 'ruled']));
  });

  it('drops a category no type in this repo uses', () => {
    const config: OrkConfig = {
      edgeTypes: [],
      types: { session: { statuses: [{ name: 'closed', category: 'done' }] } },
    };
    expect(statusFacetGroups(config)).toEqual([{ category: 'done', names: ['closed'] }]);
  });

  it('offers the legacy words for a config that declares none', () => {
    const legacy: OrkConfig = { edgeTypes: [], types: { feature: {}, doc: {} } };
    expect(statusFacetGroups(legacy)).toEqual([
      { category: 'todo', names: ['idea'] },
      { category: 'active', names: ['active'] },
      { category: 'done', names: ['done'] },
      { category: 'dropped', names: ['archived'] },
    ]);
  });

  it('offers nothing before the daemon has said hello', () => {
    // The bar has no status vocabulary of its own to fall back on — which is
    // the point. It says it is waiting instead of inventing four words.
    expect(statusFacetGroups(null)).toEqual([]);
  });
});
