import { describe, expect, it } from 'vitest';
import { graph, node } from '../fixture.js';
import { BENCH_SPEC, syntheticGraph } from './synthetic.js';
import { layoutOnce } from './harness.js';

/**
 * Why relation-aware layout cannot simply be switched on.
 *
 * Promoting every relation to the lowest common ancestor and setting
 * `hierarchyHandling: INCLUDE_CHILDREN` is the complete fix, and it works — but
 * not at the same time as the model order stage 1 depends on. elkjs 0.12.0
 * (the current release; there is nothing newer to move to) throws
 * `TypeError: Cannot read properties of undefined (reading 'a')` out of the
 * layered algorithm when both are on and any nested container holds a child
 * that no edge *inside that container* touches.
 *
 * That last shape is not exotic. It is a container of things that are not
 * related to each other, which is most containers — and promotion makes it
 * worse by design, since it lifts the cross-container relations out of the
 * container and leaves the children behind unattached.
 *
 * These tests pin the defect rather than work around it. If a future elkjs
 * makes them fail, the gate is worth re-running: `ORK_BENCH=1 vitest run
 * --root app src/canvas/bench`.
 */

/** `l2` is touched by nothing; `l1`'s only relation is promoted out of `outer`. */
const unattachedChild = graph(
  node('outer'),
  node('l1', { parent: 'outer', edges: [{ to: 'far', type: 'blocks' }] }),
  node('l2', { parent: 'outer' }),
  node('elsewhere'),
  node('far', { parent: 'elsewhere' }),
);

/** The same graph with one relation added, so every child of `outer` is an endpoint. */
const everyChildAttached = graph(
  node('outer'),
  node('l1', { parent: 'outer', edges: [{ to: 'l2', type: 'relates' }] }),
  node('l2', { parent: 'outer' }),
  node('elsewhere'),
  node('far', { parent: 'elsewhere' }),
);

async function threw(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

describe('hierarchical layout in elkjs 0.12.0', () => {
  it('throws when model order meets a container child no edge touches', async () => {
    const message = await threw(
      layoutOnce(unattachedChild, { tuning: { hierarchical: true, modelOrder: true }, repeats: 1 }),
    );
    expect(message).toMatch(/Cannot read properties of undefined/);
  });

  it('is fine with the same graph once model order is off', async () => {
    const run = await layoutOnce(unattachedChild, {
      tuning: { hierarchical: true, modelOrder: false },
      repeats: 1,
    });
    expect(run.breaks).toEqual([]);
  });

  it('is fine with model order once every child is attached', async () => {
    // Which is the proof it is the combination, not either option alone.
    const run = await layoutOnce(everyChildAttached, {
      tuning: { hierarchical: true, modelOrder: true },
      repeats: 1,
    });
    expect(run.breaks).toEqual([]);
  });

  it('does not affect the sibling-only layout we ship', async () => {
    const run = await layoutOnce(unattachedChild, {
      tuning: { hierarchical: false, modelOrder: true },
      repeats: 1,
    });
    expect(run.breaks).toEqual([]);
  });

  /**
   * The other half of the gate's answer, and the reason a future elkjs fix
   * would still not settle it: with hierarchy on, ELK sizes containers to
   * boxes the canvas does not draw. Containment survives only because the
   * drawn box grows to fit whatever it is handed — but ELK spaced the siblings
   * to its own outline, so the drawing is laid out to the wrong geometry.
   */
  it('sizes containers to boxes the canvas does not draw', async () => {
    const deep = syntheticGraph({ ...BENCH_SPEC, nodes: 300 });
    const hierarchical = await layoutOnce(deep, {
      tuning: { hierarchical: true, modelOrder: false },
      repeats: 1,
    });
    const siblings = await layoutOnce(deep, { repeats: 1 });
    expect(siblings.boxMismatch.count).toBe(0);
    expect(hierarchical.boxMismatch.count).toBeGreaterThan(0);
  });
});
