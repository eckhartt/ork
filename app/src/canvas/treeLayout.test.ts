import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import { describe, expect, it } from 'vitest';
import { collectPositions } from './autoLayout.js';
import { graph, node } from './fixture.js';
import { cardSize } from './geometry.js';
import { buildTree, resolveVisibility } from './tree.js';
import { buildTreeElkGraph, treeEdgesOf } from './treeLayout.js';
import type { TreeDirection } from './viewMode.js';

const family = graph(
  node('a'),
  node('a1', { parent: 'a' }),
  node('a2', { parent: 'a' }),
  node('a2x', { parent: 'a2' }),
  node('b'),
);

function build(snapshot = family, collapsed = new Set<string>(), direction: TreeDirection = 'RIGHT') {
  const tree = buildTree(snapshot);
  const { visible } = resolveVisibility(tree, collapsed);
  return { tree, visible, elk: buildTreeElkGraph({ tree, visible, direction }) };
}

describe('tree edges', () => {
  it('synthesizes one edge per parent/child pair on screen', () => {
    const { tree, visible } = build();
    expect(treeEdgesOf(tree, visible).map((e) => [e.source, e.target])).toEqual([
      ['a', 'a1'],
      ['a', 'a2'],
      ['a2', 'a2x'],
    ]);
  });

  it('gives a top-level node no edge, because ROOT is not a card', () => {
    const { tree, visible } = build();
    const named = treeEdgesOf(tree, visible).flatMap((e) => [e.source, e.target]);
    expect(named).not.toContain('root');
    expect(named).not.toContain('b');
  });

  it('loses the subtree of a collapsed node, cards and edges together', () => {
    const { tree, visible } = build(family, new Set(['a']));
    // `a` is still on screen; nothing under it is, so nothing under it is drawn
    // to either — collapse is resolved once, in `visible`, and read here.
    expect(treeEdgesOf(tree, visible)).toEqual([]);
    expect([...visible].sort()).toEqual(['a', 'b']);
  });

  it('emits in an order the snapshot cannot disturb', () => {
    // Model order is the whole of layout stability here, and model order is
    // whatever this function emits — so it has to be a property of the tree
    // rather than of the order the daemon happened to send the nodes in.
    const { tree, visible } = build();
    const shuffled = graph(...[...family.nodes].reverse());
    const other = buildTree(shuffled);
    expect(treeEdgesOf(other, resolveVisibility(other, new Set()).visible)).toEqual(
      treeEdgesOf(tree, visible),
    );
  });

  it('cannot collide with a relation edge id', () => {
    // `composeEdges` keys on `source|kind|target`. These are structure, and a
    // structure edge that shadowed a relation would silently drop the relation
    // from the drawing.
    const { tree, visible } = build();
    for (const edge of treeEdgesOf(tree, visible)) {
      expect(edge.id).not.toContain('|');
      expect(edge.id.startsWith('tree:')).toBe(true);
    }
  });
});

describe('the flat elk graph', () => {
  it('nests nothing: every card is a child of the root', () => {
    const { elk } = build();
    expect(elk.children?.map((c) => c.id)).toEqual(['a', 'a1', 'a2', 'a2x', 'b']);
    for (const child of elk.children ?? []) expect(child.children).toBeUndefined();
  });

  it('sizes every node as the leaf card it is drawn as', () => {
    const { tree, elk } = build();
    for (const child of elk.children ?? []) {
      const expected = cardSize(tree.byId.get(child.id)!);
      expect({ width: child.width, height: child.height }, child.id).toEqual(expected);
    }
  });

  it('leaves room for the chips a card will draw', () => {
    // The same rule as nested mode, and the same failure if it is broken: a
    // card the engine sized short is a card the row beneath it is drawn over.
    const tree = buildTree(family);
    const { visible } = resolveVisibility(tree, new Set());
    const elk = buildTreeElkGraph({
      tree,
      visible,
      direction: 'RIGHT',
      hiddenRelations: new Map([['a1', 3]]),
      chips: new Map([['a1', [{ key: 'owner', value: 'nb' }]]]),
    });
    const a1 = elk.children?.find((c) => c.id === 'a1')!;
    expect(a1.height).toBe(
      cardSize(tree.byId.get('a1')!, { hiddenRelations: 3, metaChips: 1 }).height,
    );
    expect(a1.height!).toBeGreaterThan(cardSize(tree.byId.get('a1')!).height);
  });

  it('takes the direction it is given', () => {
    expect(build(family, new Set(), 'RIGHT').elk.layoutOptions!['elk.direction']).toBe('RIGHT');
    expect(build(family, new Set(), 'DOWN').elk.layoutOptions!['elk.direction']).toBe('DOWN');
  });

  it('asks elk to keep the order it was handed', () => {
    const { elk } = build();
    expect(elk.layoutOptions!['elk.layered.considerModelOrder.strategy']).toBe('NODES_AND_EDGES');
  });

  it('holds one connected component apart from the next by more than a sibling gap', () => {
    // Relations are not in this graph, so every top-level tree is its own
    // component. Packed at the default 20px they would sit closer together
    // than two children of one parent, and the drawing would say the opposite
    // of what is true.
    const { elk } = build();
    const between = Number(elk.layoutOptions!['elk.spacing.componentComponent']);
    expect(between).toBeGreaterThan(Number(elk.layoutOptions!['elk.spacing.nodeNode']));
  });

  /**
   * The kind-blindness rule, stated for this mode. Layout has never read an
   * edge kind and does not start here: relations are drawn over the tree and
   * never fed to the engine, so a graph full of `blocks` lays out exactly like
   * the same graph with no relations in it at all.
   */
  it('is byte-identical whether or not the graph has relations', () => {
    const related = graph(
      node('a'),
      node('a1', { parent: 'a', edges: [{ to: 'b', type: 'blocks' }] }),
      node('a2', { parent: 'a', edges: [{ to: 'a1', type: 'supersedes' }] }),
      node('a2x', { parent: 'a2' }),
      node('b', { edges: [{ to: 'a2x', type: 'relates' }] }),
    );
    expect(build(related).elk).toEqual(build(family).elk);
  });

  it('names only nodes it emitted', () => {
    const { elk } = build(family, new Set(['a']));
    const emitted = new Set((elk.children ?? []).map((c) => c.id));
    for (const edge of elk.edges ?? []) {
      expect(emitted.has(edge.sources[0]!)).toBe(true);
      expect(emitted.has(edge.targets[0]!)).toBe(true);
    }
  });
});

