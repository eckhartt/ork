import type { GraphSnapshot } from '@ork/core';
import { describe, expect, it } from 'vitest';
import { ROOT } from '../../data/graph.js';
import type { LayoutTuning } from '../autoLayout.js';
import { composeEdges } from '../compose.js';
import { quotientDependencies } from '../quotient.js';
import { buildTree, resolveVisibility } from '../tree.js';
import { areaOrderAgreement, churn, formatChurn, formatRun, layoutOnce } from './harness.js';
import {
  BENCH_SPEC,
  addCrossEdge,
  addNode,
  blockNode,
  flipStatus,
  syntheticGraph,
} from './synthetic.js';

/**
 * The measurement gate. Fifteen hundred nodes through the real builder and the
 * real engine takes over a minute, which is too slow to sit in the suite
 * everyone runs, so it is opt-in:
 *
 *     ORK_BENCH=1 node_modules/.bin/vitest run --root app src/canvas/bench
 *
 * The invariants this would catch are not opt-in — `invariants.test.ts` and
 * `hierarchy.test.ts` check them on smaller graphs on every run. What lives
 * here is the part that only means something at size: wall-clock, how much of
 * the canvas an edit disturbs, and whether the drawing ends up saying what the
 * relations say.
 */

/**
 * Note what is missing: hierarchical with model order on. It is not an omission
 * and not a slow arm — elkjs 0.12.0 throws on it for any graph with a container
 * holding a child that no edge inside that container touches, which is most
 * graphs. `hierarchy.test.ts` pins the exact shape. So the arms below are the
 * choice as it actually stands.
 */
const ARMS: { label: string; tuning: Partial<LayoutTuning> }[] = [
  // Sibling-only layout, which is what relation-awareness has to beat.
  { label: 'siblings + model order', tuning: { rollUp: false, modelOrder: true } },
  // The same without stage 1, to price what model order bought.
  { label: 'siblings, no model order', tuning: { rollUp: false, modelOrder: false } },
  // Relations buried in containers, aggregated onto the containers they join
  // and handed to ELK as partitions. Interiors unchanged.
  { label: 'rolled-up areas', tuning: { rollUp: true, modelOrder: true } },
  {
    label: 'rolled-up, no model order',
    tuning: { rollUp: true, modelOrder: false },
  },
  // Every relation promoted to the lowest common ancestor: one layout problem
  // instead of one per container, and no model order, because it cannot have it.
  {
    label: 'hierarchical, packed',
    tuning: { hierarchical: true, modelOrder: false, rollUp: false },
  },
  {
    label: 'hierarchical, unpacked',
    tuning: { hierarchical: true, modelOrder: false, rollUp: false, separateComponents: false },
  },
];

const MUTATIONS: { label: string; apply: (g: GraphSnapshot) => GraphSnapshot }[] = [
  { label: 'add node', apply: addNode },
  { label: 'add cross-container edge', apply: addCrossEdge },
  { label: 'flip status (control)', apply: flipStatus },
  { label: 'block a node', apply: blockNode },
];

/** How much order there is to find: connected area pairs, and the partitions. */
function density(snapshot: GraphSnapshot): string {
  const tree = buildTree(snapshot);
  const { visible, representative } = resolveVisibility(tree, new Set());
  const deps = quotientDependencies(tree, composeEdges(snapshot, representative), visible);
  const areas = [...(tree.childrenOf.get(ROOT) ?? [])].map((c) => c.fm.id);
  const connected = new Set<string>();
  for (const node of snapshot.nodes) {
    for (const edge of node.fm.edges ?? []) {
      const from = areas.find((a) => a === node.fm.id) ?? null;
      if (from !== null) connected.add(`${from} ${edge.to}`);
    }
  }
  return (
    `areas=${areas.length}  ` +
    `aggregated dependencies kept=${deps.length}/${areas.length * (areas.length - 1)}`
  );
}

async function report(
  label: string,
  base: GraphSnapshot,
  tuning: Partial<LayoutTuning>,
  lines: string[],
  mutate: boolean,
): Promise<void> {
  const baseline = await layoutOnce(base, { tuning });
  const { pairs, agreed } = areaOrderAgreement(base, baseline.absolute);
  lines.push(
    `${formatRun(label, baseline)}  ` +
      `ordered=${pairs === 0 ? 'n/a' : `${((agreed / pairs) * 100).toFixed(1)}%`}`,
  );
  // Reported rather than asserted for the hierarchical arms: whether they hold
  // is the question being gated, and a thrown assertion would take the numbers
  // down with it.
  if (!tuning.hierarchical) expect(baseline.breaks, `${label} containment`).toEqual([]);
  if (baseline.breaks.length > 0) {
    lines.push(`  !! ${baseline.breaks.length} containment breaks, first: ${baseline.breaks[0]}`);
  }
  if (!mutate) return;
  for (const mutation of MUTATIONS) {
    const after = await layoutOnce(mutation.apply(base), { tuning, repeats: 1 });
    if (!tuning.hierarchical) {
      expect(after.breaks, `${label} / ${mutation.label} containment`).toEqual([]);
    }
    lines.push(`  ${formatChurn(mutation.label, churn(baseline.absolute, after.absolute))}`);
  }
}

describe.runIf(process.env.ORK_BENCH)('layout benchmark', () => {
  it('measures wall-clock and churn for every arm', { timeout: 900_000 }, async () => {
    const base = syntheticGraph(BENCH_SPEC);
    const lines = [`spec: ${JSON.stringify(BENCH_SPEC)}`, `      ${density(base)}`, ''];
    for (const arm of ARMS) {
      await report(arm.label, base, arm.tuning, lines, true);
      lines.push('');
    }
    console.log(`\n${lines.join('\n')}`);
  });

  /**
   * The arm above measures a graph where every area relates to every other, so
   * there is no order for anything to find and partitioning correctly declines
   * to invent one. This measures the case it exists for: the same size and
   * shape, but with the areas genuinely flowing one way.
   */
  it('measures a graph whose areas are actually ordered', { timeout: 900_000 }, async () => {
    const spec = { ...BENCH_SPEC, areaFlow: true };
    const base = syntheticGraph(spec);
    const lines = [`spec: ${JSON.stringify(spec)}`, `      ${density(base)}`, ''];
    for (const arm of ARMS.slice(0, 4)) {
      await report(arm.label, base, arm.tuning, lines, true);
      lines.push('');
    }
    console.log(`\n${lines.join('\n')}`);
  });
});
