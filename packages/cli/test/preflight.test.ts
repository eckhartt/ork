import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUN_OVERRIDE, MIN_BUN, STALE_OVERRIDE } from '@ork/core/preflight';

/**
 * The CLI entry on a runtime it must refuse. Same shape as the daemon's
 * (packages/daemon/test/preflight.test.ts): a real child process on the built
 * entry, with `fixtures/wrong-runtime.ts` removing Bun from
 * `process.versions` and reporting whether the store ever loaded.
 */

const here = dirname(fileURLToPath(import.meta.url));
const HARNESS = join(here, '../../core/test/fixtures/wrong-runtime.ts');
const CLI_JS = join(here, '../dist/main.js');

function onRuntime(pretend: string, env: Record<string, string> = {}, ...args: string[]) {
  const res = spawnSync(process.execPath, [HARNESS, CLI_JS, pretend, ...args], {
    encoding: 'utf8',
    cwd: here,
    env: { ...process.env, ...env },
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('the CLI entry', () => {
  it('refuses a runtime that is not Bun, before any store is imported', () => {
    const res = onRuntime('none', {}, '--help');
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('CORE_LOADED');
    expect(res.stdout).not.toMatch(/^Usage:/m);
    expect(res.stderr).toContain(MIN_BUN);
    expect(res.stderr).toContain('bun.sh');
    expect(res.stderr).toContain(BUN_OVERRIDE);
  });

  it('refuses a Bun older than the minimum, naming what it found', () => {
    const res = onRuntime('1.4.1', {}, '--help');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('1.4.1');
    expect(res.stdout).not.toContain('CORE_LOADED');
  });

  it('runs the CLI on an acceptable Bun', () => {
    const res = onRuntime(MIN_BUN, {}, '--help');
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^Usage:/m);
    expect(res.stdout).toContain('CORE_LOADED');
  });

  it('ignores a stale ORK_NODE and says so, naming ORK_BUN', () => {
    const res = onRuntime(MIN_BUN, { [STALE_OVERRIDE]: '/usr/local/bin/node' }, '--help');
    expect(res.status).toBe(0);
    expect(res.stderr).toContain(STALE_OVERRIDE);
    expect(res.stderr).toContain(BUN_OVERRIDE);
    expect(res.stderr).toContain('ignored');
  });
});
