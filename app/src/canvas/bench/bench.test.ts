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

const ARMS: { label: string; tuning: Partial<LayoutTuning> }[] = [
  { label: 'components separated', tuning: { separateComponents: true } },
  { label: 'components together', tuning: { separateComponents: false } },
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
        // anything if this stays empty.
        expect(baseline.breaks, `${arm.label} containment`).toEqual([]);

        for (const mutation of MUTATIONS) {
          const after = await layoutOnce(mutation.apply(base), { tuning: arm.tuning, repeats: 1 });
          expect(after.breaks, `${arm.label} / ${mutation.label} containment`).toEqual([]);
          lines.push(`  ${formatChurn(mutation.label, churn(baseline.absolute, after.absolute))}`);
        }
        lines.push('');
      }

      console.log(`\n${lines.join('\n')}`);
    },
  );
});
