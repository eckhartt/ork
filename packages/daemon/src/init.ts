#!/usr/bin/env node
import { OrkStore } from '@ork/core';
import { failureCode, repoRootFrom } from './entry.js';

/**
 * One-shot graph initializer. Spawned by the chassis when the daemon reports
 * ORK_NOT_INITIALIZED, or run by hand:
 *
 *   ork-init [--repo /path/to/repo]
 *
 * Same argument convention as the daemon entry. Prints exactly one JSON line
 * on stdout and exits to match:
 *
 *   {"ork":"init","ok":true}                                      → 0
 *   {"ork":"init","ok":false,"error":{"code":...,"message":...}}  → 1
 *
 * Idempotent because OrkStore.init is: an already-initialized repo is an ok.
 */
const repoRoot = repoRootFrom(process.argv.slice(2));

try {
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
