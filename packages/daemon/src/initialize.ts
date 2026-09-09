import { git, gitOk, OrkStore } from '@ork/core';
import { failureCode, repoRootFrom } from './entry.js';

/**
 * The one-shot graph initializer proper. Reached only through `init.ts`, which
 * gates the runtime before any of this module's imports are evaluated.
 *
 * Spawned by the chassis when the daemon reports
 * ORK_NOT_INITIALIZED, or run by hand:
 *
 *   ork-init [--repo /path/to/repo] [--create-repo]
 *
 * Same argument convention as the daemon entry. Prints exactly one JSON line
 * on stdout and exits to match:
 *
 *   {"ork":"init","ok":true}                                      → 0
 *   {"ork":"init","ok":false,"error":{"code":...,"message":...}}  → 1
 *
 * Idempotent because OrkStore.init is: an already-initialized repo is an ok.
 *
 * `--create-repo` is the other half of "I picked a plain folder": run `git
 * init` first, then the same graph creation. It is explicit because the two
 * acts are one confirmation the user gave — inferring it from an ORK_NO_REPO
 * would make every failed open a repository somebody did not ask for. Without
 * the flag a plain directory still refuses with that code, unchanged.
 */
const args = process.argv.slice(2);
const repoRoot = repoRootFrom(args);
const createRepo = args.includes('--create-repo');

try {
  // Only where there is no repository to be inside: run in a subdirectory of
  // one, `git init` would nest a second repo under it, and the graph the user
  // asked for belongs on the repo they are already in.
  if (createRepo && !(await gitOk(repoRoot, 'rev-parse', '--show-toplevel'))) {
    await git(repoRoot, 'init');
  }
  await OrkStore.init(repoRoot);
  process.stdout.write(JSON.stringify({ ork: 'init', ok: true }) + '\n');
  process.exit(0);
} catch (err) {
  const message = (err as Error).message;
  process.stdout.write(
    JSON.stringify({ ork: 'init', ok: false, error: { code: failureCode(err), message } }) + '\n',
  );
  process.stderr.write(`ork-init: ${message}\n`);
  process.exit(1);
}
