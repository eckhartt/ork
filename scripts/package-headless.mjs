#!/usr/bin/env bun
/**
 * Package the headless Ork API service as one identified artifact
 * (specification `01M44SZ5ZZ` §9, §12; ticket `01M44WR00B`).
 *
 * The artifact is a directory, laid out the way `@ork/core` resolves an
 * artifact set (`host.ts`, `artifact.ts`):
 *
 *   ork-build.json           the build manifest (also injected into the bundle)
 *   artifact-manifest.json   identities: source, runtime, toolchains, locks,
 *                            the bundled dependency closure, every file's hash
 *   api/ork-api.mjs          the API/MCP/OAuth service and its maintenance CLI,
 *                            one ESM bundle for the system Bun it is locked to
 *   host/ork-service-host    the native supervised Git runner, built from
 *                            `native/service-host` — the desktop host's own
 *                            sources without Tauri/WebKit
 *   examples/…               inspectable service, tunnel and configuration
 *                            examples; installing them is a separate,
 *                            explicitly authorized operator action
 *   LICENSE, NOTICE
 *
 * No Tauri, WebKit, desktop crate or source checkout is needed to run it: the
 * server needs this directory, the locked Bun and Git ≥ 2.42.
 *
 * **Reproducible.** The build manifest of a headless artifact is derived from
 * its inputs rather than minted at random: its ID is a digest of the source
 * revision and content digest, the Bun version, the Rust toolchain and both
 * lockfiles, and its time is the source commit's. The native build remaps
 * every build-machine path. Two builds of one clean revision with the same
 * toolchains are byte-identical, wherever they are built; the artifact
 * manifest's file hashes are the comparison. (The desktop bundle keeps its
 * per-build random ID: its handshake needs one. The headless service's
 * build ID is diagnostic provenance only — §4.)
 *
 * Usage (from the repository root, after `bun install --frozen-lockfile`,
 * with `cargo`/`rustc` on PATH):
 *
 *   bun scripts/package-headless.mjs --out <empty-or-new-dir> [--cargo-target <dir>] [--allow-dirty]
 *
 * A tree with any modified or untracked (non-ignored) file refuses unless
 * `--allow-dirty`, which marks the artifact `dirty: true` (never a release).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { sourceDigest, MANIFEST_FILE } from './build-manifest.mjs';

const root = resolve(join(dirname(fileURLToPath(import.meta.url)), '..'));

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const value = process.argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value`);
  return value;
}

const out = arg('--out');
if (out === undefined) throw new Error('usage: package-headless.mjs --out <dir> [--cargo-target <dir>] [--allow-dirty]');
const outDir = resolve(out);
if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new Error(`${outDir} is not empty; an artifact is written into a new or empty directory`);
if (outDir === root || outDir.startsWith(`${root}${sep}`) && !outDir.startsWith(join(root, 'target'))) {
  // Inside the checkout only under an ignored target/ directory, so the artifact never enters the source digest.
  throw new Error('write the artifact outside the checkout (or under its ignored target/ directory)');
}
const allowDirty = process.argv.includes('--allow-dirty');
const cargoTarget = resolve(arg('--cargo-target') ?? join(outDir, '..', `${outDir.split(sep).pop()}.cargo-target`));

const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options }).trim();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fileSha = (path) => sha256(readFileSync(path));

// ── source identity ──────────────────────────────────────────────────────
const revision = run('git', ['rev-parse', 'HEAD']);
// Untracked files count too: the bundle would carry them while the source digest (tracked files) would not name them.
const dirtyFiles = run('git', ['status', '--porcelain', '--untracked-files=all']);
const dirty = dirtyFiles !== '';
if (dirty && !allowDirty) throw new Error(`the tracked tree is dirty; commit first (or --allow-dirty, never a release):\n${dirtyFiles}`);
const committedAt = new Date(run('git', ['log', '-1', '--format=%cI', 'HEAD'])).toISOString().replace(/\.\d{3}Z$/, 'Z');
const digest = sourceDigest(root);

// ── toolchains and locks ─────────────────────────────────────────────────
const bunVersion = Bun.version;
const rustc = run('rustc', ['-vV']);
const cargo = run('cargo', ['-V']);
const bunLock = fileSha(join(root, 'bun.lock'));
const cargoLock = fileSha(join(root, 'native/service-host/Cargo.lock'));
const platform = { platform: process.platform, arch: process.arch };

const idSeed = sha256(['ork-api-headless', revision, digest, bunVersion, rustc, cargo, bunLock, cargoLock, platform.platform, platform.arch].join('\0'));
const buildId = `${idSeed.slice(0, 8)}-${idSeed.slice(8, 12)}-8${idSeed.slice(13, 16)}-a${idSeed.slice(17, 20)}-${idSeed.slice(20, 32)}`;
const shortRev = revision.slice(0, 7) + (dirty ? '+dirty' : '');
const manifest = { id: buildId, revision: shortRev, digest, builtAt: committedAt, label: `${shortRev}@${committedAt}` };

mkdirSync(outDir, { recursive: true });
for (const dir of ['', 'api', 'host', 'examples']) {
  mkdirSync(join(outDir, dir), { recursive: true });
  // Readable and traversable by the service user whatever this shell's umask; written by nobody after packaging.
  chmodSync(join(outDir, dir), 0o755);
}
writeFileSync(join(outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

// ── the API bundle ───────────────────────────────────────────────────────
// tsc is the compiler; esbuild only flattens its output (as for the desktop bundles).
execFileSync('bun', ['run', 'build'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
const bundled = await build({
  entryPoints: [join(root, 'packages/api/dist/main.js')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'esnext',
  // The runtime itself, never packages: Bun answers these.
  external: ['bun:sqlite', 'bun:ffi', 'bun'],
  define: { __ORK_BUILD_MANIFEST__: JSON.stringify(JSON.stringify(manifest)) },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  outfile: join(outDir, 'api/ork-api.mjs'),
  metafile: true,
  legalComments: 'eof',
  logLevel: 'error',
});
chmodSync(join(outDir, 'api/ork-api.mjs'), 0o755);

/** Every third-party package the bundle actually contains, by name and resolved version. */
function bundledPackages(metafile) {
  const found = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const at = input.lastIndexOf('node_modules/');
    if (at < 0) continue;
    const rest = input.slice(at + 'node_modules/'.length).split('/');
    const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    const pkgDir = join(root, input.slice(0, at), 'node_modules', name);
    if (found.has(`${name}@${pkgDir}`)) continue;
    let version = 'unknown';
    try {
      version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
    } catch {
      // Recorded as unknown rather than guessed.
    }
    found.set(`${name}@${pkgDir}`, { name, version });
  }
  const unique = new Map();
  for (const { name, version } of found.values()) unique.set(`${name}@${version}`, { name, version });
  return [...unique.values()].sort((a, b) => (a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)));
}
const packages = bundledPackages(bundled.metafile);
const workspaces = Object.keys(bundled.metafile.inputs)
  .filter((p) => !p.includes('node_modules/'))
  .map((p) => p.split('/').slice(0, 2).join('/'))
  .filter((p, i, all) => all.indexOf(p) === i)
  .sort();

