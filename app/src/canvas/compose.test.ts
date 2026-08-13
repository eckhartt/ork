import { describe, expect, it } from 'vitest';
import {
  absolutePositionsOf,
  composeEdges,
  composeNodes,
  sizesOf,
  withContainerSizes,
  type OrkFlowNode,
} from './compose.js';
import { containmentBreaks, graph, node } from './fixture.js';
import { CONTAINER_PADDING, cardSize } from './geometry.js';
import { buildTree, descendantStatusCounts, resolveVisibility } from './tree.js';

const snapshot = graph(
  node('a'),
  node('a1', { parent: 'a' }),
  node('a2', { parent: 'a' }),
  node('b'),
);
const tree = buildTree(snapshot);

/** Stands in for the layout engine's output, which is now the only source. */
const laidOut = new Map([
  ['a', { x: 0, y: 0 }],
  ['a1', { x: 20, y: 36 }],
  ['a2', { x: 320, y: 36 }],
  ['b', { x: 700, y: 0 }],
]);

function compose(
  collapsed = new Set<string>(),
  positions: ReadonlyMap<string, { x: number; y: number }> = laidOut,
) {
  const { visible } = resolveVisibility(tree, collapsed);
  return composeNodes({
    tree,
    visible,
    collapsed,
    counts: descendantStatusCounts(tree),
    positions,
    selectedId: null,
  });
}

