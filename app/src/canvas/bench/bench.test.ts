import type { GraphSnapshot } from '@ork/core';
import { describe, expect, it } from 'vitest';
import type { LayoutTuning } from '../autoLayout.js';
import { churn, formatChurn, formatRun, layoutOnce } from './harness.js';
import { BENCH_SPEC, addCrossEdge, addNode, blockNode, flipStatus, syntheticGraph } from './synthetic.js';

/**
 * The measurement gate. Fifteen hundred nodes through the real builder and the
 * real engine takes tens of seconds, which is too slow to sit in the suite
 * everyone runs, so it is opt-in:
 *
 *     ORK_BENCH=1 node_modules/.bin/vitest run --root app src/canvas/bench
 *
 * The invariants this would catch are not opt-in — `invariants.test.ts` checks
 * them on a smaller graph on every run. What lives here is the part that only
 * means something at size: wall-clock, and how much of the canvas an edit
 * disturbs.
 */

/**
 * Note what is missing: hierarchical with model order on. It is not an omission
 * and not a slow arm — elkjs 0.12.0 throws on it for any graph with a container
 * holding a child that no edge inside that container touches, which is most
 * graphs. `hierarchyCrash.test.ts` pins the exact shape. So the arms below are
 * the choice as it actually stands: relations that pull, or a canvas that
 * holds still.
 */
const ARMS: { label: string; tuning: Partial<LayoutTuning> }[] = [
  // Shipped today.
  { label: 'siblings + model order', tuning: { hierarchical: false, modelOrder: true } },
  // The same without stage 1, to price what model order bought.
  { label: 'siblings, no model order', tuning: { hierarchical: false, modelOrder: false } },
  // Every relation promoted to the lowest common ancestor: one layout problem
  // instead of one per container, and no model order, because it cannot have it.
  { label: 'hierarchical, packed', tuning: { hierarchical: true, modelOrder: false } },
  {
    label: 'hierarchical, unpacked',
    tuning: { hierarchical: true, modelOrder: false, separateComponents: false },
  },
];

const MUTATIONS: { label: string; apply: (g: GraphSnapshot) => GraphSnapshot }[] = [
  { label: 'add node', apply: addNode },
  { label: 'add cross-container edge', apply: addCrossEdge },
  { label: 'flip status (control)', apply: flipStatus },
  { label: 'block a node', apply: blockNode },
];

describe.runIf(process.env.ORK_BENCH)('layout benchmark', () => {
  it(
    'measures wall-clock and churn for every arm',
    { timeout: 900_000 },
    async () => {
      const base = syntheticGraph(BENCH_SPEC);
      const lines: string[] = [`spec: ${JSON.stringify(BENCH_SPEC)}`, ''];

      for (const arm of ARMS) {
        const baseline = await layoutOnce(base, { tuning: arm.tuning });
        lines.push(formatRun(arm.label, baseline));
        // A layout that puts a child outside its parent is not a slower
        // layout, it is a broken canvas — the numbers below only mean
        // anything if this stays empty. Reported rather than asserted for the
        // hierarchical arms: whether they hold is the question being gated,
        // and a thrown assertion would take the numbers down with it.
        if (!arm.tuning.hierarchical) expect(baseline.breaks, `${arm.label} containment`).toEqual([]);
        if (baseline.breaks.length > 0) {
          lines.push(`  !! ${baseline.breaks.length} containment breaks, first: ${baseline.breaks[0]}`);
        }

        for (const mutation of MUTATIONS) {
          const after = await layoutOnce(mutation.apply(base), { tuning: arm.tuning, repeats: 1 });
          if (!arm.tuning.hierarchical) {
            expect(after.breaks, `${arm.label} / ${mutation.label} containment`).toEqual([]);
          }
          lines.push(`  ${formatChurn(mutation.label, churn(baseline.absolute, after.absolute))}`);
        }
        lines.push('');
      }

      console.log(`\n${lines.join('\n')}`);
    },
  );
});
