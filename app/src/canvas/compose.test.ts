import { describe, expect, it } from 'vitest';
import {
  composeEdges,
  composeNodes,
  effectivePositions,
  samePositions,
  sizesOf,
  withContainerSizes,
  type OrkFlowNode,
} from './compose.js';
import { graph, node } from './fixture.js';
import { CONTAINER_PADDING, CONTAINER_SLACK, cardSize } from './geometry.js';
import { buildTree, descendantStatusCounts, resolveVisibility } from './tree.js';

const snapshot = graph(
  node('a'),
  node('a1', { parent: 'a' }),
  node('a2', { parent: 'a' }),
  node('b'),
);
const tree = buildTree(snapshot);

function compose(collapsed = new Set<string>(), positions?: Map<string, { x: number; y: number }>) {
  const { visible } = resolveVisibility(tree, collapsed);
  return composeNodes({
    tree,
    visible,
    collapsed,
    counts: descendantStatusCounts(tree),
    positions: positions ?? effectivePositions(tree, visible, new Set(), new Map()),
    selectedId: null,
    dimmed: new Set(),
  });
}

describe('effectivePositions', () => {
  it('prefers a placed position over the grid', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const positions = effectivePositions(tree, visible, new Set(), new Map([['a1', { x: 7, y: 9 }]]));
    expect(positions.get('a1')).toEqual({ x: 7, y: 9 });
  });

  it('drops never-placed children onto the grid inside their container', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const positions = effectivePositions(tree, visible, new Set(), new Map());
    expect(positions.get('a1')).toEqual({ x: CONTAINER_PADDING.left, y: CONTAINER_PADDING.top });
    expect(positions.get('a')).toEqual({ x: 0, y: 0 });
  });

  it('covers only what is visible', () => {
    const { visible } = resolveVisibility(tree, new Set(['a']));
    const positions = effectivePositions(tree, visible, new Set(), new Map());
    expect(positions.has('a1')).toBe(false);
  });

  it('prefers a placed position over an auto-layout one', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const positions = effectivePositions(
      tree,
      visible,
      new Set(),
      new Map([['a1', { x: 7, y: 9 }]]),
      new Map([['a1', { x: 500, y: 500 }]]),
    );
    expect(positions.get('a1')).toEqual({ x: 7, y: 9 });
  });

  it('uses the auto-layout position for a node nobody placed', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const positions = effectivePositions(
      tree,
      visible,
      new Set(),
      new Map(),
      new Map([['a1', { x: 500, y: 500 }]]),
    );
    expect(positions.get('a1')).toEqual({ x: 500, y: 500 });
  });
});

describe('samePositions', () => {
  it('sees equal maps as equal whatever order they were built in', () => {
    const one = new Map([['a', { x: 1, y: 2 }], ['b', { x: 3, y: 4 }]]);
    const two = new Map([['b', { x: 3, y: 4 }], ['a', { x: 1, y: 2 }]]);
    expect(samePositions(one, two)).toBe(true);
  });

  it('notices a moved node, an extra one, and a missing one', () => {
    const base = new Map([['a', { x: 1, y: 2 }]]);
    expect(samePositions(base, new Map([['a', { x: 1, y: 3 }]]))).toBe(false);
    expect(samePositions(base, new Map([['b', { x: 1, y: 2 }]]))).toBe(false);
    expect(samePositions(base, new Map())).toBe(false);
  });
});