// ── the native runner ────────────────────────────────────────────────────
const cargoHome = process.env.CARGO_HOME ?? join(process.env.HOME ?? '/nonexistent', '.cargo');
const remap = [
  `--remap-path-prefix=${root}=/ork`,
  `--remap-path-prefix=${resolve(cargoHome)}=/cargo`,
  `--remap-path-prefix=${cargoTarget}=/target`,
].join(' ');
execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', 'native/service-host/Cargo.toml', '--bin', 'ork-service-host'], {
  cwd: root,
  stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, CARGO_TARGET_DIR: cargoTarget, RUSTFLAGS: remap, CARGO_INCREMENTAL: '0', SOURCE_DATE_EPOCH: String(Date.parse(committedAt) / 1000) },
});
copyFileSync(join(cargoTarget, 'release/ork-service-host'), join(outDir, 'host/ork-service-host'));
chmodSync(join(outDir, 'host/ork-service-host'), 0o755);
const nativeTree = run('cargo', ['tree', '--locked', '--manifest-path', 'native/service-host/Cargo.toml', '-e', 'normal', '--prefix', 'none'], {
  env: { ...process.env, CARGO_TARGET_DIR: cargoTarget },
})
  .split('\n')
  .map((l) => l.replace(/ \(\*\)$/, '').split(root).join('/ork').trim())
  .filter((l, i, all) => l !== '' && all.indexOf(l) === i)
  .sort();
