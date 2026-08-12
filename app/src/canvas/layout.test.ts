import { describe, expect, it } from 'vitest';
import { graph, node } from './fixture.js';
import { CONTAINER_PADDING } from './geometry.js';
import {
  LAYOUT_VERSION,
  absolutePositions,
  layoutGeneration,
  mergePositions,
  migrateLegacyLayouts,
  positionsFromLayout,
  sanitizeLayout,
  toRelative,
  type LegacyLayoutFile,
  type TreeLayout,
} from './layout.js';
import { buildTree } from './tree.js';

describe('sanitizeLayout', () => {
  it('rejects anything that is not an object', () => {
    expect(sanitizeLayout(null)).toBeNull();
    expect(sanitizeLayout('{}')).toBeNull();
    expect(sanitizeLayout([1, 2])).toBeNull();
  });

  it('drops entries whose coordinates are not finite numbers', () => {
    const clean = sanitizeLayout({
      nodes: { a: { x: 1, y: 2 }, b: { x: 'nope', y: 2 }, c: { y: 4 }, d: null },
    });
    expect(Object.keys(clean?.nodes ?? {})).toEqual(['a']);
  });

  it('keeps fields it does not know about', () => {
    const clean = sanitizeLayout({
      schemaVersion: 'jsoncanvas',
      nodes: { a: { x: 1, y: 2, width: 300, color: '4' } },
    });
    expect(clean?.schemaVersion).toBe('jsoncanvas');
    expect(clean?.nodes?.a).toMatchObject({ width: 300, color: '4' });
  });

  it('tolerates a file with no nodes at all', () => {
    expect(sanitizeLayout({})?.nodes).toEqual({});
  });
});

describe('layoutGeneration', () => {
  it('treats a missing file as unmigrated', () => {
    expect(layoutGeneration(null)).toBe('unmigrated');
  });

  it('does not guess at a file with no usable version — the legacy fold still owes it', () => {
    expect(layoutGeneration({ nodes: { a: { x: 1, y: 1 } } })).toBe('unmigrated');
    expect(layoutGeneration({ version: 'two' } as unknown as TreeLayout)).toBe('unmigrated');
    expect(layoutGeneration({ version: LAYOUT_VERSION - 1 })).toBe('unmigrated');
  });

  it('recognises its own version', () => {
    expect(layoutGeneration({ version: LAYOUT_VERSION, nodes: {} })).toBe('current');
  });

  it('trusts a newer file instead of folding legacy files over the top of it', () => {
    expect(layoutGeneration({ version: LAYOUT_VERSION + 1, nodes: {} })).toBe('newer');
  });
});

describe('mergePositions', () => {
  const base: TreeLayout = {
    schemaVersion: 'jsoncanvas',
    nodes: {
      kept: { x: 1, y: 1, width: 400, height: 200 },
      absent: { x: 9, y: 9 },
    },
  };

  it('leaves entries for nodes it was not given', () => {
    const merged = mergePositions(base, new Map([['kept', { x: 5, y: 6 }]]));
    expect(merged.nodes?.absent).toEqual({ x: 9, y: 9 });
  });

  it('overwrites only x and y, keeping sizes and unknown per-node fields', () => {
    const merged = mergePositions(base, new Map([['kept', { x: 5, y: 6 }]]));
    expect(merged.nodes?.kept).toEqual({ x: 5, y: 6, width: 400, height: 200 });
  });

  it('keeps unknown top-level fields and stamps the version', () => {
    const merged = mergePositions(base, new Map());
    expect(merged.schemaVersion).toBe('jsoncanvas');
    expect(merged.version).toBe(LAYOUT_VERSION);
  });

  it('rounds coordinates', () => {
    const merged = mergePositions(null, new Map([['a', { x: 5.4, y: -6.6 }]]));
    expect(merged.nodes?.a).toEqual({ x: 5, y: -7 });
  });

  it('emits keys sorted, so drag order does not churn the committed file', () => {
    const one = mergePositions(null, new Map([['b', { x: 0, y: 0 }], ['a', { x: 1, y: 1 }]]));
    const two = mergePositions(null, new Map([['a', { x: 1, y: 1 }], ['b', { x: 0, y: 0 }]]));
    expect(JSON.stringify(one)).toEqual(JSON.stringify(two));
    expect(Object.keys(one.nodes ?? {})).toEqual(['a', 'b']);
  });

  it('adds nodes the base never had', () => {
    const merged = mergePositions(base, new Map([['fresh', { x: 2, y: 3 }]]));
    expect(merged.nodes?.fresh).toEqual({ x: 2, y: 3 });
    expect(Object.keys(merged.nodes ?? {})).toHaveLength(3);
  });
});

