import { describe, expect, it } from 'vitest';
import { ROOT, shortId } from '../data/graph.js';
import { tabLabels } from './labels.js';
import { newTab, type CanvasLocation, type Tab } from './tabs.js';

const at = (focus: string): CanvasLocation => ({ focus, sel: null, mode: null });
const tabsAt = (...focuses: string[]): Tab[] =>
  focuses.map((focus, index) => newTab(`tab-${index + 1}`, at(focus)));

/** A graph with two nodes that happen to be called the same thing. */
const titles = new Map([
  ['01aaaaaaaa11', 'tabs T2'],
  ['01bbbbbbbb22', 'tabs T2'],
  ['01cccccccc33', 'the camera'],
]);
const titleOf = (focus: string) =>
  focus === ROOT ? 'all' : (titles.get(focus) ?? shortId(focus));

describe('a tab is named after the node it is focused on', () => {
  it('uses the title', () => {
    expect(tabLabels(tabsAt('01cccccccc33'), titleOf)).toEqual([
      { id: 'tab-1', title: 'the camera', hint: null },
    ]);
  });

  it('lets the caller name the root — there is no node there to name', () => {
    expect(tabLabels(tabsAt(ROOT), titleOf)[0]!.title).toBe('all');
  });

  it('falls back to whatever the caller answers for a node it cannot find', () => {
    // A node archived out from under a tab, or the first render of a window
    // whose broadcast has not landed yet.
    expect(tabLabels(tabsAt('01ffffffff99'), titleOf)[0]!.title).toBe('01ffffff');
  });
});

describe('the short id appears exactly when the title stops being enough', () => {
  it('stays away when every tab is called something different', () => {
    const labels = tabLabels(tabsAt('01aaaaaaaa11', '01cccccccc33'), titleOf);
    expect(labels.map((label) => label.hint)).toEqual([null, null]);
  });

  it('appears on BOTH tabs when two share a title', () => {
    // Ambiguity is a fact about the row, not about either tab — which is why
    // this is a function over the whole list.
    const labels = tabLabels(tabsAt('01aaaaaaaa11', '01bbbbbbbb22'), titleOf);
    expect(labels.map((label) => label.hint)).toEqual(['01aaaaaa', '01bbbbbb']);
  });

  it('stays away when the two tabs are the same node', () => {
    // Two views of one feature — one drilled in, one not — is the normal case
    // in this app. Printing the same id twice tells the reader nothing: what
    // makes those tabs different is their filter and their camera.
    const labels = tabLabels(tabsAt('01aaaaaaaa11', '01aaaaaaaa11'), titleOf);
    expect(labels.map((label) => label.hint)).toEqual([null, null]);
  });

  it('names only the tabs that are actually ambiguous', () => {
    const labels = tabLabels(tabsAt('01aaaaaaaa11', '01bbbbbbbb22', '01cccccccc33'), titleOf);
    expect(labels.map((label) => label.hint)).toEqual(['01aaaaaa', '01bbbbbb', null]);
  });

  it('still names a duplicated pair when a third tab repeats one of them', () => {
    // Two tabs on the same node plus a third with the same title: the id is
    // the best the strip can do, and it does say which node each is on.
    const labels = tabLabels(tabsAt('01aaaaaaaa11', '01aaaaaaaa11', '01bbbbbbbb22'), titleOf);
    expect(labels.map((label) => label.hint)).toEqual(['01aaaaaa', '01aaaaaa', '01bbbbbb']);
  });

  it('keeps every label in the order the tabs are in', () => {
    const labels = tabLabels(tabsAt('01cccccccc33', ROOT, '01aaaaaaaa11'), titleOf);
    expect(labels.map((label) => label.id)).toEqual(['tab-1', 'tab-2', 'tab-3']);
  });
});

describe('a root tab filtered to a neighbourhood is named after its anchor', () => {
  const near = (anchor: string): Tab => {
    const tab = newTab('tab-near', at(ROOT));
    return {
      ...tab,
      filter: { ...tab.filter, predicates: { ...tab.filter.predicates, neighbourhood: { anchor, hops: 2 } } },
    };
  };

  it('uses the anchor title, not "all" — that is how ork zoom --new-tab opens one', () => {
    expect(tabLabels([near('01cccccccc33')], titleOf)[0]).toEqual({
      id: 'tab-near',
      title: 'the camera',
      hint: null,
    });
  });

  it('disambiguates against a tab focused on the same node by title, not by id', () => {
    const labels = tabLabels([near('01aaaaaaaa11'), ...tabsAt('01aaaaaaaa11')], titleOf);
    // Same subject on both: same title, no hint on either.
    expect(labels.map((l) => l.hint)).toEqual([null, null]);
  });

  it('hints the short id when the anchor shares a title with another tab\'s node', () => {
    const labels = tabLabels([near('01aaaaaaaa11'), ...tabsAt('01bbbbbbbb22')], titleOf);
    expect(labels[0]!.hint).toBe(shortId('01aaaaaaaa11'));
    expect(labels[1]!.hint).toBe(shortId('01bbbbbbbb22'));
  });

  it('leaves a focused-away tab alone even with a neighbourhood set', () => {
    const tab = { ...near('01cccccccc33'), focus: '01aaaaaaaa11' };
    expect(tabLabels([tab], titleOf)[0]!.title).toBe('tabs T2');
  });
});