/**
 * The real engine, for the two things a pure test cannot see: ELK refusing the
 * graph, and a layout that differs between runs. The bundled entry is the one
 * that runs under node; the app drives the same algorithm through ELK's own
 * worker.
 */
describe('elk on a flat tree', () => {
  const laidOut = (snapshot = family, direction: TreeDirection = 'RIGHT') => {
    const { elk } = build(snapshot, new Set(), direction);
    return new ELK().layout(structuredClone(elk)) as Promise<ElkNode>;
  };

  it('places every card', async () => {
    expect(Object.keys(collectPositions(await laidOut())).sort()).toEqual([
      'a',
      'a1',
      'a2',
      'a2x',
      'b',
    ]);
  });

  it('gives the same positions twice', async () => {
    const [first, second] = await Promise.all([laidOut(), laidOut()]);
    expect(collectPositions(first)).toEqual(collectPositions(second));
  });

  it('puts a child downstream of its parent, whichever way the tree runs', async () => {
    const right = collectPositions(await laidOut(family, 'RIGHT'));
    expect(right.a1!.x).toBeGreaterThan(right.a!.x);
    expect(right.a2x!.x).toBeGreaterThan(right.a2!.x);
    const down = collectPositions(await laidOut(family, 'DOWN'));
    expect(down.a1!.y).toBeGreaterThan(down.a!.y);
    expect(down.a2x!.y).toBeGreaterThan(down.a2!.y);
  });

  /**
   * Model order doing its job, which is the whole of layout stability once
   * positions are never stored: siblings come out across the layer in the order
   * they were emitted, and they are emitted in id order, and ids are
   * creation-ordered — so a new sibling lands last instead of shuffling its
   * elders.
   */
  it('lays siblings out in the order they were emitted', async () => {
    const many = graph(
      node('p'),
      ...['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => node(id, { parent: 'p' })),
    );
    const positions = collectPositions(await laidOut(many));
    const ys = ['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => positions[id]!.y);
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
  });

  /**
   * The shape that breaks hierarchical layout in elkjs 0.12.0 — a node no edge
   * touches, with model order on. Flat mode has to survive it, because a
   * top-level node with no children is exactly that and every real map is full
   * of them. See `bench/hierarchy.test.ts` for the defect this is not.
   */
  it('survives an unattached node with model order on', async () => {
    const lonely = graph(node('a'), node('a1', { parent: 'a' }), node('loner'), node('another'));
    const positions = collectPositions(await laidOut(lonely));
    expect(Object.keys(positions).sort()).toEqual(['a', 'a1', 'another', 'loner']);
  });

  it('does not overlap two cards', async () => {
    const { tree, elk } = build();
    const laid = (await new ELK().layout(structuredClone(elk))) as ElkNode;
    const boxes = (laid.children ?? []).map((c) => ({
      id: c.id,
      x: c.x!,
      y: c.y!,
      ...cardSize(tree.byId.get(c.id)!),
    }));
    for (const a of boxes) {
      for (const b of boxes) {
        if (a.id >= b.id) continue;
        const apart =
          a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
        expect(apart, `${a.id} overlaps ${b.id}`).toBe(true);
      }
    }
  });
});
