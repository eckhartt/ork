import { describe, expect, it } from 'vitest';
import { Graph } from '../src/graph.js';
import type { NodeFrontmatter, OrkNode } from '../src/types.js';

let counter = 0;
function mk(fm: Partial<NodeFrontmatter> & { id: string }): OrkNode {
  counter += 1;
  return {
    fm: {
      type: 'doc',
      title: `n${counter}`,
      status: 'active',
      ...fm,
    } as NodeFrontmatter,
    body: '',
    file: `nodes/${fm.id}-n.md`,
  };
}

// ULID-shaped ids that sort predictably.
const A = '01AAAAAAAAAAAAAAAAAAAAAAAA';
const B = '01BBBBBBBBBBBBBBBBBBBBBBBB';
const C = '01CCCCCCCCCCCCCCCCCCCCCCCC';
const D = '01DDDDDDDDDDDDDDDDDDDDDDDD';

describe('Graph', () => {
  it('indexes children sorted by ULID and treats missing parents as roots', () => {
    const g = Graph.fromNodes([
      mk({ id: C, parent: A }),
      mk({ id: B, parent: A }),
      mk({ id: A }),
      mk({ id: D, parent: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' }), // dangling parent
    ]);
    expect(g.childrenOf(A).map((n) => n.fm.id)).toEqual([B, C]);
    expect(g.childrenOf(null).map((n) => n.fm.id)).toEqual([A, D]);
  });

  it('derives blocked from live incoming blocks edges only', () => {
    const g = Graph.fromNodes([
      mk({ id: A, status: 'active', edges: [{ to: C, type: 'blocks' }] }),
      mk({ id: B, status: 'done', edges: [{ to: C, type: 'blocks' }] }),
      mk({ id: C }),
    ]);
    expect(g.isBlocked(C)).toBe(true);
    expect(g.blockers(C).map((n) => n.fm.id)).toEqual([A]);
  });

  it('unblocks when the blocker completes or archives', () => {
    const g = Graph.fromNodes([
      mk({ id: A, status: 'archived', edges: [{ to: C, type: 'blocks' }] }),
      mk({ id: C }),
    ]);
    expect(g.isBlocked(C)).toBe(false);
  });

  it('derives superseded only from done decisions', () => {
    const done = Graph.fromNodes([
      mk({ id: A, type: 'decision', status: 'done', edges: [{ to: C, type: 'supersedes' }] }),
      mk({ id: C, type: 'decision', status: 'done' }),
    ]);
    expect(done.isSuperseded(C)).toBe(true);

    const pending = Graph.fromNodes([
      mk({ id: A, type: 'decision', status: 'idea', edges: [{ to: C, type: 'supersedes' }] }),
      mk({ id: C, type: 'decision', status: 'done' }),
    ]);
    expect(pending.isSuperseded(C)).toBe(false);
  });

  it('walks ancestors and detects would-be cycles', () => {
    const g = Graph.fromNodes([mk({ id: A }), mk({ id: B, parent: A }), mk({ id: C, parent: B })]);
    expect(g.ancestors(C).map((n) => n.fm.id)).toEqual([B, A]);
    expect(g.wouldCycle(A, C)).toBe(true);
    expect(g.wouldCycle(C, A)).toBe(false);
    expect(g.wouldCycle(A, A)).toBe(true);
  });
});