describe('composeNodes', () => {
  it('lists parents before their children', () => {
    expect(compose().map((n) => n.id)).toEqual(['a', 'a1', 'a2', 'b']);
  });

  it('makes a node with visible children a container, and a leaf a card', () => {
    const nodes = compose();
    expect(nodes.find((n) => n.id === 'a')?.type).toBe('orkGroup');
    expect(nodes.find((n) => n.id === 'a1')?.type).toBe('ork');
    expect(nodes.find((n) => n.id === 'b')?.type).toBe('ork');
  });

  it('nests children with parentId, and does not fence them in', () => {
    const child = compose().find((n) => n.id === 'a1')!;
    expect(child.parentId).toBe('a');
    // `extent` only ever constrained dragging, and nothing drags now.
    expect(child.extent).toBeUndefined();
  });

  it('leaves top-level nodes unparented', () => {
    const top = compose().find((n) => n.id === 'a')!;
    expect(top.parentId).toBeUndefined();
  });

  it('renders a collapsed parent as a card and drops its children entirely', () => {
    const nodes = compose(new Set(['a']));
    expect(nodes.map((n) => n.id)).toEqual(['a', 'b']);
    const collapsedNode = nodes.find((n) => n.id === 'a')!;
    expect(collapsedNode.type).toBe('ork');
    expect(collapsedNode.data.collapsed).toBe(true);
    expect(collapsedNode.data.counts.total).toBe(2);
  });

  it('leaves out a node the layout has not reached yet, rather than stacking it at the origin', () => {
    const partial = new Map([...laidOut].filter(([id]) => id !== 'a2'));
    expect(compose(new Set(), partial).map((n) => n.id)).toEqual(['a', 'a1', 'b']);
  });

  it('renders nothing at all before the first layout arrives', () => {
    expect(compose(new Set(), new Map())).toEqual([]);
  });

  it('holds a child back when the layout has not placed its new parent yet', () => {
    // The graph can change faster than the layout: reparent a node onto one
    // created since the last run and the child still has a position while its
    // parent has none. Emitting the child alone hands xyflow a `parentId` it
    // cannot resolve, and it falls back to reading the child's parent-relative
    // position as absolute — which is a node drawn outside every container.
    const moved = buildTree(
      graph(node('a'), node('a1', { parent: 'c' }), node('a2', { parent: 'a' }), node('b'), node('c')),
    );
    const { visible } = resolveVisibility(moved, new Set());
    const nodes = composeNodes({
      tree: moved,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(moved),
      positions: laidOut, // laid out before 'c' existed
      selectedId: null,
    });
    expect(nodes.map((n) => n.id)).toEqual(['a', 'a2', 'b']);
    expect(containmentBreaks(nodes)).toEqual([]);
  });

  it('never draws a node outside its parent, at any depth or collapse state', () => {
    // Both halves of the geometry at once: containers sized to hold what they
    // hold, and every child parented to something that is actually rendered.
    const deep = buildTree(
      graph(
        node('g'),
        node('g1', { parent: 'g' }),
        node('g1a', { parent: 'g1' }),
        node('g1b', { parent: 'g1', title: 'a much longer title that wraps onto several lines' }),
        node('g2', { parent: 'g' }),
        node('g2a', { parent: 'g2' }),
        node('h'),
      ),
    );
    const placed = new Map([
      ['g', { x: 0, y: 0 }],
      ['g1', { x: 20, y: 36 }],
      ['g1a', { x: 20, y: 36 }],
      ['g1b', { x: 20, y: 190 }],
      ['g2', { x: 20, y: 500 }],
      ['g2a', { x: 20, y: 36 }],
      ['h', { x: 900, y: 0 }],
    ]);
    for (const collapsed of [new Set<string>(), new Set(['g1']), new Set(['g'])]) {
      const { visible } = resolveVisibility(deep, collapsed);
      const nodes = composeNodes({
        tree: deep,
        visible,
        collapsed,
        counts: descendantStatusCounts(deep),
        positions: placed,
        selectedId: null,
      });
      expect(containmentBreaks(nodes), `collapsed: ${[...collapsed].join(',') || 'none'}`).toEqual(
        [],
      );
    }
  });

  it('carries selection and the filter’s own marks onto the node data', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const nodes = composeNodes({
      tree,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(tree),
      positions: laidOut,
      selectedId: 'a1',
      contextOnly: new Set(['a']),
      hiddenDescendants: new Map([['a', 3]]),
      hiddenRelations: new Map([['b', 2]]),
    });
    expect(nodes.find((n) => n.id === 'a1')?.selected).toBe(true);
    expect(nodes.find((n) => n.id === 'a')?.data.context).toBe(true);
    expect(nodes.find((n) => n.id === 'a1')?.data.context).toBe(false);
    expect(nodes.find((n) => n.id === 'a')?.data.hiddenDescendants).toBe(3);
    expect(nodes.find((n) => n.id === 'b')?.data.hiddenRelations).toBe(2);
  });

  it('leaves every filter mark clear when nothing is filtered', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const nodes = composeNodes({
      tree,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(tree),
      positions: laidOut,
      selectedId: null,
    });
    for (const node of nodes) {
      expect(node.data.context).toBe(false);
      expect(node.data.hiddenDescendants).toBe(0);
      expect(node.data.hiddenRelations).toBe(0);
      expect(node.data.chips).toEqual([]);
    }
  });

  it('carries the meta chips each card was given, and only those', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const nodes = composeNodes({
      tree,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(tree),
      positions: laidOut,
      selectedId: null,
      chips: new Map([['a1', [{ key: 'ticket', value: 'research' }]]]),
    });
    expect(nodes.find((n) => n.id === 'a1')?.data.chips).toEqual([
      { key: 'ticket', value: 'research' },
    ]);
    expect(nodes.find((n) => n.id === 'a2')?.data.chips).toEqual([]);
  });
});

