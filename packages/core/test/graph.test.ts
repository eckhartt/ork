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

  it('gives a duplicated id to the lowest path and reports the shadowed file', () => {
    const first: OrkNode = { ...mk({ id: A, title: 'winner' }), file: 'nodes/a-first.md' };
    const second: OrkNode = { ...mk({ id: A, title: 'shadowed' }), file: 'nodes/b-second.md' };
    for (const order of [[first, second], [second, first]]) {
      const g = Graph.fromNodes(order);
      expect(g.nodes.size).toBe(1);
      expect(g.get(A)?.fm.title).toBe('winner'); // not read-order dependent
      expect(g.problems).toHaveLength(1);
      expect(g.problems[0]?.file).toBe('nodes/b-second.md');
      expect(g.problems[0]?.message).toContain(A);
      expect(g.problems[0]?.message).toContain('nodes/a-first.md');
    }
  });

  it('evicts a self-parented node instead of hiding it from every listing', () => {
    const g = Graph.fromNodes([mk({ id: A, parent: A }), mk({ id: B })]);
    expect(g.has(A)).toBe(false);
    expect(g.childrenOf(null).map((n) => n.fm.id)).toEqual([B]);
    expect(g.problems).toHaveLength(1);
    expect(g.problems[0]?.file).toBe(`nodes/${A}-n.md`);
    expect(g.problems[0]?.message).toContain(`${A} → ${A}`);
  });

  it('evicts parent cycles of any length and reports each member', () => {
    const g = Graph.fromNodes([
      mk({ id: A, parent: C }),
      mk({ id: B, parent: A }),
      mk({ id: C, parent: B }),
      mk({ id: D, parent: C }), // hangs off the cycle, survives as a root
    ]);
    expect([...g.nodes.keys()]).toEqual([D]);
    expect(g.childrenOf(null).map((n) => n.fm.id)).toEqual([D]);
    expect(g.problems.map((p) => p.file).sort()).toEqual(
      [A, B, C].map((id) => `nodes/${id}-n.md`).sort(),
    );
    for (const problem of g.problems) {
      // Reported the way the pointers run: parent of A is C, of C is B, of B is A.
      expect(problem.message).toContain(`${A} → ${C} → ${B} → ${A}`);
    }
  });

  it('reports the same loop whatever order the files were read in', () => {
    const loop = () => [mk({ id: B, parent: A }), mk({ id: A, parent: B })];
    const forward = Graph.fromNodes(loop());
    const reversed = Graph.fromNodes(loop().reverse());
    expect(forward.problems).toEqual(reversed.problems);
    expect(forward.problems[0]?.message).toContain(`${A} → ${B} → ${A}`);
  });

  it('walks ancestors and detects would-be cycles', () => {
    const g = Graph.fromNodes([mk({ id: A }), mk({ id: B, parent: A }), mk({ id: C, parent: B })]);
    expect(g.ancestors(C).map((n) => n.fm.id)).toEqual([B, A]);
    expect(g.wouldCycle(A, C)).toBe(true);
    expect(g.wouldCycle(C, A)).toBe(false);
    expect(g.wouldCycle(A, A)).toBe(true);
  });
});
