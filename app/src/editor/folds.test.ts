import { describe, expect, it } from 'vitest';
import { foldsKey, readFolds, writeFolds, type FoldStore } from './folds.js';

function memoryStore(): FoldStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

describe('folds', () => {
  it('scopes the key to the repository', () => {
    expect(foldsKey('01KZZ', 'reg-1')).toBe('ork:reader:folds:01KZZ:reg-1');
    expect(foldsKey('01KZZ', null)).toBe('ork:reader:folds:01KZZ');
  });

  it('round-trips a set and clears the entry when nothing is folded', () => {
    const store = memoryStore();
    writeFolds('k', new Set(['2:Notes#1', '1:A#1']), store);
    expect(readFolds('k', store)).toEqual(new Set(['2:Notes#1', '1:A#1']));
    writeFolds('k', new Set(), store);
    expect(store.map.has('k')).toBe(false);
    expect(readFolds('k', store)).toEqual(new Set());
  });

  it('reads nothing from a missing store, a null key, or garbage', () => {
    expect(readFolds('k', null)).toEqual(new Set());
    expect(readFolds(null, memoryStore())).toEqual(new Set());
    const store = memoryStore();
    store.map.set('k', '{not json');
    expect(readFolds('k', store)).toEqual(new Set());
    store.map.set('k', JSON.stringify([1, 'ok', null]));
    expect(readFolds('k', store)).toEqual(new Set(['ok']));
  });

  it('survives a store that throws', () => {
    const angry: FoldStore = {
      getItem: () => {
        throw new Error('quota');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('quota');
      },
    };
    expect(readFolds('k', angry)).toEqual(new Set());
    expect(() => writeFolds('k', new Set(['x']), angry)).not.toThrow();
  });
});
