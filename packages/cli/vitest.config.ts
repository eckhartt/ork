import { defineConfig } from 'vitest/config';

// Mirrors the root config for a `vitest run` started inside this package:
// the `ork frontier` setup hook spawns the CLI 32 times in a row, which on
// Node 20 overruns the 10 s default hook timeout.
export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**'],
    hookTimeout: 60_000,
    // Every suite here spawns real CLI or daemon processes; 5 s per test is
    // tight once 25 files run in parallel on one machine.
    testTimeout: 30_000,
  },
});