describe('migrateLegacyLayouts', () => {
  const tree = buildTree(
    graph(
      node('a'),
      node('b'),
      node('a1', { parent: 'a' }),
      node('a2', { parent: 'a' }),
    ),
  );

  it('folds a per-focus file onto the container padding origin, arrangement intact', () => {
    const migrated = migrateLegacyLayouts(tree, [
      { canvasId: 'a', layout: { nodes: { a1: { x: 0, y: 0 }, a2: { x: 300, y: 150 } } } },
    ]);
    expect(migrated.nodes?.a1).toEqual({ x: CONTAINER_PADDING.left, y: CONTAINER_PADDING.top });
    expect(migrated.nodes?.a2).toEqual({
      x: CONTAINER_PADDING.left + 300,
      y: CONTAINER_PADDING.top + 150,
    });
  });

  it('lands top-level nodes at the canvas origin, not the container padding', () => {
    const migrated = migrateLegacyLayouts(tree, [
      { canvasId: 'root', layout: { nodes: { a: { x: 0, y: 0 }, b: { x: 300, y: 0 } } } },
    ]);
    expect(migrated.nodes?.a).toEqual({ x: 0, y: 0 });
    expect(migrated.nodes?.b).toEqual({ x: 300, y: 0 });
  });

  it('pulls a subtree that drifted negative back inside its container', () => {
    const migrated = migrateLegacyLayouts(tree, [
      { canvasId: 'a', layout: { nodes: { a1: { x: -500, y: -80 }, a2: { x: -200, y: -80 } } } },
    ]);
    expect(migrated.nodes?.a1).toEqual({ x: CONTAINER_PADDING.left, y: CONTAINER_PADDING.top });
    expect(migrated.nodes?.a2).toEqual({ x: CONTAINER_PADDING.left + 300, y: CONTAINER_PADDING.top });
  });

  it('ignores an entry for a node that has since been reparented away', () => {
    const migrated = migrateLegacyLayouts(tree, [
      { canvasId: 'a', layout: { nodes: { a1: { x: 0, y: 0 }, b: { x: 300, y: 0 } } } },
    ]);
    expect(migrated.nodes?.b).toBeUndefined();
    expect(migrated.nodes?.a1).toBeDefined();
  });

  it('carries hand-authored sizes across', () => {
    const migrated = migrateLegacyLayouts(tree, [
      { canvasId: 'a', layout: { nodes: { a1: { x: 0, y: 0, width: 420, height: 260 } } } },
    ]);
    expect(migrated.nodes?.a1).toMatchObject({ width: 420, height: 260 });
  });

  it('skips files with nothing usable and canvases that are no longer parents', () => {
    const migrated = migrateLegacyLayouts(tree, [
      { canvasId: 'a1', layout: { nodes: { x: { x: 1, y: 1 } } } },
      { canvasId: 'a', layout: null },
    ]);
    expect(migrated.nodes).toEqual({});
  });

  it('does not depend on the order the files were read in', () => {
    const files: LegacyLayoutFile[] = [
      { canvasId: 'a', layout: { nodes: { a1: { x: 0, y: 0 } } } },
      { canvasId: 'root', layout: { nodes: { a: { x: 40, y: 40 } } } },
    ];
    const forward = migrateLegacyLayouts(tree, files);
    const backward = migrateLegacyLayouts(tree, [...files].reverse());
    expect(JSON.stringify(forward)).toEqual(JSON.stringify(backward));
  });
});

describe('relative and absolute coordinates', () => {
  const tree = buildTree(
    graph(node('a'), node('a1', { parent: 'a' }), node('a1x', { parent: 'a1' })),
  );

  it('accumulates each ancestor offset down the tree', () => {
    const absolute = absolutePositions(
      tree,
      new Map([
        ['a', { x: 100, y: 50 }],
        ['a1', { x: 20, y: 36 }],
        ['a1x', { x: 20, y: 36 }],
      ]),
    );
    expect(absolute.get('a')).toEqual({ x: 100, y: 50 });
    expect(absolute.get('a1')).toEqual({ x: 120, y: 86 });
    expect(absolute.get('a1x')).toEqual({ x: 140, y: 122 });
  });

  it('treats a node with no stored position as sitting on its parent origin', () => {
    const absolute = absolutePositions(tree, new Map([['a', { x: 10, y: 10 }]]));
    expect(absolute.get('a1')).toEqual({ x: 10, y: 10 });
  });

  it('round-trips back to the stored relative position', () => {
    const positions = new Map([
      ['a', { x: 100, y: 50 }],
      ['a1', { x: 20, y: 36 }],
    ]);
    const absolute = absolutePositions(tree, positions);
    expect(toRelative(absolute.get('a1')!, absolute.get('a')!)).toEqual(positions.get('a1'));
  });
});

describe('positionsFromLayout', () => {
  it('reads x and y and nothing else', () => {
    const positions = positionsFromLayout({ nodes: { a: { x: 1, y: 2, width: 300 } } });
    expect(positions.get('a')).toEqual({ x: 1, y: 2 });
  });

  it('is empty for a missing file', () => {
    expect(positionsFromLayout(null).size).toBe(0);
  });
});
