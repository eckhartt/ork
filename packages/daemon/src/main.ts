#!/usr/bin/env bun
import { ORK_NO_BUN, bunPreflight, staleOverrideNotice } from '@ork/core/preflight';

/**
 * The daemon entry, which is a runtime gate and nothing else. The daemon
 * itself is `serve.ts`, and it is reached through the dynamic import at the
 * bottom — after the gate passes, never before.
 *
 * Why the file is split at all: this is bundled to a single `main.mjs`, and
 * ESM runs a module's imports before its own body. A version check written as
 * the first statement of the daemon would run after the store, `node:fs`,
 * `bun:sqlite` and every contract module had already been evaluated, so the
 * wrong runtime would produce a loader stack trace rather than the one line
 * that tells the user what to install. `@ork/core/preflight` is a leaf with no
 * imports of its own, so nothing else can ride in with it.
 *
 * The failure keeps the entry's contract: exactly one JSON line on stdout,
 * which is what the chassis parses, carrying ORK_NO_BUN — the same code the
 * chassis raises when it cannot find a Bun to spawn at all — plus the prose on
 * stderr, which the chassis forwards to its log.
 */
const stale = staleOverrideNotice(process.env);
if (stale !== null) process.stderr.write(`${stale}\n`);

const guidance = bunPreflight(process.versions.bun);
if (guidance !== null) {
  process.stdout.write(
    JSON.stringify({ ork: 'daemon', error: { code: ORK_NO_BUN, message: guidance } }) + '\n',
  );
  process.stderr.write(`ork-daemon: ${guidance}\n`);
  process.exit(1);
}

await import('./serve.js');
