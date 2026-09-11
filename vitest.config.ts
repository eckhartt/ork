import { defineConfig } from 'vitest/config';
// @ts-expect-error - a plain .mjs script with no declarations; it depends on
// node builtins only, deliberately, because it also runs before anything is
// compiled (scripts/build-manifest.mjs).
import { ensureManifest } from './scripts/build-manifest.mjs';

/**
 * The suites run as a development build: the daemon, the CLI and the store all
 * read the build manifest at the repo root, and a handshake between two
 * artifacts that found no manifest is a refusal, not a pass. Minting it here
 * is the same thing `bun run build`, the bundler and the vite config do — one
 * manifest per checkout, shared by everything that runs out of it.
 */
ensureManifest();

// A bare `vitest run` at the root sweeps every workspace at once — and, left
// to its defaults, every git worktree parked under .claude/worktrees too.
// A worktree is a second copy of every suite competing for the same test
// fixtures, so the sweep fails on collisions that no checkout has.
export default defineConfig({
  test: {
    // Before any suite loads: an isolated Ork home, so a test that forgets to
    // name one cannot elect a service in the developer's real home. See
    // `scripts/test-home.mjs` for the incident it exists to prevent.
    setupFiles: ['./scripts/test-home.mjs'],
    exclude: ['**/node_modules/**', '**/dist/**', '.claude/**'],
    // The CLI suite's `ork frontier` setup hook spawns the CLI 32 times in a
    // row; on Node 20 that overruns vitest's 10 s default and fails on main.
    hookTimeout: 60_000,
    // Every suite here spawns real CLI or daemon processes; 5 s per test is
    // tight once 25 files run in parallel on one machine.
    testTimeout: 30_000,
  },
});
