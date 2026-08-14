import { describe, expect, it } from 'vitest';
import { graph, node } from './fixture.js';
import {
  ancestorsOf,
  buildTree,
  descendantStatusCounts,
  resolveVisibility,
  subtreeIds,
} from './tree.js';

const ids = (tree: ReturnType<typeof buildTree>) => tree.ordered.map((n) => n.fm.id);

describe('buildTree', () => {
  it('emits every parent before its children', () => {
    const tree = buildTree(
      graph(node('b', { parent: 'a' }), node('c', { parent: 'b' }), node('a')),
    );
    expect(ids(tree)).toEqual(['a', 'b', 'c']);
  });

  it('orders siblings by id, depth first', () => {
    const tree = buildTree(
      graph(
        node('a'),
        node('z'),
        node('a2', { parent: 'a' }),
        node('a1', { parent: 'a' }),
        node('a1x', { parent: 'a1' }),
      ),
    );
    expect(ids(tree)).toEqual(['a', 'a1', 'a1x', 'a2', 'z']);
  });

  it('treats a parent that is not in the graph as top level', () => {
    const tree = buildTree(graph(node('a', { parent: 'gone' })));
    expect(tree.parentOf.get('a')).toBe('root');
    expect(ids(tree)).toEqual(['a']);
  });

  it('renders a node whose parent is itself', () => {
    const tree = buildTree(graph(node('a', { parent: 'a' })));
    expect(tree.parentOf.get('a')).toBe('root');
  });

  it('breaks a parent cycle at its lowest id so nothing goes unrendered', () => {
    const tree = buildTree(
      graph(node('b', { parent: 'c' }), node('c', { parent: 'b' }), node('a')),
    );
    expect(ids(tree).sort()).toEqual(['a', 'b', 'c']);
    expect(tree.parentOf.get('b')).toBe('root');
    expect(tree.parentOf.get('c')).toBe('b');
  });

  it('keeps a subtree hanging off a cycle', () => {
    const tree = buildTree(
      graph(
        node('b', { parent: 'c' }),
        node('c', { parent: 'b' }),
        node('d', { parent: 'c' }),
      ),
    );
    expect(ids(tree)).toEqual(['b', 'c', 'd']);
  });
});

describe('resolveVisibility', () => {
  const tree = buildTree(
    graph(
      node('a'),
      node('a1', { parent: 'a' }),
      node('a1x', { parent: 'a1' }),
      node('b'),
    ),
  );

  it('shows everything when nothing is collapsed', () => {
    const { visible, representative } = resolveVisibility(tree, new Set());
    expect([...visible].sort()).toEqual(['a', 'a1', 'a1x', 'b']);
    expect(representative.get('a1x')).toBe('a1x');
  });

  it('renders a collapsed node but not what is under it', () => {
    const { visible } = resolveVisibility(tree, new Set(['a']));
    expect([...visible].sort()).toEqual(['a', 'b']);
  });

  it('points a hidden node at its nearest visible ancestor', () => {
    const { representative } = resolveVisibility(tree, new Set(['a']));
    expect(representative.get('a1')).toBe('a');
    expect(representative.get('a1x')).toBe('a');
  });

  it('stops at the outermost collapsed ancestor', () => {
    const { representative } = resolveVisibility(tree, new Set(['a', 'a1']));
    expect(representative.get('a1x')).toBe('a');
  });
});

describe('descendantStatusCounts', () => {
  it('counts every depth, split by category', () => {
    const tree = buildTree(
      graph(
        node('a'),
        node('a1', { parent: 'a', status: 'active' }),
        node('a1x', { parent: 'a1', status: 'done' }),
        node('a2', { parent: 'a', status: 'done' }),
      ),
    );
    const counts = descendantStatusCounts(tree);
    expect(counts.get('a')).toEqual({
      total: 3,
      byCategory: { todo: 0, active: 1, done: 2, dropped: 0 },
      archived: 0,
    });
    expect(counts.get('a1')).toEqual({
      total: 1,
      byCategory: { todo: 0, active: 0, done: 1, dropped: 0 },
      archived: 0,
    });
    expect(counts.get('a1x')?.total).toBe(0);
  });

  it('counts one node under one category however its type spells it', () => {
    // The reason the buckets are categories: a doc that is `filed`, a decision
    // that is `ruled` and a feature that is `done` are one state in three
    // words, and a badge with a swatch for each would be saying three things.
    const tree = buildTree(
      graph(
        node('a'),
        node('a1', { parent: 'a', type: 'doc', status: 'filed' }),
        node('a2', { parent: 'a', type: 'decision', status: 'ruled' }),
        node('a3', { parent: 'a', type: 'feature', status: 'done' }),
      ),
    );
    expect(descendantStatusCounts(tree).get('a')).toEqual({
      total: 3,
      byCategory: { todo: 0, active: 0, done: 3, dropped: 0 },
      archived: 0,
    });
  });

  it('counts an archived node in its own bucket and in its outcome', () => {
    // Two axes, two counts, and deliberately not a partition: archiving stopped
    // overwriting the outcome, so a dropped node that was put away is still
    // dropped. A badge that moved it out of `dropped` would be hiding exactly
    // the fact the split exists to keep.
    const tree = buildTree(
      graph(
        node('a'),
        node('a1', { parent: 'a', status: 'dropped', archived: true }),
        node('a2', { parent: 'a', status: 'done' }),
      ),
    );
    expect(descendantStatusCounts(tree).get('a')).toEqual({
      total: 2,
      byCategory: { todo: 0, active: 0, done: 1, dropped: 1 },
      archived: 1,
    });
  });

  it('counts a status no type declares in the total alone', () => {
    // A problem the graph has already reported. It has no category to go in,
    // and leaving it out of the total would make the badge disagree with what
    // expanding the group shows.
    const tree = buildTree(graph(node('a'), node('a1', { parent: 'a', status: 'somebodys-typo' })));
    expect(descendantStatusCounts(tree).get('a')).toEqual({
      total: 1,
      byCategory: { todo: 0, active: 0, done: 0, dropped: 0 },
      archived: 0,
    });
  });
});

describe('subtreeIds and ancestorsOf', () => {
  const tree = buildTree(
    graph(node('a'), node('a1', { parent: 'a' }), node('a1x', { parent: 'a1' }), node('b')),
  );

  it('collects the focus node and everything under it', () => {
    expect([...subtreeIds(tree, 'a')].sort()).toEqual(['a', 'a1', 'a1x']);
  });

  it('collects the whole graph from the virtual root, without the root itself', () => {
    expect([...subtreeIds(tree, 'root')].sort()).toEqual(['a', 'a1', 'a1x', 'b']);
  });

  it('walks ancestors nearest first', () => {
    expect(ancestorsOf(tree, 'a1x')).toEqual(['a1', 'a']);
    expect(ancestorsOf(tree, 'a')).toEqual([]);
  });
});