describe('fallbackLayout', () => {
  // A graph with enough siblings to wrap, and containers of very different
  // sizes — the shape a fixed grid step lays on top of itself.
  const wide = graph(
    node('a'),
    node('b'),
    node('c'),
    ...Array.from({ length: 7 }, (_, i) => node(`a${i}`, { parent: 'a' })),
    ...Array.from({ length: 2 }, (_, i) => node(`b${i}`, { parent: 'b' })),
    node('a0x', { parent: 'a0' }),
  );
  const wideTree = buildTree(wide);
  const { visible } = resolveVisibility(wideTree, new Set());
  const nodes = composeNodes({
    tree: wideTree,
    visible,
    collapsed: new Set(),
    counts: descendantStatusCounts(wideTree),
    positions: effectivePositions(wideTree, visible, new Set(), new Map()),
    selectedId: null,
    dimmed: new Set(),
  });
  const sizes = sizesOf(nodes);

  it('never overlaps two siblings, at any depth', () => {
    const byParent = new Map<string, OrkFlowNode[]>();
    for (const n of nodes) {
      const key = n.parentId ?? 'root';
      byParent.set(key, [...(byParent.get(key) ?? []), n]);
    }
    for (const siblings of byParent.values()) {
      for (const one of siblings) {
        for (const two of siblings) {
          if (one.id >= two.id) continue;
          const a = { ...one.position, ...sizes.get(one.id)! };
          const b = { ...two.position, ...sizes.get(two.id)! };
          const clear =
            a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
          expect(clear, `${one.id} overlaps ${two.id}`).toBe(true);
        }
      }
    }
  });

  it('keeps every child inside its container', () => {
    for (const child of nodes) {
      if (!child.parentId) continue;
      const box = sizes.get(child.parentId)!;
      const size = sizes.get(child.id)!;
      expect(child.position.x).toBeGreaterThanOrEqual(0);
      expect(child.position.y).toBeGreaterThanOrEqual(0);
      expect(child.position.x + size.width).toBeLessThanOrEqual(box.width);
      expect(child.position.y + size.height).toBeLessThanOrEqual(box.height);
    }
  });

  it('is the same layout every time', () => {
    const again = effectivePositions(wideTree, visible, new Set(), new Map());
    expect([...again]).toEqual([...effectivePositions(wideTree, visible, new Set(), new Map())]);
  });
});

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

  it('nests children with parentId and clamps them to the container', () => {
    const child = compose().find((n) => n.id === 'a1')!;
    expect(child.parentId).toBe('a');
    expect(child.extent).toBe('parent');
  });

  it('leaves top-level nodes unparented', () => {
    const top = compose().find((n) => n.id === 'a')!;
    expect(top.parentId).toBeUndefined();
    expect(top.extent).toBeUndefined();
  });

  it('renders a collapsed parent as a card and drops its children entirely', () => {
    const nodes = compose(new Set(['a']));
    expect(nodes.map((n) => n.id)).toEqual(['a', 'b']);
    const collapsedNode = nodes.find((n) => n.id === 'a')!;
    expect(collapsedNode.type).toBe('ork');
    expect(collapsedNode.data.collapsed).toBe(true);
    expect(collapsedNode.data.counts.total).toBe(2);
  });

  it('carries selection and isolate dimming onto the node data', () => {
    const { visible } = resolveVisibility(tree, new Set());
    const nodes = composeNodes({
      tree,
      visible,
      collapsed: new Set(),
      counts: descendantStatusCounts(tree),
      positions: effectivePositions(tree, visible, new Set(), new Map()),
      selectedId: 'a1',
      dimmed: new Set(['b']),
    });
    expect(nodes.find((n) => n.id === 'a1')?.selected).toBe(true);
    expect(nodes.find((n) => n.id === 'b')?.data.dimmed).toBe(true);
    expect(nodes.find((n) => n.id === 'a1')?.data.dimmed).toBe(false);
  });
});

describe('withContainerSizes', () => {
  it('sizes a container to hold its children, plus padding and drag slack', () => {
    const positions = new Map([
      ['a', { x: 0, y: 0 }],
      ['a1', { x: 20, y: 36 }],
      ['a2', { x: 20, y: 200 }],
    ]);
    const container = compose(new Set(), positions).find((n) => n.id === 'a')!;
    const card = cardSize(snapshot.nodes[1]!);
    expect(container.style?.width).toBe(20 + card.width + CONTAINER_PADDING.right + CONTAINER_SLACK);
    expect(container.style?.height).toBe(
      200 + card.height + CONTAINER_PADDING.bottom + CONTAINER_SLACK,
    );
  });

  it('grows when a child moves outward, which is what keeps `extent` from trapping it', () => {
    const before = compose();
    const widened = before.map((n) =>
      n.id === 'a2' ? ({ ...n, position: { x: 600, y: 0 } } as OrkFlowNode) : n,
    );
    const after = withContainerSizes(widened);
    const width = (nodes: OrkFlowNode[]) => nodes.find((n) => n.id === 'a')!.style?.width;
    expect(Number(width(after))).toBeGreaterThan(Number(width(before)));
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
      dimmed: new Set(),
    });
    const outer = nodes.find((n) => n.id === 'a')!.style!;
    const inner = nodes.find((n) => n.id === 'a1')!.style!;
    expect(Number(outer.width)).toBeGreaterThan(Number(inner.width));
    expect(Number(outer.height)).toBeGreaterThan(Number(inner.height));
  });

  it('leaves cards without a size in their style', () => {
    expect(compose().find((n) => n.id === 'b')?.style).toBeUndefined();
  });

  it('reports a size for every node', () => {
    const nodes = compose();
    expect([...sizesOf(nodes).keys()].sort()).toEqual(['a', 'a1', 'a2', 'b']);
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
