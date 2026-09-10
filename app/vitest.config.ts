import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

/**
 * The app's suite, run against the app's own Vite config.
 *
 * It exists for one line: `setupFiles`. Every other suite in this repository
 * gets an isolated Ork home before a test file loads — the packages share
 * `vitest.config.ts` at the root, the CLI has its own copy — and the app's
 * suite was the one that did not, because it had no vitest config at all and
 * `vite.config.ts` carries none.
 *
 * That mattered the moment the frontend grew code that resolves an Ork home
 * (`ORK_HOME`, the atc events socket) rather than only rendering: a suite with
 * no home named runs against the home of whoever ran it. Testing gate 12
 * (specification `01M21RJYQP`) states the rule — "repository-scope tests must
 * use disposable state, never the user's live graph" — and
 * `src/runtime.test.ts` is what asserts this file did its job.
 *
 * Merged rather than redeclared so the plugins, the `__ORK_BUILD_MANIFEST__`
 * define and the module resolution stay exactly what the app builds with; a
 * second copy of them would drift.
 */
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      setupFiles: ['../scripts/test-home.mjs'],
      exclude: ['**/node_modules/**', '**/dist/**'],
    },
  }),
);
