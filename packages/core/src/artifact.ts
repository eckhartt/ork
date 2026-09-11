/**
 * Which build *this* artifact is — read off the artifact, never off the
 * environment.
 *
 * Two ways a manifest reaches a running JavaScript artifact, and no third:
 *
 * 1. **Injected.** `scripts/bundle-resources.mjs` substitutes the manifest
 *    document for `__ORK_BUILD_MANIFEST__` through esbuild `define`, so a
 *    shipped bundle carries its identity inside itself. Nothing on the machine
 *    can change it without changing the file.
 * 2. **Beside it.** A `dist` entry run out of a checkout finds the nearest
 *    `ork-build.json` by walking up from its own location. Development
 *    orchestration writes that file (`scripts/build-manifest.mjs`), so a dev
 *    daemon and a dev CLI are one build with one ID rather than two artifacts
 *    both calling themselves `dev`.
 *
 * What is deliberately *not* a way: an environment variable. The old stamp was
 * `process.env.ORK_BUILD || 'dev'`, which made identity a property of the
 * process's environment — and the environment is exactly what two copies of
 * the app on one machine have in common. `ORK_BUILD` is not read here, or
 * anywhere; `artifact.test.ts` holds that as a rule rather than a habit.
 *
 * Not browser-safe (it reads files); the webview gets its manifest from vite's
 * own `define` and shares only the pure half in `build.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  UNIDENTIFIED_BUILD,
  parseBuildManifest,
  type BuildManifest,
} from './build.js';

/** The manifest's filename, matching `scripts/build-manifest.mjs`. */
export const BUILD_MANIFEST_FILE = 'ork-build.json';

/**
 * The injected document, or `undefined` in anything esbuild did not bundle.
 *
 * `declare` rather than an import because that is what a `define` substitutes:
 * the bundler replaces every occurrence of the identifier with a string
 * literal, so in a bundle this is not a lookup at all. The `typeof` guard is
 * what keeps the same source running unbundled, where the identifier does not
 * exist and a bare reference would throw.
 */
declare const __ORK_BUILD_MANIFEST__: string | undefined;

const injected = (): string | null =>
  typeof __ORK_BUILD_MANIFEST__ === 'string' ? __ORK_BUILD_MANIFEST__ : null;

/** Every directory from `start` up to the filesystem root, nearest first. */
export function ancestors(start: string): string[] {
  const out: string[] = [];
  let dir = start;
  const { root } = parse(dir);
  for (;;) {
    out.push(dir);
    if (dir === root) return out;
    const up = dirname(dir);
    if (up === dir) return out;
    dir = up;
  }
}

/**
 * The manifest resolution, with its inputs handed in so a test can drive every
 * branch without a filesystem.
 *
 * Order is injected-then-nearby, and it matters: a bundle that also happens to
 * sit next to somebody else's `ork-build.json` — a version directory in the
 * ork home, say — must still report the build it was made as.
 */
export function resolveArtifactBuild(input: {
  injected?: string | null;
  /** Directories to search from, nearest first; each is walked up to the root. */
  from: readonly string[];
  readFile: (path: string) => string | null;
}): BuildManifest {
  const fromInjected = input.injected ? parseBuildManifest(input.injected) : null;
  if (fromInjected) return fromInjected;
  const seen = new Set<string>();
  for (const start of input.from) {
    for (const dir of ancestors(start)) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      const text = input.readFile(join(dir, BUILD_MANIFEST_FILE));
      const parsed = text === null ? null : parseBuildManifest(text);
      if (parsed) return parsed;
    }
  }
  return UNIDENTIFIED_BUILD;
}

const readIfPresent = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

/**
 * Where an unbundled artifact looks: beside the entry script it was started
 * as, then beside this module itself. The entry comes first because that is
 * the artifact — `packages/cli/dist/main.js` — while this module may be a
 * symlinked workspace copy under some other root.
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

let cached: BuildManifest | null = null;

/**
 * The manifest of the artifact this process is running, resolved once.
 *
 * Memoized because it is asked on every handshake and the answer cannot change
 * while the process lives: an artifact's identity is fixed the moment it is
 * built. `resetArtifactBuild` exists for the tests that need to observe the
 * resolution more than once, and for nothing else.
 */
export function artifactBuild(): BuildManifest {
  if (cached === null) {
    cached = resolveArtifactBuild({
      injected: injected(),
      from: searchRoots(),
      readFile: readIfPresent,
    });
  }
  return cached;
}

/** The build ID of this artifact — what a handshake compares. */
export function artifactBuildId(): string {
  return artifactBuild().id;
}

/** Drop the memo. Tests only. */
export function resetArtifactBuild(): void {
  cached = null;
}