describe('composeNodes in tree mode', () => {
  function flat(collapsed = new Set<string>()) {
    const { visible } = resolveVisibility(tree, collapsed);
    return composeNodes({
      tree,
      visible,
      collapsed,
      counts: descendantStatusCounts(tree),
      positions: laidOut,
      selectedId: null,
      flat: true,
    });
  }

  it('nests nothing at all', () => {
    for (const node of flat()) {
      expect(node.type, node.id).toBe('ork');
      expect(node.parentId, node.id).toBeUndefined();
      // No box means no derived size: every card measures itself.
      expect(node.style, node.id).toBeUndefined();
    }
  });

  it('still draws every node, parents included', () => {
    expect(flat().map((n) => n.id)).toEqual(['a', 'a1', 'a2', 'b']);
  });

  it('tells a parent card that it is one', () => {
    const nodes = flat();
    expect(nodes.find((n) => n.id === 'a')?.data.container).toBe(true);
    expect(nodes.find((n) => n.id === 'a')?.data.counts.total).toBe(2);
    expect(nodes.find((n) => n.id === 'b')?.data.container).toBe(false);
  });

  it('collapses exactly as nested mode does', () => {
    const nodes = flat(new Set(['a']));
    expect(nodes.map((n) => n.id)).toEqual(['a', 'b']);
    const parent = nodes.find((n) => n.id === 'a')!;
    expect(parent.data.collapsed).toBe(true);
    // Collapsed, it is no longer holding anything on screen — the badge is the
    // count, and the count is the same one nested mode shows.
    expect(parent.data.container).toBe(false);
    expect(parent.data.counts.total).toBe(2);
  });

  it('draws a card whose parent the layout has not placed yet', () => {
    // The case nested mode has to hold back, because a `parentId` xyflow
    // cannot resolve puts the card nowhere near where it belongs. Flat has no
    // parentId to resolve, so the card is simply placed and the edge to it
    // arrives with the next layout.
    const moved = buildTree(
      graph(node('a'), node('a1', { parent: 'c' }), node('a2', { parent: 'a' }), node('b'), node('c')),
    );
    const { visible } = resolveVisibility(moved, new Set());
    const nodes = composeNodes({
      tree: moved,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(moved),
      positions: laidOut, // laid out before 'c' existed
      selectedId: null,
      flat: true,
    });
    // `c` itself has no position and so is not drawn; `a1` is, which is the
    // whole difference. (The order is the tree walk's, and nothing reads it
    // here — with no nesting there is no parent-before-child rule to keep.)
    expect(nodes.map((n) => n.id).sort()).toEqual(['a', 'a1', 'a2', 'b']);
  });

  it('carries the same filter marks, selection and chips as nested mode', () => {
    // The card is the same card. Everything that is about the node rather than
    // about the box has to survive the mode switch untouched, or the two modes
    // are drawing two different graphs.
    const { visible } = resolveVisibility(tree, new Set());
    const input = {
      tree,
      visible,
      collapsed: new Set<string>(),
      counts: descendantStatusCounts(tree),
      positions: laidOut,
      selectedId: 'a1',
      contextOnly: new Set(['a']),
      hiddenDescendants: new Map([['a', 3]]),
      hiddenRelations: new Map([['b', 2]]),
      chips: new Map([['a2', [{ key: 'ticket', value: 'research' }]]]),
    };
    const nested = composeNodes(input);
    const tree_ = composeNodes({ ...input, flat: true });
    for (const id of ['a', 'a1', 'a2', 'b']) {
      const from = nested.find((n) => n.id === id)!;
      const to = tree_.find((n) => n.id === id)!;
      expect(to.selected, id).toBe(from.selected);
      expect(to.data.context, id).toBe(from.data.context);
      expect(to.data.hiddenDescendants, id).toBe(from.data.hiddenDescendants);
      expect(to.data.hiddenRelations, id).toBe(from.data.hiddenRelations);
      expect(to.data.chips, id).toEqual(from.data.chips);
      expect(to.data.counts, id).toEqual(from.data.counts);
      expect(to.data.collapsed, id).toBe(from.data.collapsed);
    }
  });

  /**
   * The pin the whole mode rests on: with the toggle off, nothing changed.
   *
   * Written as the literal array rather than as a comparison against another
   * call, because a comparison would go on passing if both sides drifted the
   * same way. Every field xyflow reads is in here — a new one appearing, a
   * `parentId` going missing, a container that stopped being a group — and any
   * of those is a nested canvas that draws differently than it did before tree
   * mode existed.
   */
  it('leaves nested composition exactly as it was', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const nested = composeNodes({
      tree,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(tree),
      positions: laidOut,
      selectedId: null,
    });
    expect(nested.map(({ id, type, position, parentId, selected, style }) => ({
      id,
      type,
      position,
      parentId,
      selected,
      style,
    }))).toEqual([
      {
        id: 'a',
        type: 'orkGroup',
        position: { x: 0, y: 0 },
        parentId: undefined,
        selected: false,
        style: { width: 320 + cardSize(snapshot.nodes[2]!).width + CONTAINER_PADDING.right, height: 36 + cardSize(snapshot.nodes[1]!).height + CONTAINER_PADDING.bottom },
      },
      { id: 'a1', type: 'ork', position: { x: 20, y: 36 }, parentId: 'a', selected: false, style: undefined },
      { id: 'a2', type: 'ork', position: { x: 320, y: 36 }, parentId: 'a', selected: false, style: undefined },
      { id: 'b', type: 'ork', position: { x: 700, y: 0 }, parentId: undefined, selected: false, style: undefined },
    ]);
    // And the flag, given its resting value, changes nothing.
    expect(
      composeNodes({
        tree,
        visible,
        collapsed: new Set(),
        counts: descendantStatusCounts(tree),
        positions: laidOut,
        selectedId: null,
        flat: false,
      }),
    ).toEqual(nested);
  });
});

