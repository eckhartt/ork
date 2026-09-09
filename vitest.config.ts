import { defineConfig } from 'vitest/config';

// A bare `vitest run` at the root sweeps every workspace at once — and, left
// to its defaults, every git worktree parked under .claude/worktrees too.
// A worktree is a second copy of every suite competing for the same test
// fixtures, so the sweep fails on collisions that no checkout has.
export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**', '.claude/**'],
    // The CLI suite's `ork frontier` setup hook spawns the CLI 32 times in a
    // row; on Node 20 that overruns vitest's 10 s default and fails on main.
    hookTimeout: 60_000,
    // Every suite here spawns real CLI or daemon processes; 5 s per test is
    // tight once 25 files run in parallel on one machine.
    testTimeout: 30_000,
  },
});
