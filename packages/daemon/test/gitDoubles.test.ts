import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Test-double `git` scripts find the verb past the runner's `-c` pairs.
 *
 * The supervised runner prepends `-c maintenance.autoDetach=false -c
 * gc.autoDetach=false` to every Git child (survivor ruling `01M433BGE8` §2).
 * A double that dispatched on `$1` would see `-c`, skip its blocking branch
 * and run the real Git — and a fence test built on it would then pass or fail
 * for the wrong reason. The packaged smoke (`scripts/smoke-resources.mjs`)
 * runs only on macOS, so its doubles are held here, on every platform: by
 * source, and by running its verb parser under the runner's real argv shape.
 */

const ROOT = join(import.meta.dirname, '..', '..', '..');
const SMOKE = join(ROOT, 'scripts', 'smoke-resources.mjs');

/** Every file that writes a `#!/bin/sh` test double. */
function doubleSources(): Array<{ file: string; text: string }> {
  const files = [SMOKE];
  for (const pkg of ['core', 'cli', 'daemon']) {
    const dir = join(ROOT, 'packages', pkg, 'test');
    for (const name of readdirSync(dir)) if (name.endsWith('.ts')) files.push(join(dir, name));
  }
  return files
    .map((file) => ({ file, text: readFileSync(file, 'utf8') }))
    .filter(({ text }) => text.includes('#!/bin/sh'));
}

describe('test-double gits see the verb the runner passes', () => {
  it('no double dispatches on $1', () => {
    for (const { file, text } of doubleSources()) {
      expect(text, `${file} branches on "$1"; use the verb past the -c pairs`).not.toMatch(
        /\[ "\$1" = /,
      );
    }
  });

  it("the smoke's verb parser finds the verb behind the runner's options, and leaves the arguments alone", () => {
    const source = readFileSync(SMOKE, 'utf8');
    const block = /const GIT_VERB_SH = \[([\s\S]*?)\n\];/.exec(source);
    expect(block, 'GIT_VERB_SH is defined in the smoke').not.toBeNull();
    // The array's string literals, as the smoke writes them into the script.
    const lines = [...block![1]!.matchAll(/^\s*'(.*)',$/gm)].map((m) => m[1]!.replace(/\\'/g, "'"));
    expect(lines.length).toBeGreaterThan(0);
    const script = [...lines, 'printf "%s|%s\\n" "$verb" "$*"'].join('\n');
    const run = (...args: string[]) =>
      spawnSync('/bin/sh', ['-c', script, 'git', ...args], { encoding: 'utf8' }).stdout.trim();

    const runner = ['-c', 'maintenance.autoDetach=false', '-c', 'gc.autoDetach=false'];
    expect(run(...runner, 'status')).toBe(`status|${[...runner, 'status'].join(' ')}`);
    expect(run(...runner, '-c', 'core.hooksPath=/dev/null', 'push', '--quiet', 'origin', 'x')).toMatch(/^push\|/);
    // Without the runner (a direct spawn), the first argument is still the verb.
    expect(run('status', '--porcelain')).toBe('status|status --porcelain');
  });
});
