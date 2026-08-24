#!/usr/bin/env node
/**
 * Bundle the daemon and CLI into the single-file ESM artifacts the Tauri
 * bundle ships (design decision 1: the daemon runs on *system* Node, never
 * pkg-compiled). tsc stays the sole compiler — esbuild only flattens its
 * output — and the daemon dist is removed first so orphans of deleted
 * sources cannot ride into an artifact tsc would never have produced.
 *
 * Output paths are load-bearing: the chassis resolves them relative to
 * BaseDirectory::Resource (app/src-tauri/src/main.rs), so a rename here is
 * a chassis change. `.mjs` is deliberate too — the resources dir carries no
 * package.json, and `.mjs` forces module mode on any system Node.
 *
 * Run from anywhere: npm run bundle:resources
 */
import { execFileSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// rm + tsc -b, not `tsc -b --clean`: --clean only knows the outputs of the
// sources that still exist, which is exactly the set stale files are not in.
rmSync(join(root, 'packages/daemon/dist'), { recursive: true, force: true });
rmSync(join(root, 'packages/daemon/tsconfig.tsbuildinfo'), { force: true });
execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });

const bundles = [
  ['packages/daemon/dist/main.js', 'app/src-tauri/resources/daemon/main.mjs'],
  ['packages/daemon/dist/init.js', 'app/src-tauri/resources/daemon/init.mjs'],
  ['packages/cli/dist/main.js', 'app/src-tauri/resources/cli/ork.mjs'],
];

for (const [entry, outfile] of bundles) {
  await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    // ws's optional native peers: uninstalled, and ws try/catch-guards the
    // require, so leaving them external keeps the bundle pure JS.
    external: ['bufferutil', 'utf-8-validate'],
    banner: {
      // ws is CJS; in ESM output its require() calls need a real require.
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    outfile: join(root, outfile),
    logLevel: 'info',
  });
}

// The CLI's vendored diagram-design skill is files beside its dist, not code
// esbuild can flatten: the bundled ork.mjs resolves `../vendor/diagram-design/`
// relative to itself, which from resources/cli/ is resources/vendor/. Ship it
// there, wiped first so removed vendor files cannot linger in the bundle.
rmSync(join(root, 'app/src-tauri/resources/vendor'), { recursive: true, force: true });
cpSync(join(root, 'packages/cli/vendor'), join(root, 'app/src-tauri/resources/vendor'), {
  recursive: true,
});
