import type { OrkConfig } from '@ork/core';
import { describe, expect, it } from 'vitest';
import { graph, node } from './fixture.js';
import type { ComposedEdge } from './compose.js';
import { buildTree } from './tree.js';
import {
  connectMutation,
  createMutation,
  creatableTypes,
  edgeKinds,
  edgeRemovalBlock,
  isDeliberateDrag,
  nodeAt,
  removeEdgeMutation,
  reparentMutation,
  type NodeBox,
} from './writer.js';

const config: OrkConfig = {
  edgeTypes: ['relates', 'implements', 'supersedes', 'blocks'],
  types: {
    feature: {},
    group: {},
    session: { humanAuthored: false },
    decision: { freezeAtDone: true },
  },
};

const edge = (over: Partial<ComposedEdge> = {}): ComposedEdge => ({
  id: 'a|relates|b',
  source: 'a',
  target: 'b',
  kind: 'relates',
  count: 1,
  lifted: false,
  ...over,
});

const box = (id: string, x: number, y: number, width: number, height: number): NodeBox => ({
  id,
  rect: { x, y, width, height },
});

describe('the taxonomy comes from config', () => {
  it('offers every human-authored type in declaration order', () => {
    expect(creatableTypes(config)).toEqual(['feature', 'group', 'decision']);
  });

  it('leaves out app-generated types', () => {
    expect(creatableTypes(config)).not.toContain('session');
  });

  it('passes the configured edge kinds through', () => {
    expect(edgeKinds(config)).toEqual(['relates', 'implements', 'supersedes', 'blocks']);
  });
});

describe('createMutation', () => {
  it('creates at the top level with no parent argument', () => {
    expect(createMutation({ type: 'feature', title: 'a thing', parent: null })).toEqual({
      op: 'create',
      args: [{ type: 'feature', title: 'a thing' }],
    });
  });

  it('creates inside the container the gesture happened in', () => {
    expect(createMutation({ type: 'feature', title: 'a thing', parent: 'g' })).toEqual({
      op: 'create',
      args: [{ type: 'feature', title: 'a thing', parent: 'g' }],
    });
  });

  it('treats the virtual root as top level', () => {
    expect(createMutation({ type: 'feature', title: 'a thing', parent: 'root' })).toEqual({
      op: 'create',
      args: [{ type: 'feature', title: 'a thing' }],
    });
  });

  it('trims the title', () => {
    const mutation = createMutation({ type: 'feature', title: '  padded  ', parent: null });
    expect(mutation?.args[0]).toMatchObject({ title: 'padded' });
  });

  it('leaves status to the store default', () => {
    expect(createMutation({ type: 'feature', title: 'a thing', parent: null })?.args[0]).not.toHaveProperty(
      'status',
    );
  });

  it('writes nothing without a title', () => {
    expect(createMutation({ type: 'feature', title: '   ', parent: null })).toBeNull();
  });

  it('writes nothing without a type', () => {
    expect(createMutation({ type: '', title: 'a thing', parent: null })).toBeNull();
  });
});

describe('connectMutation', () => {
  it('patches the source node with the typed edge', () => {
    expect(connectMutation('a', 'b', 'blocks')).toEqual({
      op: 'addEdge',
      args: ['a', { to: 'b', type: 'blocks' }],
    });
  });

  it('refuses a self-edge', () => {
    expect(connectMutation('a', 'a', 'relates')).toBeNull();
  });

  it('refuses an untyped edge', () => {
    expect(connectMutation('a', 'b', '')).toBeNull();
  });

  it('leaves duplicate detection to the store', () => {
    // The store answers this with ORK_DUPLICATE; pre-filtering it here would
    // hide the rule rather than enforce it.
    expect(connectMutation('a', 'b', 'relates')).not.toBeNull();
  });
});

