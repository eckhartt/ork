/**
 * A daemon, reduced to the one thing this test is about: it holds the home
 * lock and a repository lock, starts one supervised Git child, and then waits
 * to be killed.
 *
 * A separate process because the fact under test is what survives a SIGKILL,
 * and a suite cannot SIGKILL itself. What this stands in for is an elected
 * daemon halfway through a commit: the locks are held on descriptors it owns,
 * a Git child holds duplicates of the same open file descriptions, and the
 * question is who still holds them once this process is gone.
 *
 *     bun blocked-git-parent.ts <home> <commonDir> <cwd> [git args…]
 *
 * Prints one JSON line — `{"ok":true,"pid":…}` — once the child has been
 * started, then never exits on its own.
 */
import { openSync } from 'node:fs';
import { artifactBuild, gitChildEnv, homeLockPath } from '@ork/core';
import { acquireRepoLock } from '../../src/repo/lock.js';
import { flockSymbol } from '../../src/repo/lock.js';
import { supervisedRunner, supervisionFor } from '../../src/repo/runner.js';

const [home, commonDir, cwd, ...args] = process.argv.slice(2);
if (home === undefined || commonDir === undefined || cwd === undefined) {
  process.stderr.write('usage: blocked-git-parent <home> <commonDir> <cwd> [git args…]\n');
  process.exit(2);
}

// The home lock, taken the way the native host takes it: on a descriptor this
// process keeps, on a file that is never truncated and never unlinked.
const homeLockFd = openSync(homeLockPath(home), 'a', 0o600);
const LOCK_EX = 2;
const LOCK_NB = 4;
if (flockSymbol()(homeLockFd, LOCK_EX | LOCK_NB) !== 0) {
  process.stderr.write(`another process holds ${homeLockPath(home)}\n`);
  process.exit(1);
}

const repoLock = acquireRepoLock(commonDir);
const supervision = supervisionFor({
  homeLockFd,
  build: artifactBuild().id,
  onHostLost: (reason) => process.stderr.write(`host lost: ${reason}\n`),
});
const runner = supervisedRunner(supervision, repoLock.fd);

// Deliberately not awaited: the child blocks until the test lets it go, and
// this process must be alive and killable while it does.
void runner.spawn({ cwd, args, env: gitChildEnv() }).catch(() => {});

process.stdout.write(`${JSON.stringify({ ok: true, pid: process.pid })}\n`);
// Nothing here ever resolves. The test kills this process.
await new Promise(() => {});
