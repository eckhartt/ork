import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MIN_BUN, ORK_NO_BUN } from '@ork/core/preflight';

/**
 * The daemon's two entry points, run on a runtime they must refuse.
 *
 * These are real child processes on the built entries, because that is the
 * only place the property lives: the check has to happen before the module
 * graph under it is evaluated, and no in-process test can observe module
 * evaluation order. `fixtures/wrong-runtime.ts` takes Bun's version out of
 * `process.versions` before importing the entry, and prints a marker if
 * `@ork/core`'s store entry ever loads.
 */

const here = dirname(fileURLToPath(import.meta.url));
const HARNESS = join(here, '../../core/test/fixtures/wrong-runtime.ts');
const DAEMON_JS = join(here, '../dist/main.js');
const INIT_JS = join(here, '../dist/init.js');

/** Run `entry` with the runtime pretending to be `pretend` ('none' = not Bun). */
function onRuntime(entry: string, pretend: string, ...args: string[]) {
  const res = spawnSync(process.execPath, [HARNESS, entry, pretend, ...args], {
    encoding: 'utf8',
    // A directory that is not a repo: were the daemon to get as far as its
    // store, it would say ORK_NO_REPO, and that line is the tell.
    cwd: here,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe.each([
  ['the daemon', DAEMON_JS, 'daemon'],
  ['the initializer', INIT_JS, 'init'],
])('%s entry', (_name, entry, kind) => {
  it('refuses a runtime that is not Bun, before any store is imported', () => {
    const res = onRuntime(entry, 'none', '--repo', here, '--no-ui');
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('CORE_LOADED');
    expect(res.stdout).not.toContain('ORK_NO_REPO');
    const line = JSON.parse(res.stdout.split('\n').filter(Boolean)[0] as string);
    expect(line.ork).toBe(kind);
    expect(line.error.code).toBe(ORK_NO_BUN);
    expect(line.error.message).toContain(MIN_BUN);
    expect(res.stderr).toContain('bun.sh');
    expect(res.stderr).toContain('ORK_BUN');
  });

  it('refuses a Bun older than the minimum, with the version it found', () => {
    const res = onRuntime(entry, '1.4.1', '--repo', here, '--no-ui');
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('CORE_LOADED');
    expect(res.stdout).toContain(ORK_NO_BUN);
    expect(res.stdout).toContain('1.4.1');
  });

  it('loads the store on an acceptable Bun, which is what makes the above mean something', () => {
    // The control. Without it, "CORE_LOADED is absent" could just as well mean
    // the probe never worked.
    const res = onRuntime(entry, MIN_BUN, '--repo', here, '--no-ui');
    expect(res.stdout).toContain('CORE_LOADED');
    expect(res.stdout).not.toContain(ORK_NO_BUN);
  });
});
