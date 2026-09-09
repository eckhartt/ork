#!/usr/bin/env bun
/**
 * Bundle the daemon and CLI into the single-file ESM artifacts the Tauri
 * bundle ships (the runtime ruling `01M21P31YA`: they run on the user's
 * *system* Bun, 1.4.2 or newer, never compiled into an executable). tsc stays
 * the sole compiler — esbuild only flattens its output — and the daemon dist
 * is removed first so orphans of deleted sources cannot ride into an artifact
 * tsc would never have produced.
 *
 * Output paths are load-bearing: the chassis resolves them relative to
 * BaseDirectory::Resource (app/src-tauri/src/main.rs), so a rename here is
 * a chassis change. `.mjs` is deliberate too — the resources dir carries no
 * package.json, and `.mjs` forces module mode.
 *
 * Run from anywhere: bun run bundle:resources
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { newManifest, writeManifest } from './build-manifest.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// rm + tsc -b, not `tsc -b --clean`: --clean only knows the outputs of the
// sources that still exist, which is exactly the set stale files are not in.
rmSync(join(root, 'packages/daemon/dist'), { recursive: true, force: true });
rmSync(join(root, 'packages/daemon/tsconfig.tsbuildinfo'), { force: true });
execFileSync('bun', ['run', 'build'], { cwd: root, stdio: 'inherit' });

/**
 * The manifest every artifact of this build carries: one fresh UUID, the
 * source revision, and a digest of the source content
 * (`scripts/build-manifest.mjs`).
 *
 * Minted here, once, and injected — rather than read at run time — because the
 * point is *identity of the artifact*, not of the environment it happens to
 * run in: a daemon spawned by /Applications/ork.app and a CLI symlinked into a
 * dev bundle have the same environment, and that was the whole problem with
 * the `ORK_BUILD` environment variable this replaced. Package versions are all
 * 0.1.0 and never move, and a revision is a property of the source, so only a
 * value minted at build time can tell two builds apart.
 *
 * It lands in three places, all of them this same document: substituted into
 * the bundles below, written beside them in `resources/` for the chassis, and
 * written at the repo root, which is where a checkout's `dist` entries and the
 * vite dev server read it. One build, one ID, four artifacts.
 */
mkdirSync(join(root, 'app/src-tauri/resources'), { recursive: true });
const manifest = writeManifest(newManifest(root), [
  root,
  join(root, 'app/src-tauri/resources'),
]);
console.log(`build ${manifest.id} (${manifest.label})`);

const bundles = [
  ['packages/daemon/dist/main.js', 'app/src-tauri/resources/daemon/main.mjs'],
  ['packages/daemon/dist/init.js', 'app/src-tauri/resources/daemon/init.mjs'],
  ['packages/cli/dist/main.js', 'app/src-tauri/resources/cli/ork.mjs'],
];

for (const [entry, outfile] of bundles) {
  await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    // esbuild has no Bun platform and no Bun target: `node` is what tells it
    // to treat `node:*` as builtins and to resolve the `node` export
    // condition, which is exactly right for Bun, and `esnext` is what stops it
    // downlevelling syntax for a runtime nobody is on. The minimum is Bun
    // 1.4.2 (packages/core/src/preflight.ts), which needs no transforms at
    // all; a `node20` target would only make the artifact older than its
    // runtime.
    platform: 'node',
    format: 'esm',
    target: 'esnext',
    // ws's optional native peers: uninstalled, and ws try/catch-guards the
    // require, so leaving them external keeps the bundle pure JS.
    external: ['bufferutil', 'utf-8-validate'],
    // `@ork/core/artifact.ts` reads `__ORK_BUILD_MANIFEST__`, a bare
    // identifier no environment can set — which is the point: substituting the
    // document here is what makes the daemon and CLI from one run name
    // themselves as one build, and nothing on the running machine can forge
    // it. (A `process.env.X` define would look identical in a bundle and be
    // an actual environment read in everything that is not one.)
    define: { __ORK_BUILD_MANIFEST__: JSON.stringify(JSON.stringify(manifest)) },
    banner: {
      // ws is CJS; in ESM output its require() calls need a real require.
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    outfile: join(root, outfile),
    logLevel: 'info',
  });
}

// The manifest is already written (above, before the bundles, so a failed
// bundle cannot leave artifacts and manifest disagreeing). The chassis reads
// `resources/ork-build.json` to know which build it is running — the
// `ork <build>` menu label — and copies it into `~/.ork/versions/<build id>/`
// with the artifacts, where `ork version` reads it back as the build the shim
// on PATH would run. The same document is inside the three bundles too, but
// only as a string literal esbuild substituted: nothing can read that without
// running them.

// The CLI's vendored diagram-design skill is files beside its dist, not code
// esbuild can flatten: the bundled ork.mjs resolves `../vendor/diagram-design/`
// relative to itself, which from resources/cli/ is resources/vendor/. Ship it
// there, wiped first so removed vendor files cannot linger in the bundle.
rmSync(join(root, 'app/src-tauri/resources/vendor'), { recursive: true, force: true });
cpSync(join(root, 'packages/cli/vendor'), join(root, 'app/src-tauri/resources/vendor'), {
  recursive: true,
});
