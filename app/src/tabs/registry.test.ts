import { beforeEach, describe, expect, it } from 'vitest';
import { clearTabStores, dropTabStore, hasTabStore, tabStoreFor } from './registry.js';
import { closeTab, goTo, initialTabs, type CanvasLocation } from './tabs.js';

/**
 * One tab store per registration, and it outlives the canvas.
 *
 * This is the half of "switching back shows the first repository's tabs and
 * viewports unchanged" that does not need a DOM: the store the window comes
 * back to is the one it left, and the store of the repository it went to was
 * never the same object.
 */

const at = (focus: string): CanvasLocation => ({ focus, sel: null, mode: null });

beforeEach(() => clearTabStores());

describe('the tab registry', () => {
  it('gives one registration one store, however often it is asked', () => {
    const first = tabStoreFor('reg-a', at('root'));
    expect(tabStoreFor('reg-a', at('root'))).toBe(first);
  });

  it('gives two registrations two stores, so neither can see the other', () => {
    // Node IDs are not unique across repositories: one store shared between
    // two would put one repository's focus in the other's canvas.
    const a = tabStoreFor('reg-a', at('root'));
    const b = tabStoreFor('reg-b', at('root'));
    expect(b).not.toBe(a);
    a.openTab();
    expect(a.getState().tabs).toHaveLength(2);
    expect(b.getState().tabs).toHaveLength(1);
  });

  it('brings a repository back to the tabs its reader left', () => {
    const a = tabStoreFor('reg-a', at('root'));
    a.openTab();
    a.goTo(at('01aaaaaaaa11'));
    const left = a.getState();
    // Away to another repository, and back. Nothing between them touched this
    // store, and the mount that comes back finds it exactly as it was.
    tabStoreFor('reg-b', at('root'));
    expect(tabStoreFor('reg-a', at('root')).getState()).toBe(left);
  });

  it('seeds a new store once and never re-seeds an existing one', () => {
    let seeds = 0;
    const seed = () => {
      seeds += 1;
      return tabStoreFor('unused', at('root'));
    };
    const store = tabStoreFor('reg-a', at('root'), () => {
      seeds += 1;
      return tabStoreFor('reg-a-seed', at('01bbbbbbbb22'));
    });
    expect(seeds).toBe(1);
    expect(tabStoreFor('reg-a', at('root'), seed)).toBe(store);
    expect(seeds).toBe(1);
  });

  it('starts every repository with a tab, and never leaves one with none', () => {
    // "Keep at least one tab per opened repository" (specification
    // `01M21RJYQP`, decision 7). Two ways to reach zero, and both are shut:
    // a fresh store has one, and the last tab refuses to close.
    const store = tabStoreFor('reg-a', at('root'));
    expect(store.getState().tabs).toHaveLength(1);
    const only = store.getState().tabs[0]!.id;
    store.closeTab(only);
    expect(store.getState().tabs).toHaveLength(1);
    expect(closeTab(initialTabs(at('root')), 'tab-1').tabs).toHaveLength(1);
  });

  it('gives a reopened repository a tab even after its store was forgotten', () => {
    const store = tabStoreFor('reg-a', at('root'));
    store.openTab();
    dropTabStore('reg-a');
    expect(hasTabStore('reg-a')).toBe(false);
    expect(tabStoreFor('reg-a', at('root')).getState().tabs).toHaveLength(1);
  });

  it('is not confused by two repositories focused on the same node id', () => {
    // The aliasing hazard, exactly: `ROOT` is the same string in every graph.
    const a = tabStoreFor('reg-a', at('root'));
    const b = tabStoreFor('reg-b', at('root'));
    a.goTo(at('01ffffffff99'));
    expect(goTo(b.getState(), at('root')).tabs[0]!.focus).toBe('root');
    expect(a.getState().tabs[0]!.focus).toBe('01ffffffff99');
  });
});
