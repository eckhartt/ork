import { defineConfig } from 'vitest/config';

// A bare `vitest run` at the root sweeps every workspace at once — and, left
// to its defaults, every git worktree parked under .claude/worktrees too.
// A worktree is a second copy of every suite competing for the same test
// fixtures, so the sweep fails on collisions that no checkout has.
export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**', '.claude/**'],
  },
});
