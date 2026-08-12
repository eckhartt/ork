import type { ElkNode } from 'elkjs/lib/elk.bundled.js';
import { describe, expect, it } from 'vitest';
import { buildElkGraph, gapFill } from './autoLayout.js';
import { composeEdges } from './compose.js';
import { graph, node } from './fixture.js';
import { cardSize } from './geometry.js';
import { buildTree, resolveVisibility } from './tree.js';

const snapshot = graph(
  node('a'),
  node('a1', { parent: 'a', edges: [{ to: 'a2', type: 'relates' }] }),
  node('a2', { parent: 'a' }),
  node('b', { edges: [{ to: 'a1', type: 'blocks' }] }),
);
const tree = buildTree(snapshot);

function elkGraph(collapsed = new Set<string>()): ElkNode {
  const { visible, representative } = resolveVisibility(tree, collapsed);
  return buildElkGraph({
    tree,
    visible,
    collapsed,
    edges: composeEdges(snapshot, representative),
  });
}

const child = (parent: ElkNode, id: string) => parent.children?.find((c) => c.id === id);

describe('buildElkGraph', () => {
  it('mirrors the containment tree', () => {
    const root = elkGraph();
    expect(root.children?.map((c) => c.id)).toEqual(['a', 'b']);
    expect(child(root, 'a')?.children?.map((c) => c.id)).toEqual(['a1', 'a2']);
  });

  it('gives leaves a size and lets ELK size the containers', () => {
    const root = elkGraph();
    const leaf = child(child(root, 'a')!, 'a1')!;
    expect(leaf).toMatchObject(cardSize(snapshot.nodes[1]!));
    expect(child(root, 'a')?.width).toBeUndefined();
  });

  it('puts an edge in the container both its ends live in', () => {
    const root = elkGraph();
    expect(child(root, 'a')?.edges?.map((e) => e.sources)).toEqual([['a1']]);
  });

  it('leaves out an edge that crosses levels, which is a separate concern', () => {
    // b → a1 spans the top level and a's interior. Relation-aware layout is
    // its own node; here such an edge simply does not pull on the result.
    expect(elkGraph().edges).toEqual([]);
  });

  it('treats a collapsed node as a sized leaf', () => {
    const root = elkGraph(new Set(['a']));
    expect(child(root, 'a')?.children).toBeUndefined();
    expect(child(root, 'a')?.width).toBe(cardSize(snapshot.nodes[0]!).width);
  });

  it('is the same graph for the same input', () => {
    expect(JSON.stringify(elkGraph())).toEqual(JSON.stringify(elkGraph()));
  });
});

describe('gapFill', () => {
  const { visible } = resolveVisibility(tree, new Set());
  const auto = new Map([
    ['a', { x: 0, y: 0 }],
    ['b', { x: 400, y: 0 }],
    ['a1', { x: 0, y: 0 }],
    ['a2', { x: 0, y: 100 }],
  ]);

  it('uses the computed layout verbatim when nothing in the container was placed', () => {
    const filled = gapFill({ tree, visible, stored: new Map(), auto, sizes: new Map() });
    expect(filled.get('a1')).toEqual({ x: 0, y: 0 });
    expect(filled.get('a2')).toEqual({ x: 0, y: 100 });
  });

  it('never returns a position for a node that was already placed', () => {
    const stored = new Map([['a1', { x: 20, y: 36 }]]);
    const filled = gapFill({ tree, visible, stored, auto, sizes: new Map() });
    expect(filled.has('a1')).toBe(false);
  });

  it('drops the new nodes in as one block clear of what was already placed', () => {
    const stored = new Map([['a1', { x: 20, y: 36 }]]);
    const filled = gapFill({ tree, visible, stored, auto, sizes: new Map() });
    const card = cardSize(snapshot.nodes[1]!);
    // Left-aligned with the placed bounding box, one margin below its bottom.
    expect(filled.get('a2')).toEqual({ x: 20, y: 36 + card.height + 70 });
  });

  it('keeps the computed arrangement among the new nodes intact', () => {
    const three = graph(
      node('p'),
      node('p1', { parent: 'p' }),
      node('p2', { parent: 'p' }),
      node('p3', { parent: 'p' }),
    );
    const threeTree = buildTree(three);
    const filled = gapFill({
      tree: threeTree,
      visible: resolveVisibility(threeTree, new Set()).visible,
      stored: new Map([['p1', { x: 0, y: 0 }]]),
      auto: new Map([
        ['p2', { x: 10, y: 10 }],
        ['p3', { x: 210, y: 90 }],
      ]),
      sizes: new Map(),
    });
    const p2 = filled.get('p2')!;
    const p3 = filled.get('p3')!;
    expect({ x: p3.x - p2.x, y: p3.y - p2.y }).toEqual({ x: 200, y: 80 });
  });

  it('does nothing when every visible node has a position', () => {
    const stored = new Map([...auto]);
    expect(gapFill({ tree, visible, stored, auto, sizes: new Map() }).size).toBe(0);
  });

  it('skips a node the layout run did not cover', () => {
    const filled = gapFill({
      tree,
      visible,
      stored: new Map(),
      auto: new Map([['a1', { x: 5, y: 5 }]]),
      sizes: new Map(),
    });
    expect(filled.has('a2')).toBe(false);
    expect(filled.get('a1')).toEqual({ x: 5, y: 5 });
  });
});
