import { describe, it } from 'vitest';
import { assertBunRuntime, assertDisposableState } from '../../packages/core/test/fixtures/runtime-probe.js';

/**
 * The runtime probe for the app suite (testing gate 12, specification
 * `01M21RJYQP`).
 *
 * This one is the reason the gate is worded as it is. The app's script was
 * `vitest run`, which starts *Node* workers, and its 1500-odd tests went green
 * on a runtime nothing in this repository ships on; it also had no vitest
 * config, so no test file ever saw an isolated Ork home. Both are facts a
 * passing suite cannot show you, which is why they are asserted here rather
 * than left to the script being read correctly.
 *
 * `app/vitest.config.ts` is what makes the second half true; `app/package.json`
 * is what makes the first.
 */
describe('the app suite', () => {
  it('executed on the Bun runtime, not on a Node worker', () => {
    assertBunRuntime();
  });

  it("is pointed at disposable state, never the user's live home or graph", () => {
    assertDisposableState();
  });
});
