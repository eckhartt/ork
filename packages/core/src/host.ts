/**
 * Finding the native service host — the small Rust executable that elects the
 * one owner of an Ork home and launches the daemon on it.
 *
 * The rule is the whole of this module: **the host is located through this
 * artifact's own build manifest, inside the artifact set that manifest sits
 * in, and never by searching PATH** (specification `01M21RJYQP`, decision 2).
 * PATH is a property of the environment, and the environment is exactly what
 * two installations of ork on one machine have in common — a `ork-service-host`
 * found there could belong to any build, and a host of one build electing an
 * owner that launches a daemon of another is the mismatch the build ID exists
 * to make impossible. `host.test.ts` holds "no PATH" as a rule rather than a
 * habit, the same way `artifact.test.ts` holds "no environment variable".
 *
 * An artifact set is a directory holding `ork-build.json` beside the artifacts
 * it identifies. Three real layouts, one search:
 *
 * - installed: `~/.ork/versions/<build id>/` → `host/ork-service-host`
 * - bundled:   `ork.app/Contents/Resources/resources/` → `host/ork-service-host`
 * - checkout:  the repository root → `app/src-tauri/target/{release,debug}/…`
 *
 * The checkout layout is where cargo puts the binary, because a development
 * tree has no `host/` directory to copy it into; `scripts/bundle-resources.mjs`
 * is what turns the cargo output into the packaged `host/` entry.
 */
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_MANIFEST_FILE, ancestors, artifactBuild } from './artifact.js';
import { parseBuildManifest } from './build.js';

/** The host executable's name, as the bundler writes it and cargo builds it. */
export const SERVICE_HOST_BIN = 'ork-service-host';

/**
 * Where the host sits relative to an artifact set root, nearest layout first.
 * Packaged before development: an installed set has both only if somebody
 * built in place, and the packaged one is the artifact that shipped.
 */
export const HOST_LAYOUTS: readonly string[] = [
  join('host', SERVICE_HOST_BIN),
  join('app', 'src-tauri', 'target', 'release', SERVICE_HOST_BIN),
  join('app', 'src-tauri', 'target', 'debug', SERVICE_HOST_BIN),
];

/**
 * And where the daemon entry sits, in the same two layouts.
 *
 * The host can derive this for itself in a packaged set — it is one directory
 * across from `host/` — but a development tree puts the two in places that
 * have no such relation, cargo's `target/` and the daemon's `dist/`. So the
 * caller, which knows its own artifact set, names the entry explicitly and the
 * host's own derivation stays the fallback.
 */
export const DAEMON_LAYOUTS: readonly string[] = [
  join('daemon', 'main.mjs'),
  join('packages', 'daemon', 'dist', 'main.js'),
];

/**
 * The resolution with its inputs handed in, so every branch is testable
 * without a filesystem — and so a test can prove that nothing here consults
 * an environment variable or a search path.
 *
 * `buildId` is what makes a manifest *ours*: walking up from an artifact in
 * `~/.ork/versions/<a>/cli/` would otherwise happily stop at a sibling
 * version's manifest if the layout ever changed. A manifest naming another
 * build is skipped, not accepted.
 */
export function resolveArtifactEntry(input: {
  buildId: string;
  /** Directories to search from, nearest first; each is walked up to the root. */
  from: readonly string[];
  /** Where the wanted artifact sits relative to a set root, nearest first. */
  layouts: readonly string[];
  readFile: (path: string) => string | null;
  isPresent: (path: string) => boolean;
}): string | null {
  const seen = new Set<string>();
  for (const start of input.from) {
    for (const dir of ancestors(start)) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      const text = input.readFile(join(dir, BUILD_MANIFEST_FILE));
      if (text === null) continue;
      const manifest = parseBuildManifest(text);
      if (manifest === null || manifest.id !== input.buildId) continue;
      for (const layout of input.layouts) {
        const candidate = join(dir, layout);
        if (input.isPresent(candidate)) return candidate;
      }
      // The set is found and does not carry it: keep walking rather than
      // declaring failure, because a checkout's root manifest sits above a
      // packaged `resources/` one and only one of them is populated.
    }
  }
  return null;
}

/** The native service host, given the same inputs. */
export function resolveServiceHost(input: {
  buildId: string;
  from: readonly string[];
  readFile: (path: string) => string | null;
  isExecutable: (path: string) => boolean;
}): string | null {
  return resolveArtifactEntry({
    buildId: input.buildId,
    from: input.from,
    layouts: HOST_LAYOUTS,
    readFile: input.readFile,
    isPresent: input.isExecutable,
  });
}

const readIfPresent = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

const present = (path: string): boolean => {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Where this artifact's own build looks: beside the entry script it was
 * started as, then beside this module. The same two roots `artifactBuild()`
 * resolves its manifest from, for the same reason.
 */
function searchRoots(): string[] {
  const roots: string[] = [];
  const entry = process.argv[1];
  if (typeof entry === 'string' && entry !== '') roots.push(dirname(entry));
  try {
    roots.push(dirname(fileURLToPath(import.meta.url)));
  } catch {
    /* no module URL to work from; the entry path stands alone */
  }
  return roots;
}

/**
 * Of two paths that both exist, the one written most recently.
 *
 * Only a development tree can have both host profiles, and there the older one
 * is a host from before whatever change is being run — an artifact set has
 * exactly one, so this never fires for an installed or bundled build. Kept
 * here rather than in the layout order because the layout order is about
 * *where* a build keeps its host, and this is about which of two builds is
 * the one in hand.
 */
export function newestOf(paths: readonly string[]): string | null {
  let best: { path: string; at: number } | null = null;
  for (const path of paths) {
    let at: number;
    try {
      at = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (best === null || at > best.at) best = { path, at };
  }
  return best?.path ?? null;
}

/**
 * The native service host belonging to this artifact's build, or null.
 *
 * In a checkout — and only there — cargo's two profiles both hold a host, and
 * the newer of them is the one this source tree just built. Taking the layout
 * order literally would run a `target/release` host from before the change
 * under test, which cost a previous session an afternoon of confusing reds.
 */
export function serviceHostPath(): string | null {
  const found = resolveServiceHost({
    buildId: artifactBuild().id,
    from: searchRoots(),
    readFile: readIfPresent,
    isExecutable: executable,
  });
  if (found === null) return null;
  const cargo = join('app', 'src-tauri', 'target');
  if (!found.includes(cargo)) return found;
  const root = found.slice(0, found.indexOf(cargo));
  const both = ['release', 'debug']
    .map((profile) => join(root, cargo, profile, SERVICE_HOST_BIN))
    .filter(executable);
  return newestOf(both) ?? found;
}

/**
 * The daemon entry belonging to this artifact's build, or null.
 *
 * Named to the host explicitly rather than left to its own derivation, so that
 * the daemon the host launches is the one belonging to the build of the CLI
 * that asked — in a development tree as well as a packaged one.
 */
export function daemonEntryPath(): string | null {
  return resolveArtifactEntry({
    buildId: artifactBuild().id,
    from: searchRoots(),
    layouts: DAEMON_LAYOUTS,
    readFile: readIfPresent,
    isPresent: present,
  });
}

/** What to tell a user whose artifact set has no host in it. */
export function noServiceHostMessage(build: string): string {
  return (
    `this build (${build}) ships no native service host — the ork service cannot be started ` +
    'from it. reinstall ork from the app, or run `bun scripts/bundle-resources.mjs` in a checkout'
  );
}
