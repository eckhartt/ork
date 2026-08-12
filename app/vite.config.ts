import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const SRC = fileURLToPath(new URL('./src/', import.meta.url));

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
  plugins: [forbidCoreRootEntry(), react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1421,
    strictPort: true,
  },
});
