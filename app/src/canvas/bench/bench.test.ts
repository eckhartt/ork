import type { GraphSnapshot } from '@ork/core/types';
import { describe, expect, it } from 'vitest';
import { ROOT } from '../../data/graph.js';
import type { LayoutTuning } from '../autoLayout.js';
import { composeEdges } from '../compose.js';
import { quotientDependencies } from '../quotient.js';
import { buildTree, resolveVisibility } from '../tree.js';
import {
  areaOrderAgreement,
  churn,
  elkEdgeIds,
  formatChurn,
  formatRun,
  layoutOnce,
  layoutTreeOnce,
} from './harness.js';
import { buildTreeElkGraph } from '../treeLayout.js';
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
  // and handed to ELK as edges between those containers. Interiors unchanged.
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

/**
 * How much order there was to find. Every dependency dropped between these two
 * numbers is a pair of areas that reach each other both ways, which is a pair
 * the roll-up deliberately declines to order.
 */
function density(snapshot: GraphSnapshot): string {
  const tree = buildTree(snapshot);
  const { visible, representative } = resolveVisibility(tree, new Set());
  const deps = quotientDependencies(tree, composeEdges(snapshot, representative), visible);
  const areas = (tree.childrenOf.get(ROOT) ?? []).length;
  return `areas=${areas}  aggregated dependencies kept=${deps.length}/${areas * (areas - 1)}`;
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
   * The run above measures a graph where every area relates to every other, so
   * there is no order for anything to find and the roll-up correctly declines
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

  /**
   * The other drawing of the same graph.
   *
   * The claim tree mode is built on is that flat is cheaper — no container to
   * size, no per-container layout run, and not one relation in the problem. The
   * point of measuring it is that the claim is not obvious in the direction it
   * looks: nested mode hands ELK a dozen small independent problems, and one
   * flat problem of fifteen hundred nodes is not automatically faster than
   * thirteen of a hundred and twenty. So both are run at the same size, on the
   * same graph, and the numbers go in the log next to each other.
   *
   * What is asserted is only what is structural: nothing nests, no relation
   * reaches the engine, and the drawing has an extent a camera can frame. The
   * timings are reported, because a benchmark that asserted its own preferred
   * answer would stop being a measurement.
   */
  it('measures the flat tree against the nested drawing', { timeout: 900_000 }, async () => {
    const base = syntheticGraph(BENCH_SPEC);
    const lines = [`spec: ${JSON.stringify(BENCH_SPEC)}`, ''];

    const nested = await layoutOnce(base, { tuning: {} });
    lines.push(formatRun('nested (as shipped)', nested));

    const runs: Record<string, Awaited<ReturnType<typeof layoutTreeOnce>>> = {};
    for (const direction of ['RIGHT', 'DOWN'] as const) {
      const run = await layoutTreeOnce(base, { direction });
      runs[direction] = run;
      lines.push(formatRun(`tree ${direction}`, run));

      // Flat means flat: one level, and every card measured as a leaf.
      expect(run.depth, `${direction} depth`).toBe(1);
      expect(run.breaks, `${direction} containment`).toEqual([]);
      expect(run.nodeCount, `${direction} nodes`).toBe(BENCH_SPEC.nodes);
      // An extent a camera can frame — non-zero in both axes, and wide enough
      // that the whole graph is not stacked in a column.
      expect(run.extent.width, `${direction} width`).toBeGreaterThan(0);
      expect(run.extent.height, `${direction} height`).toBeGreaterThan(0);
    }

    // The one number that matters most on a real map, stated rather than
    // implied: growing rightward, depth spends the width and siblings spend
    // the height, which is the whole argument the direction default rests on.
    const right = runs.RIGHT!;
    const down = runs.DOWN!;
    lines.push(
      `  aspect  RIGHT=${(right.extent.width / right.extent.height).toFixed(2)}` +
        `  DOWN=${(down.extent.width / down.extent.height).toFixed(2)}`,
    );
    lines.push(
      `  layout  nested=${nested.layoutMs.toFixed(1)}ms  tree=${right.layoutMs.toFixed(1)}ms` +
        `  ratio=${(right.layoutMs / nested.layoutMs).toFixed(2)}x`,
    );
    lines.push(
      `  build   nested=${nested.buildMs.toFixed(1)}ms  tree=${right.buildMs.toFixed(1)}ms` +
        `  ratio=${(right.buildMs / nested.buildMs).toFixed(2)}x`,
    );

    // Kind-blindness, measured rather than reasoned about: the ids ELK was
    // handed are all structure, and `composeEdges` keys relations on
    // `source|kind|target`, so a pipe anywhere in here is a relation that got
    // a say in where a card went.
    const tree = buildTree(base);
    const { visible } = resolveVisibility(tree, new Set());
    const ids = elkEdgeIds(buildTreeElkGraph({ tree, visible, direction: 'RIGHT' }));
    expect(ids.every((id) => id.startsWith('tree:'))).toBe(true);
    lines.push(`  elk saw ${ids.length} structure edges and 0 relations`);

    // What an edit costs, on the same mutations the nested arms are measured
    // with. Reported, not gated: the number to watch is the control — a status
    // flip must move nothing, in either mode.
    lines.push('');
    for (const mutation of MUTATIONS) {
      const after = await layoutTreeOnce(mutation.apply(base), { repeats: 1 });
      lines.push(`  ${formatChurn(mutation.label, churn(right.absolute, after.absolute))}`);
    }

    console.log(`\n${lines.join('\n')}`);
  });
});