describe('edge removal', () => {
  it('removes the relation the line is drawn from', () => {
    expect(removeEdgeMutation(edge())).toEqual({
      op: 'removeEdge',
      args: ['a', { to: 'b', type: 'relates' }],
    });
  });

  it('refuses a line that stands for several relations', () => {
    expect(edgeRemovalBlock(edge({ count: 3 }))).toMatch(/3 relates relations/);
    expect(removeEdgeMutation(edge({ count: 3 }))).toBeNull();
  });

  it('refuses a line that ends inside a collapsed group', () => {
    expect(edgeRemovalBlock(edge({ lifted: true }))).toMatch(/collapsed group/);
    expect(removeEdgeMutation(edge({ lifted: true }))).toBeNull();
  });

  it('allows removal of a plain one-to-one line', () => {
    expect(edgeRemovalBlock(edge())).toBeNull();
  });
});

describe('reparentMutation', () => {
  const tree = buildTree(
    graph(
      node('g'),
      node('g1', { parent: 'g' }),
      node('g1a', { parent: 'g1' }),
      node('h'),
      node('top'),
    ),
  );

  it('moves a node into the container it was dropped on', () => {
    expect(reparentMutation('top', 'g', tree)).toEqual({ op: 'setParent', args: ['top', 'g'] });
  });

  it('detaches to the top level when dropped on open canvas', () => {
    expect(reparentMutation('g1', null, tree)).toEqual({ op: 'setParent', args: ['g1', null] });
  });

  it('writes nothing when the node is already there', () => {
    expect(reparentMutation('g1', 'g', tree)).toBeNull();
  });

  it('writes nothing when a top-level node is dropped on open canvas', () => {
    expect(reparentMutation('top', null, tree)).toBeNull();
    expect(reparentMutation('top', 'root', tree)).toBeNull();
  });

  it('writes nothing when a node is dropped on itself', () => {
    expect(reparentMutation('g', 'g', tree)).toBeNull();
  });

  it('refuses a drop onto its own child', () => {
    expect(reparentMutation('g', 'g1', tree)).toBeNull();
  });

  it('refuses a drop onto a deeper descendant', () => {
    expect(reparentMutation('g', 'g1a', tree)).toBeNull();
  });

  it('allows a move between unrelated subtrees', () => {
    expect(reparentMutation('g1a', 'h', tree)).toEqual({ op: 'setParent', args: ['g1a', 'h'] });
  });
});

describe('the drop target under the cursor', () => {
  const boxes = [
    box('outer', 0, 0, 400, 400),
    box('inner', 50, 50, 200, 200),
    box('leaf', 60, 60, 100, 40),
    box('elsewhere', 500, 0, 100, 100),
  ];

  it('is the innermost box the point lands in', () => {
    expect(nodeAt({ x: 100, y: 80 }, boxes)).toBe('leaf');
  });

  it('is the container when the point misses its children', () => {
    expect(nodeAt({ x: 200, y: 200 }, boxes)).toBe('inner');
    expect(nodeAt({ x: 350, y: 350 }, boxes)).toBe('outer');
  });

  it('is nothing on open canvas', () => {
    expect(nodeAt({ x: 450, y: 450 }, boxes)).toBeNull();
  });

  it('counts the boundary as inside', () => {
    expect(nodeAt({ x: 50, y: 50 }, boxes)).toBe('inner');
  });

  it('skips the dragged card and its subtree', () => {
    // The dragged card sits under the cursor at the moment of the drop, and
    // nothing can be dropped inside itself.
    expect(nodeAt({ x: 100, y: 80 }, boxes, new Set(['leaf']))).toBe('inner');
    expect(nodeAt({ x: 100, y: 80 }, boxes, new Set(['leaf', 'inner']))).toBe('outer');
  });
});

describe('drag slop', () => {
  it('ignores a click that wobbled', () => {
    expect(isDeliberateDrag({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(false);
  });

  it('accepts a drag that went somewhere', () => {
    expect(isDeliberateDrag({ x: 0, y: 0 }, { x: 30, y: 40 })).toBe(true);
  });
});
