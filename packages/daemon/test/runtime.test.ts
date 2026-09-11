import { describe, it } from 'vitest';
import { assertBunRuntime, assertDisposableState } from '../../core/test/fixtures/runtime-probe.js';

/**
 * The runtime probe for the `@ork/daemon` suite (testing gate 12,
 * specification `01M21RJYQP`).
 *
 * One of these lives in every suite in the repository, because the fact each
 * asserts is a fact about *that* suite's process: which runtime vitest started
 * its workers on, and which Ork home those workers inherited. A probe in one
 * package proves nothing about another's script.
 *
 * The assertions themselves are in
 * `packages/core/test/fixtures/runtime-probe.ts`, reached by relative path the
 * way `wrong-runtime.ts` beside it already is.
 */
describe('the @ork/daemon suite', () => {
  it('executed on the Bun runtime, not on a Node worker', () => {
    assertBunRuntime();
  });

  it('is pointed at disposable state, never the user\'s live home or graph', () => {
    assertDisposableState();
  });
});
