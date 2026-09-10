import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILD_MANIFEST_FILE, ancestors, artifactBuild, resolveArtifactBuild } from '../src/artifact.js';
import { isIdentifiedBuild } from '../src/build.js';

/**
 * Which build an artifact reports itself as — and, more to the point, which
 * things cannot make it report another.
 *
 * The rule from the specification (`01M21RJYQP`, decision 4): "Both installed
 * and development launches use their own artifact manifest rather than
 * accepting an environment override as proof of identity." The old stamp was
 * `process.env.ORK_BUILD || 'dev'`, so identity was a property of the
 * environment — and the environment is exactly what two installations on one
 * machine have in common.
 */

const INJECTED = '11111111-2222-4333-8444-555555555555';
const ON_DISK = '0b3d8f1e-2c4a-4d6b-9f10-7a5c3e8d2b41';

const manifest = (id: string) =>
  JSON.stringify({ id, revision: 'r', digest: 'd', builtAt: 't', label: `l-${id}` });

/** A fake filesystem: only the paths named here exist. */
const files = (map: Record<string, string>) => (path: string) => map[path] ?? null;

describe('where an artifact gets its identity', () => {
  it('prefers the manifest injected into the bundle', () => {
    // A bundle sitting inside `~/.ork/versions/<id>/` is next to somebody
    // else's manifest by construction. It must still be what it was built as.
    const build = resolveArtifactBuild({
      injected: manifest(INJECTED),
      from: ['/home/versions/other/cli'],
      readFile: files({ [`/home/versions/other/${BUILD_MANIFEST_FILE}`]: manifest(ON_DISK) }),
    });
    expect(build.id).toBe(INJECTED);
  });

  it('walks up from the entry to the nearest manifest when nothing was injected', () => {
    // The unbundled case: `packages/cli/dist/main.js` run out of a checkout,
    // finding the manifest development orchestration wrote at the root.
    const build = resolveArtifactBuild({
      from: ['/repo/packages/cli/dist'],
      readFile: files({ [`/repo/${BUILD_MANIFEST_FILE}`]: manifest(ON_DISK) }),
    });
    expect(build.id).toBe(ON_DISK);
    expect(build.label).toBe(`l-${ON_DISK}`);
  });

  it('takes the nearest manifest, not the highest', () => {
    const build = resolveArtifactBuild({
      from: ['/repo/packages/cli/dist'],
      readFile: files({
        [`/repo/packages/cli/${BUILD_MANIFEST_FILE}`]: manifest(INJECTED),
        [`/repo/${BUILD_MANIFEST_FILE}`]: manifest(ON_DISK),
      }),
    });
    expect(build.id).toBe(INJECTED);
  });

  it('reports the unidentified build when there is no manifest anywhere', () => {
    const build = resolveArtifactBuild({ from: ['/nowhere/at/all'], readFile: () => null });
    expect(build.id).toBe('unknown');
    expect(isIdentifiedBuild(build.id)).toBe(false);
  });

  it('ignores a manifest document that names no build', () => {
    const build = resolveArtifactBuild({
      from: ['/repo/dist'],
      readFile: files({
        [`/repo/dist/${BUILD_MANIFEST_FILE}`]: '{"revision":"r"}',
        [`/repo/${BUILD_MANIFEST_FILE}`]: manifest(ON_DISK),
      }),
    });
    expect(build.id).toBe(ON_DISK);
  });

  it('walks every directory up to the root, once', () => {
    expect(ancestors('/a/b/c')).toEqual(['/a/b/c', '/a/b', '/a', '/']);
    expect(ancestors('/')).toEqual(['/']);
  });
});

/**
 * The rule, stated as a test rather than a habit. Two halves: no build module
 * reads the environment at all, and setting the old variable to something else
 * changes nothing about what this process reports.
 */
describe('an environment override cannot substitute for the manifest', () => {
  it('leaves the reported build untouched when ORK_BUILD names another', () => {
    const before = artifactBuild();
    expect(isIdentifiedBuild(before.id)).toBe(true);
    const saved = process.env.ORK_BUILD;
    const savedId = process.env.ORK_BUILD_ID;
    try {
      process.env.ORK_BUILD = 'forged-by-the-environment';
      process.env.ORK_BUILD_ID = 'forged-by-the-environment';
      // Memoized or not, the answer is the artifact's: a fresh resolution over
      // the real filesystem, with the environment polluted, finds the same one.
      expect(artifactBuild().id).toBe(before.id);
      const fresh = resolveArtifactBuild({
        from: [import.meta.dirname],
        readFile: (path) => {
          try {
            return readFileSync(path, 'utf8');
          } catch {
            return null;
          }
        },
      });
      expect(fresh.id).toBe(before.id);
      expect(fresh.id).not.toBe('forged-by-the-environment');
    } finally {
      if (saved === undefined) delete process.env.ORK_BUILD;
      else process.env.ORK_BUILD = saved;
      if (savedId === undefined) delete process.env.ORK_BUILD_ID;
      else process.env.ORK_BUILD_ID = savedId;
    }
  });

  it('reads no environment variable in either build module', () => {
    // Structural, and deliberately blunt: the failure this prevents is a
    // future `process.env.ORK_BUILD ??` reintroduced as a "convenience".
    for (const module of ['build.ts', 'artifact.ts']) {
      const source = readFileSync(join(import.meta.dirname, '..', 'src', module), 'utf8');
      const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(code, module).not.toMatch(/process\s*\.\s*env/);
    }
  });

  it('resolves this suite to a real build, so development is never `dev`', () => {
    // The suites run out of a checkout, which is a development launch — and a
    // development launch that named `dev` would be refused at every handshake.
    const build = artifactBuild();
    expect(isIdentifiedBuild(build.id)).toBe(true);
    expect(build.digest).toMatch(/^[0-9a-f]{64}$/);
  });
});
