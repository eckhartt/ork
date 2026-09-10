import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { isContractModule } from './src/build/hotBoundary';
// @ts-expect-error - a plain .mjs script with no declarations: it runs before
// anything in this repo is compiled, so it depends on node builtins alone.
import { ensureManifest } from '../scripts/build-manifest.mjs';

const SRC = fileURLToPath(new URL('./src/', import.meta.url));

/**
 * The build this page belongs to.
 *
 * A production build gets the manifest `scripts/bundle-resources.mjs` just
 * minted for the CLI, daemon and chassis — the tauri build runs the bundler
 * first, and both read the same file at the repo root. A development run
 * (`vite`, `tauri dev`, `vitest`) mints one if there is not one already, which
 * is what keeps a literal `dev` out of a handshake: a development launch is
 * one build with one ID, it simply has no bundle carrying it.
 */
const manifest = ensureManifest() as { id: string };

/**
 * Contract modules are outside the hot-reload boundary: an edit to one is a
 * full page reload, never a swap into a running graph.
 *
 * HMR keeps the page's existing modules and replaces pieces of them, so a
 * hot-swapped protocol or IPC module would leave a page speaking one contract
 * while its build ID names another — the exact thing the build manifest exists
 * to rule out. Presentation modules keep their fast path.
 *
 * `src/build/hotBoundary.ts` owns the classifier, and `hotBoundary.test.ts`
 * fails if a module becomes a contract module without being declared there.
 */
function confineHotReload(): Plugin {
  return {
    name: 'ork:contract-modules-are-not-hot',
    handleHotUpdate({ file, server }) {
      if (!isContractModule(file)) return;
      server.ws.send({ type: 'full-reload', path: '*' });
      return [];
    },
  };
}

/**
 * `@ork/core`'s root entry re-exports the store and its `node:fs` /
 * `node:child_process` dependencies. Pulling a runtime value out of it from
 * here used to bundle the whole data plane and fail the build several hundred
 * lines later with `"promisify" is not exported by "__vite-browser-external"`,
 * which names neither the import that did it nor the fix.
 *
 * Type-only imports never reach this hook — esbuild has already erased them —
 * so what it sees is exactly the set that breaks the bundle. `imports.test.ts`
 * is the stricter half, banning the harmless type imports too so the rule
 * stays one rule.
 */
function forbidCoreRootEntry(): Plugin {
  return {
    name: 'ork:forbid-core-root-entry',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source !== '@ork/core' || importer === undefined || !importer.startsWith(SRC)) {
        return null;
      }
      throw new Error(
        `${importer} imports '@ork/core', whose root entry carries the store and its ` +
          `node: dependencies into the browser bundle. Import from '@ork/core/types' instead.`,
      );
    },
  };
}

export default defineConfig({
  plugins: [forbidCoreRootEntry(), confineHotReload(), react(), tailwindcss()],
  // The identity of this artifact, substituted rather than read: an
  // environment variable is shared by every copy of the app on the machine,
  // which is precisely why it cannot serve as identity (`src/data/buildManifest.ts`).
  define: { __ORK_BUILD_MANIFEST__: JSON.stringify(JSON.stringify(manifest)) },
  clearScreen: false,
  server: {
    port: 1421,
    strictPort: true,
  },
});
