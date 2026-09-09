#!/usr/bin/env bun
import { bunPreflight, staleOverrideNotice } from '@ork/core/preflight';

/**
 * The CLI's entry: a runtime gate, then the CLI. Everything the CLI is lives
 * in `cli.ts`, reached through the dynamic import at the bottom.
 *
 * The split is what makes the gate mean anything. This file is bundled into a
 * single `ork.mjs`, and ESM evaluates imports before the importing module's
 * body — so a check written as the CLI's first statement would run after the
 * store and its `node:` dependencies had already loaded, and the wrong runtime
 * would fail as a module-loader error instead of a sentence naming Bun.
 * `@ork/core/preflight` imports nothing, so it can be the one thing that runs
 * first.
 *
 * The shim on PATH gates the same thing one level up, because a Bun that is
 * not installed at all never reaches this file to be checked.
 */
const stale = staleOverrideNotice(process.env);
if (stale !== null) process.stderr.write(`${stale}\n`);

const guidance = bunPreflight(process.versions.bun);
if (guidance !== null) {
  process.stderr.write(`ork: ${guidance}\n`);
  process.exit(1);
}

await import('./cli.js');
