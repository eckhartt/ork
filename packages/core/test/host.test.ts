import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  HOST_LAYOUTS,
  SERVICE_HOST_BIN,
  noServiceHostMessage,
  resolveServiceHost,
  serviceHostPath,
} from '../src/host.js';
import { artifactBuild } from '../src/artifact.js';

/**
 * Finding the native service host.
 *
 * The rule under test is one line long and is the whole point: the host is
 * located through *this artifact's own build manifest*, inside the artifact set
 * that manifest identifies, and never by searching PATH (specification
 * `01M21RJYQP`, decision 2). A host found on PATH could belong to any build,
 * and a host of one build electing an owner that launches a daemon of another
 * is exactly the drift the build ID exists to make impossible.
 */

const BUILD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const manifest = (id: string) => JSON.stringify({ id, revision: 'r', digest: 'd', builtAt: '', label: 'l' });

/** A fake filesystem: which paths hold a manifest, and which are executable. */
function fs(files: Record<string, string>, executables: readonly string[]) {
  return {
    readFile: (path: string) => files[path] ?? null,
    isExecutable: (path: string) => executables.includes(path),
  };
}

describe('resolving the host in an artifact set', () => {
  it('finds it beside the manifest of the build doing the asking — the installed layout', () => {
    const set = '/Users/x/.ork/versions/abc';
    const host = join(set, 'host', SERVICE_HOST_BIN);
    const found = resolveServiceHost({
      buildId: BUILD,
      from: [join(set, 'cli')],
      ...fs({ [join(set, 'ork-build.json')]: manifest(BUILD) }, [host]),
    });
    expect(found).toBe(host);
  });

  it('finds it in a bundle, from the daemon entry beside it', () => {
    const set = '/Applications/ork.app/Contents/Resources/resources';
    const host = join(set, 'host', SERVICE_HOST_BIN);
    expect(
      resolveServiceHost({
        buildId: BUILD,
        from: [join(set, 'daemon')],
        ...fs({ [join(set, 'ork-build.json')]: manifest(BUILD) }, [host]),
      }),
    ).toBe(host);
  });

  it('finds cargo\'s output in a checkout, where there is no packaged host directory', () => {
    const root = '/src/ork';
    const host = join(root, 'app/src-tauri/target/release', SERVICE_HOST_BIN);
    expect(
      resolveServiceHost({
        buildId: BUILD,
        from: [join(root, 'packages/cli/dist')],
        ...fs({ [join(root, 'ork-build.json')]: manifest(BUILD) }, [host]),
      }),
    ).toBe(host);
  });

  it('walks past a manifest naming another build rather than accepting it', () => {
    // Two version directories under one home: walking up from `abc/cli` must
    // not stop at a sibling's manifest, and must not hand back a host from
    // somebody else's build.
    const mine = '/Users/x/.ork/versions/abc';
    const theirs = '/Users/x/.ork/versions/def';
    const found = resolveServiceHost({
      buildId: BUILD,
      from: [join(mine, 'cli')],
      ...fs(
        {
          [join(theirs, 'ork-build.json')]: manifest('another-build'),
          [join(mine, 'ork-build.json')]: manifest(BUILD),
        },
        [join(theirs, 'host', SERVICE_HOST_BIN), join(mine, 'host', SERVICE_HOST_BIN)],
      ),
    });
    expect(found).toBe(join(mine, 'host', SERVICE_HOST_BIN));
  });

  it('keeps walking when its own set carries no host, so a checkout above a bundle still answers', () => {
    // `resources/` under a checkout has this build's manifest and, before the
    // bundler has run, no host in it. The checkout's root manifest is the same
    // build and does have cargo's output.
    const root = '/src/ork';
    const resources = join(root, 'app/src-tauri/resources');
    const host = join(root, 'app/src-tauri/target/debug', SERVICE_HOST_BIN);
    expect(
      resolveServiceHost({
        buildId: BUILD,
        from: [join(resources, 'cli')],
        ...fs(
          {
            [join(resources, 'ork-build.json')]: manifest(BUILD),
            [join(root, 'ork-build.json')]: manifest(BUILD),
          },
          [host],
        ),
      }),
    ).toBe(host);
  });

  it('answers null when there is no host to run, rather than a path that is not one', () => {
    const set = '/Users/x/.ork/versions/abc';
    expect(
      resolveServiceHost({
        buildId: BUILD,
        from: [join(set, 'cli')],
        ...fs({ [join(set, 'ork-build.json')]: manifest(BUILD) }, []),
      }),
    ).toBeNull();
    // And when nothing up the tree is an artifact set at all.
    expect(
      resolveServiceHost({ buildId: BUILD, from: ['/nowhere/at/all'], ...fs({}, []) }),
    ).toBeNull();
  });

  it('offers the packaged layout before a development one', () => {
    // A set that somehow has both: the artifact that shipped wins.
    expect(HOST_LAYOUTS[0]).toBe(join('host', SERVICE_HOST_BIN));
  });
});

describe('the rule itself', () => {
  /**
   * Held as a property of the source, not as a habit. PATH, `which`, `env` and
   * `spawn` are all absent from this module by design: it computes a path from
   * a manifest and asks the filesystem whether that path is executable, and
   * that is the whole of its authority.
   */
  it('reads no search path and no environment variable, anywhere in the module', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../src/host.ts'),
      'utf8',
    );
    // Comments stripped: the module documents the rule at length, and prose
    // naming PATH is the opposite of code reading it.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    for (const forbidden of ['process.env', 'PATH', 'delimiter', 'which', 'execPath', 'spawn']) {
      expect(code, `host.ts must not reach for ${forbidden}`).not.toContain(forbidden);
    }
    // The stripping did not simply erase everything.
    expect(code).toContain('resolveServiceHost');
  });

  it('is what serviceHostPath does too, in this very suite', () => {
    // The suite runs inside a real artifact set — the checkout, whose root
    // manifest `vitest.config.ts` ensures — so this either finds cargo's own
    // output or answers null, and in neither case has it consulted a PATH.
    const found = serviceHostPath();
    if (found !== null) {
      expect(found.endsWith(SERVICE_HOST_BIN)).toBe(true);
      expect(HOST_LAYOUTS.some((layout) => found.endsWith(layout))).toBe(true);
    }
    expect(artifactBuild().id).toBeTruthy();
  });

  it('says what to do about a build that ships no host', () => {
    const message = noServiceHostMessage('some-build');
    expect(message).toContain('some-build');
    expect(message).toContain('bundle-resources');
  });
});
