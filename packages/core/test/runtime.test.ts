import { expect, test } from 'vitest';
import { MIN_BUN, atLeast } from '../src/preflight.js';
import { assertDisposableState } from './fixtures/runtime-probe.js';

/**
 * Which runtime executed the suite. `bun run vitest` and `bunx vitest` spawn
 * Node workers and prove nothing about Bun; only `bun --bun vitest` runs the
 * workers on Bun, which is what the workspace `test` script does.
 *
 * This asserts rather than reports, because the shipped entry points now
 * refuse to run anywhere else: a suite that passed on a Node worker would be
 * testing a runtime no user is on.
 */
test('the suite itself is executing on Bun', () => {
  console.log(
    `RUNTIME ${JSON.stringify({
      bun: process.versions.bun ?? null,
      node: process.versions.node,
      execPath: process.execPath,
    })}`,
  );
  expect(process.versions.bun, 'run the suites with `bun --bun vitest`').toBeTruthy();
  expect(atLeast(process.versions.bun as string, MIN_BUN)).toBe(true);
});

/**
 * The trap in one assertion. A Node-style check on `process.versions.node`
 * passes here — Bun reports a Node release it has never run — so the probe
 * above has to read `process.versions.bun` to mean anything.
 */
test('a Node-style version check would have passed on this runtime anyway', () => {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  expect(nodeMajor).toBeGreaterThanOrEqual(20);
  expect(process.versions.node).not.toBe(process.versions.bun);
});

/**
 * The second half of testing gate 12: "Runtime/source builds and
 * repository-scope tests must use disposable state, never the user's live
 * graph."
 *
 * It sits beside the runtime check because it is the same kind of fact — one
 * about the process the suite is running in, invisible from inside a suite
 * that passes. The assertion is shared with the other three suites
 * (`fixtures/runtime-probe.ts`); the runtime half above predates it and keeps
 * its own wording, including the trap test, which is the reason the probe
 * reads `process.versions.bun` at all.
 */
test("this suite is pointed at disposable state, never the user's live home or graph", () => {
  assertDisposableState();
});
