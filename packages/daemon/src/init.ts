#!/usr/bin/env bun
import { ORK_NO_BUN, bunPreflight, staleOverrideNotice } from '@ork/core/preflight';

/**
 * The one-shot initializer's entry: the same runtime gate the daemon entry is,
 * for the same reason (see `main.ts`). The initializer itself is
 * `initialize.ts`, dynamically imported once the gate passes so that no store
 * module is evaluated on a runtime that cannot run it.
 *
 * The failure keeps this entry's own contract: one JSON line on stdout, the
 * `ok:false` shape the chassis already classifies, and exit 1.
 */
const stale = staleOverrideNotice(process.env);
if (stale !== null) process.stderr.write(`${stale}\n`);

const guidance = bunPreflight(process.versions.bun);
if (guidance !== null) {
  process.stdout.write(
    JSON.stringify({ ork: 'init', ok: false, error: { code: ORK_NO_BUN, message: guidance } }) +
      '\n',
  );
  process.stderr.write(`ork-init: ${guidance}\n`);
  process.exit(1);
}

await import('./initialize.js');