const forbidden = /tauri|wry|webkit|gtk|tao\b/i;
const bannedNative = nativeTree.filter((l) => forbidden.test(l));
const bannedJs = packages.filter((p) => /tauri|webkit/i.test(p.name));
if (bannedNative.length > 0 || bannedJs.length > 0) {
  throw new Error(`the headless artifact must not carry Tauri/WebKit: ${[...bannedNative, ...bannedJs.map((p) => p.name)].join(', ')}`);
}
let dynamic = [];
try {
  dynamic = run('ldd', [join(outDir, 'host/ork-service-host')])
    .split('\n')
    .map((l) => l.trim().split(' ')[0])
    .filter(Boolean)
    .sort();
} catch {
  dynamic = ['(ldd unavailable)'];
}

// ── examples and notices ─────────────────────────────────────────────────
for (const name of readdirSync(join(root, 'packages/api/deploy')).sort()) {
  copyFileSync(join(root, 'packages/api/deploy', name), join(outDir, 'examples', name));
  chmodSync(join(outDir, 'examples', name), 0o644);
}
for (const name of ['LICENSE', 'NOTICE']) {
  copyFileSync(join(root, name), join(outDir, name));
  chmodSync(join(outDir, name), 0o644);
}
chmodSync(join(outDir, MANIFEST_FILE), 0o644);

// ── the artifact manifest ────────────────────────────────────────────────
function listFiles(dir) {
  const files = [];
  const walk = (at) => {
    for (const entry of readdirSync(at).sort()) {
      const path = join(at, entry);
      const stats = lstatSync(path);
      if (stats.isSymbolicLink()) throw new Error(`${path} is a link; an artifact holds files only`);
      if (stats.isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(dir);
  return files;
}
const files = listFiles(outDir)
  .map((path) => ({
    path: relative(outDir, path).split(sep).join('/'),
    sha256: fileSha(path),
    size: statSync(path).size,
    mode: (statSync(path).mode & 0o777).toString(8).padStart(4, '0'),
  }))
  .sort((a, b) => a.path.localeCompare(b.path));

const artifactManifest = {
  schema: 1,
  artifact: 'ork-api-headless',
  buildId,
  source: { revision, digest, dirty, committedAt },
  runtime: { bun: bunVersion, ...platform },
  prerequisites: {
    bun: `exactly ${bunVersion} (the runtime this artifact was built and tested with; serve refuses another)`,
    git: '>= 2.42 by absolute path in the configuration (orphan worktrees); older Git refuses at start',
    os: 'Linux x86_64 with /proc (process identity, survivor and cancellation checks)',
    notRequired: ['Tauri', 'WebKit', 'the desktop crate', 'a source checkout', 'node_modules'],
  },
  locks: { 'bun.lock': bunLock, 'native/service-host/Cargo.lock': cargoLock },
  api: { entry: 'api/ork-api.mjs', workspaces, packages },
  native: {
    entry: 'host/ork-service-host',
    crate: 'native/service-host (ork-service-host-headless)',
    profile: 'release (strip)',
    rustc,
    cargo,
    remapPathPrefixes: ['/ork', '/cargo', '/target'],
    dependencies: nativeTree,
    dynamicLibraries: dynamic,
  },
  exclusions: { tauri: false, webkit: false, checked: 'cargo tree and the bundle inputs' },
  files,
};
writeFileSync(join(outDir, 'artifact-manifest.json'), `${JSON.stringify(artifactManifest, null, 2)}\n`);
chmodSync(join(outDir, 'artifact-manifest.json'), 0o644);
const manifestSha = fileSha(join(outDir, 'artifact-manifest.json'));
process.stdout.write(`${JSON.stringify({ out: outDir, buildId, revision, dirty, files: files.length, artifactManifestSha256: manifestSha })}\n`);
