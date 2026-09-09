/**
 * The machine around the CLI: the ork home the shim resolves through, and the
 * two prerequisites (decision `01M1WGV04P`). Every one of these has to answer
 * rather than throw — `ork version` exists for the machine where something is
 * missing, so a helper that dies on a missing home is a helper that cannot
 * report one.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { homeVersusDaemon, orkHome, probeBun, probeGit, readHome } from '../src/home.js';

const BUILD = '0b3d8f1e-2c4a-4d6b-9f10-7a5c3e8d2b41';
const LABEL = 'aaa111@2026-09-07T00:00:00Z';
const MANIFEST = {
  id: BUILD,
  revision: 'aaa111',
  digest: 'd41d8cd9',
  builtAt: '2026-09-07T00:00:00Z',
  label: LABEL,
};

let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ork-home-'));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

/** The layout the app populates, built by hand. */
async function installedHome(name: string, build = BUILD): Promise<string> {
  const home = join(scratch, name);
  const version = join(home, 'versions', build.replace(/:/g, '-'));
  await mkdir(version, { recursive: true });
  await writeFile(
    join(version, 'ork-build.json'),
    `${JSON.stringify({ ...MANIFEST, id: build }, null, 2)}\n`,
  );
  await symlink(join('versions', build.replace(/:/g, '-')), join(home, 'current'));
  return home;
}

describe('where the home is', () => {
  it('honours ORK_HOME exactly as the shim does', () => {
    expect(orkHome({ ORK_HOME: '/elsewhere/ork' }, '/Users/nick')).toBe('/elsewhere/ork');
  });

  it('falls back to ~/.ork', () => {
    expect(orkHome({}, '/Users/nick')).toBe('/Users/nick/.ork');
  });

  it('treats an empty ORK_HOME as unset', () => {
    expect(orkHome({ ORK_HOME: '' }, '/Users/nick')).toBe('/Users/nick/.ork');
  });
});

describe('what is installed in it', () => {
  it('resolves current to a version directory and reads its manifest', async () => {
    const home = await installedHome('installed');
    const report = readHome(home);
    expect(report.path).toBe(home);
    expect(report.current).toContain('versions');
    expect(report.build).toBe(BUILD);
    // The whole document, not just the ID: `ork version` prints the label, and
    // a UUID with no label beside it tells a reader nothing.
    expect(report.manifest?.label).toBe(LABEL);
    expect(report.manifest?.revision).toBe('aaa111');
  });

  it('reports a home with nothing in it rather than throwing', () => {
    const report = readHome(join(scratch, 'never-launched'));
    expect(report.current).toBeNull();
    expect(report.build).toBeNull();
    expect(report.manifest).toBeNull();
  });

  it('reports a version with no manifest as a version with no build', async () => {
    const home = join(scratch, 'unstamped');
    const version = join(home, 'versions', 'x');
    await mkdir(version, { recursive: true });
    await symlink(join('versions', 'x'), join(home, 'current'));
    const report = readHome(home);
    expect(report.current).toContain('versions');
    expect(report.build).toBeNull();
    expect(report.manifest).toBeNull();
  });

  it('reports a manifest that names no build as no build at all', async () => {
    const home = join(scratch, 'idless');
    const version = join(home, 'versions', 'y');
    await mkdir(version, { recursive: true });
    await writeFile(join(version, 'ork-build.json'), '{"revision":"aaa111"}\n');
    await symlink(join('versions', 'y'), join(home, 'current'));
    expect(readHome(home).build).toBeNull();
  });
});

describe('the prerequisites', () => {
  it('names the Bun it is running on, which is the one the shim found', () => {
    const bun = probeBun();
    expect(bun.path).toBe(process.execPath);
    expect(bun.version).toBe(process.versions.bun);
  });

  it('reports Bun\'s own version, never the Node release Bun emulates', () => {
    const bun = probeBun();
    // The suite runs on Bun (`bun --bun vitest`), so this is not conditional:
    // process.versions.node is present and high enough to pass any Node-style
    // check, and reporting it here would tell the user their runtime is fine
    // when the CLI would not run on it.
    expect(process.versions.node).toBeTruthy();
    expect(bun.version).not.toBe(process.versions.node);
    expect(bun.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('names the git on this PATH and its number', () => {
    const git = probeGit();
    // The suite itself cannot run without git, so this is not conditional.
    const reported = execFileSync('git', ['--version'], { encoding: 'utf8' });
    expect(git.version).toBe(reported.match(/\d+\.\d+(\.\d+)?/)?.[0]);
    expect(git.path).toBeTruthy();
  });
});

describe('the installed build against the running daemon', () => {
  it('says nothing when they agree', () => {
    expect(homeVersusDaemon(BUILD, BUILD)).toBeNull();
  });

  it('says nothing when there is nothing to compare', () => {
    expect(homeVersusDaemon(null, BUILD)).toBeNull();
    expect(homeVersusDaemon(BUILD, null)).toBeNull();
  });

  it('names both builds and the fix when they differ', () => {
    const verdict = homeVersusDaemon(BUILD, 'bbb222@2026-08-27T12:47:00Z');
    expect(verdict).toContain(BUILD);
    expect(verdict).toContain('bbb222@2026-08-27T12:47:00Z');
    expect(verdict).toContain('relaunch');
  });
});
