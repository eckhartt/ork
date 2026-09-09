import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORK_REPO_IDENTITY_UNSUPPORTED } from '@ork/core';
import {
  checkoutFrom,
  fingerprintFromStats,
  fingerprintOf,
  resolveCheckout,
  sameIncarnation,
} from '../src/repo/identity.js';

/**
 * What a repository is, and which checkout an invocation means.
 *
 * The two halves the daemon suite cannot reach from the socket: the selector
 * order, and a platform that cannot fingerprint a directory. The second is why
 * `fingerprintFromStats` is a pure function of the stats rather than a `stat`
 * call with a check in it — the refusal has to be assertable without a
 * platform that provokes it (specification `01M21RJYQP`, testing gate 13).
 */

const execFileP = promisify(execFile);
let box: string;

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-identity-')));
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe('which checkout an invocation means', () => {
  it('takes --repo, then ORK_REPO, then the working directory, in that order', () => {
    const env = { ORK_REPO: '/from/env' } as NodeJS.ProcessEnv;
    expect(checkoutFrom('/from/flag', env, '/from/cwd')).toBe('/from/flag');
    expect(checkoutFrom(undefined, env, '/from/cwd')).toBe('/from/env');
    expect(checkoutFrom(undefined, {}, '/from/cwd')).toBe('/from/cwd');
  });

  it('makes a relative selection absolute against the working directory', () => {
    expect(checkoutFrom('sub/dir', {}, '/from/cwd')).toBe('/from/cwd/sub/dir');
    expect(checkoutFrom(undefined, { ORK_REPO: '../up' }, '/from/cwd')).toBe('/from/up');
  });
});

describe('a repository is its canonical common directory', () => {
  it('collapses linked worktrees and symlink aliases onto one directory', async () => {
    const repo = join(box, 'repo');
    await mkdir(repo, { recursive: true });
    await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: repo },
    );
    const worktree = join(box, 'wt');
    await execFileP('git', ['worktree', 'add', '-q', worktree, '-b', 'side'], { cwd: repo });
    const alias = join(box, 'alias');
    await symlink(repo, alias);

    const fromRepo = await resolveCheckout(repo);
    const fromWorktree = await resolveCheckout(worktree);
    const fromAlias = await resolveCheckout(alias);

    expect(fromRepo.commonDir).toBe(join(repo, '.git'));
    expect(fromWorktree.commonDir).toBe(fromRepo.commonDir);
    expect(fromAlias.commonDir).toBe(fromRepo.commonDir);
    // The *checkout* is still the one that was asked about, and a linked
    // worktree has its own root — one repository, several places to stand.
    expect(fromWorktree.repoRoot).toBe(worktree);
    expect(fromAlias.repoRoot).toBe(repo);
  }, 60_000);
});

describe('the incarnation fingerprint', () => {
  it('is device, inode and high-resolution birth time, as text', () => {
    const fingerprint = fingerprintFromStats({ dev: 16777230n, ino: 42n, birthtimeNs: 1n });
    expect(fingerprint).toEqual({ device: '16777230', inode: '42', birth: '1' });
    // Text because they are identifiers, they exceed a double on some
    // filesystems, and nothing ever does arithmetic on them.
    expect(typeof fingerprint.inode).toBe('string');
  });

  it('refuses a platform that cannot supply the continuity fields', () => {
    // Absent, and zero — a filesystem that reports a birth time it does not
    // have is the case that would otherwise pass silently.
    for (const stats of [
      { dev: 1n, ino: 2n },
      { dev: 1n, ino: 2n, birthtimeNs: 0n },
    ]) {
      expect(() => fingerprintFromStats(stats)).toThrowError(
        expect.objectContaining({ code: ORK_REPO_IDENTITY_UNSUPPORTED }),
      );
    }
  });

  it('is null for a directory that is not there, and answers for one that is', async () => {
    expect(fingerprintOf(join(box, 'never-existed'))).toBeNull();
    const here = fingerprintOf(box);
    expect(here).not.toBeNull();
    expect(sameIncarnation(here!, here!)).toBe(true);
  });

  it('tells one directory from another at the same path', async () => {
    const path = join(box, 'swappable');
    await mkdir(path, { recursive: true });
    const before = fingerprintOf(path)!;
    await rm(path, { recursive: true, force: true });
    await mkdir(path, { recursive: true });
    const after = fingerprintOf(path)!;
    // Same path, different directory. Path equality sees nothing here, which
    // is the whole reason the fingerprint exists.
    expect(sameIncarnation(before, after)).toBe(false);
  });
});
