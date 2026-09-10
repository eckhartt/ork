import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertDisposableState } from '../../packages/core/test/fixtures/runtime-probe.js';

/**
 * The runtime probe for the app suite (testing gate 12, specification
 * `01M21RJYQP`).
 *
 * This one is the reason the gate is worded as it is, and it is also the one
 * place the gate is not met. Both facts are asserted here rather than left in
 * a close-out, because a probe that quietly passed would be worse than none.
 *
 * The disposable-state half is met, and is asserted the way the other three
 * suites assert it. Before `app/vitest.config.ts` existed the app suite had no
 * vitest config at all, so no test file ever saw an isolated Ork home:
 * anything here that resolved one resolved the home of whoever ran the suite.
 *
 * The Bun half is not met, and the blocker is `elkjs`. `elk.bundled.js`
 * requires `./elk-worker.min.js` and takes a `Worker` constructor off it; in a
 * vitest worker under Bun that require yields no `Worker` — and, required
 * directly at Bun's top level, it does not return at all. Five canvas files,
 * 55 tests, fail with `undefined is not a constructor (evaluating 'new
 * _Worker(url)')` under `bun --bun vitest run`, on the threads pool and on the
 * forks pool alike. Note what elkjs is: the layout engine that runs in the
 * *webview*, on neither Bun nor Node in production. Nothing this repository
 * ships runs on the runtime this suite runs on, which is why the gap is worth
 * recording and not worth closing by disabling the tests that expose it.
 *
 * The test below invalidates itself on purpose: flip the script to
 * `bun --bun vitest run` and it fails, which is a prompt to confirm the
 * blocker is gone rather than to re-tick a box.
 */
describe('the app suite', () => {
  it("is pointed at disposable state, never the user's live home or graph", () => {
    assertDisposableState();
  });

  it('runs on Node, declares that it does, and names what is stopping it', () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    );

    // What is declared and what happened are the same thing. If either side
    // moves without the other, this fails.
    const onBun = process.versions.bun !== undefined;
    const declaresBun = String(manifest.scripts.test).includes('--bun');
    expect(
      onBun,
      onBun
        ? 'this suite ran on Bun. if elkjs works there now, drop this test and call ' +
            'assertBunRuntime() the way the other three suites do'
        : 'this suite ran on Node, and package.json says it should have',
    ).toBe(declaresBun);
    expect(onBun, 'testing gate 12 is not met for this suite; see the comment above').toBe(false);

    // And the blocker is still the blocker: elkjs is still here, and still the
    // dependency that decides this.
    expect(manifest.dependencies.elkjs, 'elkjs is gone — retry the suite on Bun').toBeTypeOf(
      'string',
    );
  });
});
