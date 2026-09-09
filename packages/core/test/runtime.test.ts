import { test } from 'vitest';

/**
 * Reports which runtime executed the suite. `bun run vitest` and `bunx vitest`
 * spawn Node workers and prove nothing about Bun; only `bun --bun vitest`
 * runs the workers on Bun, and this line is how a log shows which one ran.
 * It reports rather than asserts so the suites stay runnable under plain
 * Node until the runtime cutover lands.
 */
test('reports the runtime that executed the suite', () => {
  console.log(
    `RUNTIME ${JSON.stringify({ bun: process.versions.bun ?? null, node: process.versions.node, execPath: process.execPath })}`,
  );
});