describe('withContainerSizes', () => {
  it('sizes a container to hold its children plus padding, and nothing more', () => {
    const container = compose().find((n) => n.id === 'a')!;
    const card = cardSize(snapshot.nodes[1]!);
    expect(container.style?.width).toBe(320 + card.width + CONTAINER_PADDING.right);
    expect(container.style?.height).toBe(36 + card.height + CONTAINER_PADDING.bottom);
  });

  it('grows to hold a child the config gave meta chips to', () => {
    // The containment invariant, on the one input the snapshot cannot supply.
    // A container measured from a chipless estimate is a container the chipped
    // card hangs out through the bottom of.
    const { visible } = resolveVisibility(tree, new Set());
    const withChips = composeNodes({
      tree,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(tree),
      positions: laidOut,
      selectedId: null,
      chips: new Map([['a2', [{ key: 'ticket', value: 'research' }]]]),
    });
    const plain = compose().find((n) => n.id === 'a')!;
    const grown = withChips.find((n) => n.id === 'a')!;
    expect(grown.style?.height).toBe(Number(plain.style?.height) + 24);
    expect(containmentBreaks(withChips)).toEqual([]);
  });

  it('measures nested containers from the inside out', () => {
    const deep = buildTree(
      graph(node('a'), node('a1', { parent: 'a' }), node('a1x', { parent: 'a1' })),
    );
    const { visible } = resolveVisibility(deep, new Set());
    const nodes = composeNodes({
      tree: deep,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(deep),
      positions: new Map([
        ['a', { x: 0, y: 0 }],
        ['a1', { x: 20, y: 36 }],
        ['a1x', { x: 20, y: 36 }],
      ]),
      selectedId: null,
    });
    const outer = nodes.find((n) => n.id === 'a')!.style!;
    const inner = nodes.find((n) => n.id === 'a1')!.style!;
    expect(Number(outer.width)).toBeGreaterThan(Number(inner.width));
    expect(Number(outer.height)).toBeGreaterThan(Number(inner.height));
  });

  it('recomputes when a child moves, so a reflow cannot leave a stale box', () => {
    const before = compose();
    const widened = withContainerSizes(
      before.map((n) =>
        n.id === 'a2' ? ({ ...n, position: { x: 900, y: 36 } } as OrkFlowNode) : n,
      ),
    );
    const width = (nodes: OrkFlowNode[]) => Number(nodes.find((n) => n.id === 'a')!.style?.width);
    expect(width(widened)).toBeGreaterThan(width(before));
  });

  it('leaves cards without a size in their style', () => {
    expect(compose().find((n) => n.id === 'b')?.style).toBeUndefined();
  });

  it('reports a size for every node', () => {
    expect([...sizesOf(compose()).keys()].sort()).toEqual(['a', 'a1', 'a2', 'b']);
  });
});

