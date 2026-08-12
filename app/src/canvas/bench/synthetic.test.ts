import { describe, expect, it } from 'vitest';
import { buildTree } from '../tree.js';
import {
  BENCH_SPEC,
  addCrossEdge,
  addNode,
  benchId,
  blockNode,
  buildSynthetic,
  flipStatus,
  syntheticGraph,
} from './synthetic.js';

/**
 * The benchmark's numbers are only worth as much as its fixture. These pin the
 * two properties the measurement rests on — the same graph every run, and a
 * graph that actually contains the case being measured.
 */
const SMALL = { ...BENCH_SPEC, nodes: 200 };

describe('syntheticGraph', () => {
  it('is the same graph for the same seed', () => {
    expect(JSON.stringify(syntheticGraph(SMALL))).toEqual(JSON.stringify(syntheticGraph(SMALL)));
  });

  it('is a different graph for a different seed', () => {
    const other = syntheticGraph({ ...SMALL, seed: SMALL.seed + 1 });
    expect(JSON.stringify(other)).not.toEqual(JSON.stringify(syntheticGraph(SMALL)));
  });

  it('gives ids that sort into creation order, the way ULIDs do', () => {
    const ids = Array.from({ length: 50 }, (_, i) => benchId(i * 37));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids.map((id) => id.length))).toEqual(new Set([26]));
  });

  it('nests to the depth it was asked for', () => {
    const { depth } = buildSynthetic(SMALL);
    const deepest = Math.max(...depth.values());
    expect(deepest).toBe(SMALL.maxDepth);
    // Every level in between is populated, or "depth 4" would be one thin spike.
    for (let d = 0; d <= deepest; d += 1) {
      expect([...depth.values()].filter((x) => x === d).length, `depth ${d}`).toBeGreaterThan(0);
    }
  });

  it('mixes relations that cross containers with relations between siblings', () => {
    // Both halves matter. Cross-container relations are what sibling-only
    // layout ignores, so a fixture without them measures nothing; sibling
    // relations are the ones it already acts on, so a fixture without those
    // hands the current behaviour an empty graph and flatters its successor.
    const snapshot = syntheticGraph(SMALL);
    const tree = buildTree(snapshot);
    let crossing = 0;
    let siblings = 0;
    let total = 0;
    for (const node of snapshot.nodes) {
      for (const edge of node.fm.edges ?? []) {
        total += 1;
        if (tree.parentOf.get(node.fm.id) === tree.parentOf.get(edge.to)) siblings += 1;
        else crossing += 1;
      }
    }
    expect(total).toBeGreaterThan(SMALL.nodes / 2);
    expect(crossing / total).toBeGreaterThan(0.6);
    expect(siblings / total).toBeGreaterThan(0.1);
  });

  it('never relates a node to its own ancestor, which is a separate hazard', () => {
    const snapshot = syntheticGraph(SMALL);
    const tree = buildTree(snapshot);
    const ancestors = (id: string) => {
      const out = new Set<string>();
      let current = tree.parentOf.get(id);
      while (current && !out.has(current)) {
        out.add(current);
        current = tree.parentOf.get(current);
      }
      return out;
    };
    for (const node of snapshot.nodes) {
      for (const edge of node.fm.edges ?? []) {
        expect(ancestors(node.fm.id).has(edge.to), `${node.fm.id} → ${edge.to}`).toBe(false);
        expect(ancestors(edge.to).has(node.fm.id), `${edge.to} → ${node.fm.id}`).toBe(false);
      }
    }
  });
});

describe('mutations', () => {
  const base = syntheticGraph(SMALL);

  it('adds one node, with an id that sorts last', () => {
    const after = addNode(base);
    expect(after.nodes.length).toBe(base.nodes.length + 1);
    const added = after.nodes[after.nodes.length - 1]!;
    expect([...after.nodes.map((n) => n.fm.id)].sort().at(-1)).toBe(added.fm.id);
    expect(added.fm.parent).toBeTruthy();
  });

  it('adds exactly one edge and moves nothing else', () => {
    const after = addCrossEdge(base);
    const count = (g: typeof base) =>
      g.nodes.reduce((total, n) => total + (n.fm.edges?.length ?? 0), 0);
    expect(count(after)).toBe(count(base) + 1);
    expect(after.nodes.length).toBe(base.nodes.length);
  });

  it('changes one status and one blocked flag respectively', () => {
    const statuses = (g: typeof base) => g.nodes.map((n) => n.fm.status).join();
    expect(statuses(flipStatus(base))).not.toEqual(statuses(base));
    expect(blockNode(base).nodes.filter((n) => n.derived.blocked).length).toBe(
      base.nodes.filter((n) => n.derived.blocked).length + 1,
    );
  });

  it('leaves the graph it was given alone', () => {
    const before = JSON.stringify(base);
    addNode(base);
    addCrossEdge(base);
    flipStatus(base);
    blockNode(base);
    expect(JSON.stringify(base)).toEqual(before);
  });
});
