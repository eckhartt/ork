#!/usr/bin/env bun
/**
 * The build manifest: one identity for every artifact of one build.
 *
 * A build is a fresh UUID, the source revision it came from, and a digest of
 * the source content that went into it. Every shipped artifact — the frontend,
 * the CLI, the daemon and the native chassis — carries *this* document, and
 * two artifacts agree only when their `id` is byte-equal (spec `01M21RJYQP`
 * decision 4).
 *
 * Why a UUID rather than the old `<sha>@<time>` stamp: a sha is a property of
 * the *source*, and two builds of one commit — a rebuild after a rebase, a
 * dev tree with uncommitted edits, two machines — are two builds. Only a value
 * minted at build time can say so. The sha and the digest ride along because
 * they answer the reader's next question ("which source is this?"), and the
 * digest answers it even when the tree was dirty.
 *
 * Why this is a script and not a package module: it is used by
 * `scripts/bundle-resources.mjs`, by `app/vite.config.ts` and by the root
 * `vitest.config.ts`, two of which run before anything is compiled. It depends
 * on nothing but node builtins for exactly that reason.
 *
 * Run directly to emit one:
 *   bun scripts/build-manifest.mjs            # a fresh manifest, always
 *   bun scripts/build-manifest.mjs --ensure   # reuse the current one while the source is unchanged
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The manifest's filename, wherever it is written: beside a checkout's `dist`
 * trees at the repo root, and inside `resources/` in a bundle. One name so a
 * reader walking up from an artifact knows what it is looking for.
 */
export const MANIFEST_FILE = 'ork-build.json';

/** The repo root, from this script's own location. */
export const repoRoot = () => join(dirname(fileURLToPath(import.meta.url)), '..');

/** Directories walked for a source digest when git cannot answer. */
const SOURCE_DIRS = ['packages', 'app/src', 'app/src-tauri/src', 'scripts'];
const SOURCE_SKIP = new Set(['node_modules', 'dist', 'target', '.git']);

function gitFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const files = out.split('\0').filter(Boolean);
    return files.length > 0 ? files : null;
  } catch {
    return null;
  }
}

function walk(root, dir, into) {
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SOURCE_SKIP.has(entry.name)) continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(root, rel, into);
    else if (entry.isFile()) into.push(rel);
  }
}

/**
 * A digest of the source that went into this build: sha-256 over
 * `<path>\0<sha-256 of the file's bytes>\n` for every tracked file, in sorted
 * order.
 *
 * File *contents*, not the index's blob hashes: an uncommitted edit is a
 * different build of the same revision, and the whole point of a digest beside
 * the revision is to say which. Falls back to a walk of the source trees when
 * there is no git — a source tarball is a legitimate thing to build from.
 */
export function sourceDigest(root) {
  let files = gitFiles(root);
  if (files === null) {
    files = [];
    for (const dir of SOURCE_DIRS) walk(root, dir, files);
  }
  files.sort();
  const digest = createHash('sha256');
  for (const file of files) {
    let bytes;
    try {
      bytes = readFileSync(join(root, file));
    } catch {
      continue; // a deleted-but-tracked file contributes nothing
    }
    digest.update(file.split(sep).join('/'));
    digest.update('\0');
    digest.update(createHash('sha256').update(bytes).digest('hex'));
    digest.update('\n');
  }
  return digest.digest('hex');
}

function revision(root) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  } catch {
    // Building outside a checkout is legitimate; say so rather than claim one.
    return 'nogit';
  }
}

/**
 * Mint a manifest. Never reads an existing one: every call is a new build.
 *
 * `label` is display only — the app menu, `ork version`, the status line — and
 * nothing ever compares it. Identity is `id` and only `id`.
 */
export function newManifest(root = repoRoot()) {
  const builtAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const rev = revision(root);
  return {
    id: randomUUID(),
    revision: rev,
    digest: sourceDigest(root),
    builtAt,
    label: `${rev}@${builtAt}`,
  };
}

/** Write `manifest` to each directory in `dirs`, pretty-printed with a newline. */
export function writeManifest(manifest, dirs) {
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  for (const dir of dirs) writeFileSync(join(dir, MANIFEST_FILE), text);
  return manifest;
}

/** Read the manifest in `dir`, or null when there is not one there. */
export function readManifest(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'));
    return typeof parsed?.id === 'string' && parsed.id !== '' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The manifest a development artifact reads: the one at the repo root, minted
 * on first ask and minted again whenever the source it describes has changed.
 *
 * This is what keeps `dev` out of a handshake. A checkout's `dist` entries,
 * the vite dev server's bundle and the chassis running from a source tree all
 * resolve to this same file, so a development launch is one build with one ID
 * exactly as an installed one is — it simply has no bundle to carry it.
 *
 * Re-minting on a changed digest is what makes the ID mean something in a
 * checkout. A manifest reused across an edit would let a daemon started before
 * a protocol change and a CLI rebuilt after it agree on one ID while running
 * two contracts — the exact state the build ID exists to refuse. So the
 * existing manifest stands only while its digest still matches the tree;
 * otherwise this is a new build and gets a new ID, and the artifact from
 * before the edit is refused until it is rebuilt and restarted, which is the
 * coordinated rebuild the specification asks for.
 */
export function ensureManifest(root = repoRoot()) {
  const existing = readManifest(root);
  if (existing !== null && existing.digest === sourceDigest(root)) return existing;
  return writeManifest(newManifest(root), [root]);
}

if (import.meta.main) {
  const root = repoRoot();
  const ensure = process.argv.includes('--ensure');
  const manifest = ensure ? ensureManifest(root) : writeManifest(newManifest(root), [root]);
  console.log(`${relative(process.cwd(), join(root, MANIFEST_FILE))}: ${manifest.id}`);
}
