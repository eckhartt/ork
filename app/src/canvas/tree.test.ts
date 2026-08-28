import { describe, expect, it } from 'vitest';
import { ROOT } from '../data/graph.js';
import { graph, node } from './fixture.js';
import {
  ancestorsOf,
  buildTree,
  descendantStatusCounts,
  resolveVisibility,
  subtreeIds,
  withinHops,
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

// ── the neighbourhood walk ───────────────────────────────────────────────

/**
 * A chain deep enough to tell a hop from an ancestor, with one node hanging
 * off the bottom of it by a relation:
 *
 *     top ─ mid ─┬─ leaf ── (relates) ── other
 *                └─ sibling
 *
 * `other` and `sibling` are both top-level, so anything that reached one from
 * the other went through ROOT — which is not a hop.
 */
const chain = buildTree(
  graph(
    node('top', { type: 'group' }),
    node('mid', { parent: 'top', type: 'group' }),
    node('leaf', { parent: 'mid' }),
    node('sibling', { parent: 'mid' }),
    node('other', { edges: [{ to: 'leaf', type: 'relates' }] }),
  ),
);

const near = (tree: ReturnType<typeof buildTree>, anchor: string, hops: number) =>
  [...withinHops(tree, anchor, hops)].sort();

describe('withinHops', () => {
  it('always holds the anchor, even at depth zero', () => {
    expect(near(chain, 'leaf', 0)).toEqual(['leaf']);
  });

  it('walks containment in both directions', () => {
    // Up to the parent and down to the sibling, one hop each way from `mid`.
    expect(near(chain, 'mid', 1)).toEqual(['leaf', 'mid', 'sibling', 'top']);
  });

  it('walks a relation edge against its direction', () => {
    // `other` declares the edge; `leaf` has no record of it at all, and is
    // still one hop from it.
    expect(near(chain, 'leaf', 1)).toEqual(['leaf', 'mid', 'other']);
  });

  it('reaches further with each hop', () => {
    expect(near(chain, 'other', 1)).toEqual(['leaf', 'other']);
    expect(near(chain, 'other', 2)).toEqual(['leaf', 'mid', 'other']);
    expect(near(chain, 'other', 3)).toEqual(['leaf', 'mid', 'other', 'sibling', 'top']);
  });

  it('does not treat the root as a node two top-level nodes hop through', () => {
    // `other` and `top` are both top-level. Nothing relates them, and ROOT is
    // containment's terminator rather than a node — so at any depth the walk
    // reaches `top` the long way round or not at all.
    expect(near(chain, 'other', 2)).not.toContain('top');
  });

  it('counts the shortest path, not the first one tried', () => {
    // `a` reaches `c` in one hop directly and in two through `b`. Whichever
    // the walk sees first, `c` is at one — so a depth-one neighbourhood holds
    // it.
    const shortcut = buildTree(
      graph(
        node('a', {
          edges: [
            { to: 'b', type: 'relates' },
            { to: 'c', type: 'blocks' },
          ],
        }),
        node('b', { edges: [{ to: 'c', type: 'relates' }] }),
        node('c'),
      ),
    );
    expect(near(shortcut, 'a', 1)).toEqual(['a', 'b', 'c']);
  });

  it('treats every edge type as a hop', () => {
    const hub = buildTree(
      graph(
        node('hub', {
          edges: [
            { to: 'i', type: 'implements' },
            { to: 'b', type: 'blocks' },
            { to: 'r', type: 'relates' },
            { to: 's', type: 'supersedes' },
          ],
        }),
        node('i'),
        node('b'),
        node('r'),
        node('s'),
        node('away'),
      ),
    );
    expect(near(hub, 'hub', 1)).toEqual(['b', 'hub', 'i', 'r', 's']);
  });

  it('is empty for an anchor the graph does not have', () => {
    // Not the whole graph: an anchor with no node is a node that went away,
    // and answering "everything" would be the filter switching itself off.
    expect(near(chain, 'gone', 3)).toEqual([]);
  });

  it('ignores an edge pointing at nothing, and a self-edge', () => {
    const broken = buildTree(
      graph(
        node('a', {
          edges: [
            { to: 'nowhere', type: 'relates' },
            { to: 'a', type: 'blocks' },
          ],
        }),
        node('b'),
      ),
    );
    expect(near(broken, 'a', 3)).toEqual(['a']);
  });

  it('terminates on a cycle', () => {
    const loop = buildTree(
      graph(
        node('a', { edges: [{ to: 'b', type: 'relates' }] }),
        node('b', { edges: [{ to: 'c', type: 'relates' }] }),
        node('c', { edges: [{ to: 'a', type: 'relates' }] }),
      ),
    );
    expect(near(loop, 'a', 3)).toEqual(['a', 'b', 'c']);
  });

  it('follows the effective parent a broken cycle produced, not the declared one', () => {
    // `buildTree` re-roots the lowest id of a parent cycle. The walk has to
    // agree with what the canvas draws, or a hop would cross a containment
    // line nobody can see.
    const cyclic = buildTree(graph(node('a', { parent: 'b' }), node('b', { parent: 'a' })));
    expect(cyclic.parentOf.get('a')).toBe(ROOT);
    expect(cyclic.parentOf.get('b')).toBe('a');
    expect(near(cyclic, 'a', 1)).toEqual(['a', 'b']);
  });
});