describe('absolutePositionsOf', () => {
  it('accumulates each ancestor offset down the tree', () => {
    const deep = buildTree(
      graph(node('a'), node('a1', { parent: 'a' }), node('a1x', { parent: 'a1' })),
    );
    const { visible } = resolveVisibility(deep, new Set());
    const nodes = composeNodes({
      tree: deep,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(deep),
      positions: new Map([
        ['a', { x: 100, y: 50 }],
        ['a1', { x: 20, y: 36 }],
        ['a1x', { x: 20, y: 36 }],
      ]),
      selectedId: null,
    });
    const absolute = absolutePositionsOf(nodes);
    expect(absolute.get('a')).toEqual({ x: 100, y: 50 });
    expect(absolute.get('a1')).toEqual({ x: 120, y: 86 });
    expect(absolute.get('a1x')).toEqual({ x: 140, y: 122 });
  });

  it('leaves top-level nodes where they are', () => {
    expect(absolutePositionsOf(compose()).get('b')).toEqual({ x: 700, y: 0 });
  });
});

describe('composeEdges', () => {
  const related = graph(
    node('a'),
    node('a1', { parent: 'a', edges: [{ to: 'b', type: 'blocks' }] }),
    node('a2', { parent: 'a', edges: [{ to: 'b', type: 'blocks' }] }),
    node('b'),
  );
  const relatedTree = buildTree(related);

  it('draws an edge between two rendered nodes as itself', () => {
    const { representative } = resolveVisibility(relatedTree, new Set());
    const edges = composeEdges(related, representative);
    expect(edges).toHaveLength(2);
    expect(edges.every((e) => !e.lifted && e.count === 1)).toBe(true);
  });

  it('lifts an edge out of a collapsed subtree onto the collapsed ancestor', () => {
    const { representative } = resolveVisibility(relatedTree, new Set(['a']));
    const edges = composeEdges(related, representative);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ source: 'a', target: 'b', kind: 'blocks', count: 2, lifted: true });
  });

  it('drops an edge whose ends collapse into the same card', () => {
    const internal = graph(
      node('a'),
      node('a1', { parent: 'a', edges: [{ to: 'a2', type: 'relates' }] }),
      node('a2', { parent: 'a' }),
    );
    const { representative } = resolveVisibility(buildTree(internal), new Set(['a']));
    expect(composeEdges(internal, representative)).toEqual([]);
  });

  it('keeps relation kinds apart when they lift onto the same pair', () => {
    const mixed = graph(
      node('a'),
      node('a1', { parent: 'a', edges: [{ to: 'b', type: 'blocks' }] }),
      node('a2', { parent: 'a', edges: [{ to: 'b', type: 'relates' }] }),
      node('b'),
    );
    const { representative } = resolveVisibility(buildTree(mixed), new Set(['a']));
    const edges = composeEdges(mixed, representative);
    expect(edges.map((e) => e.kind).sort()).toEqual(['blocks', 'relates']);
  });

  it('ignores an edge pointing at a node that is not in the graph', () => {
    const dangling = graph(node('a', { edges: [{ to: 'ghost', type: 'relates' }] }));
    const { representative } = resolveVisibility(buildTree(dangling), new Set());
    expect(composeEdges(dangling, representative)).toEqual([]);
  });

  it('keeps a cross-level edge that the old children-of-focus canvas dropped', () => {
    const crossLevel = graph(
      node('a'),
      node('a1', { parent: 'a', edges: [{ to: 'b', type: 'implements' }] }),
      node('b'),
    );
    const { representative } = resolveVisibility(buildTree(crossLevel), new Set());
    expect(composeEdges(crossLevel, representative)).toMatchObject([
      { source: 'a1', target: 'b', lifted: false },
    ]);
  });

  it('is ordered the same however the snapshot arrives', () => {
    const { representative } = resolveVisibility(relatedTree, new Set());
    const forward = composeEdges(related, representative);
    const backward = composeEdges({ ...related, nodes: [...related.nodes].reverse() }, representative);
    expect(forward).toEqual(backward);
  });
});
