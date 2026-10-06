import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * `@ork/core`'s root entry re-exports the store, which reaches for `node:fs`
 * and `node:child_process`. One runtime import of it from here puts the whole
 * data plane in the browser bundle, and the way you find out is a `vite build`
 * failing on `"promisify" is not exported by "__vite-browser-external"` —
 * green tests, green tsc, broken app.
 *
 * `@ork/core/types` exists so nothing here needs the root entry. This makes
 * that a rule rather than a habit.
 *
 * It bans type-only imports too, which are harmless to the bundle: one rule
 * with no exceptions beats a rule whose safety depends on the reader knowing
 * why `import type` is different. vite.config.ts guards the other side — the
 * runtime imports that actually break the build — at resolve time.
 */

const SRC = resolve(fileURLToPath(new URL('.', import.meta.url)));

/** Excluded below: this file quotes the pattern it is looking for. */
const SELF = fileURLToPath(import.meta.url);

/** The package root, as opposed to any of its subpaths. */
const ROOT_ENTRY = /(?:\bfrom|\bimport)\s*\(?\s*['"]@ork\/core['"]/;

const offendingLines = (source: string): string[] =>
  source.split('\n').filter((line) => ROOT_ENTRY.test(line));

const sourceFiles = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((path) => /\.tsx?$/.test(path))
  .map((path) => join(SRC, path))
  .filter((path) => path !== SELF);

describe('app source', () => {
  it('imports core through the ./types subpath, never the root entry', () => {
    const offences = sourceFiles.flatMap((file) =>
      offendingLines(readFileSync(file, 'utf8')).map(
        (line) => `${relative(SRC, file)}: ${line.trim()}  →  import from '@ork/core/types'`,
      ),
    );
    expect(offences).toEqual([]);
  });

  it('has source files to check', () => {
    // A glob that quietly matched nothing would make the rule above vacuous.
    expect(sourceFiles.length).toBeGreaterThan(20);
  });
});

describe('the rule itself', () => {
  it.each([
    "import type { NodeStatus } from '@ork/core';",
    "import { NODE_STATUSES } from '@ork/core';",
    "export type { GraphSnapshot } from '@ork/core';",
    "const core = await import('@ork/core');",
  ])('catches %s', (line) => {
    expect(offendingLines(line)).toHaveLength(1);
  });

  it.each([
    "import { NODE_STATUSES } from '@ork/core/types';",
    "import type { NodeStatus } from '@ork/core/types';",
  ])('allows %s', (line) => {
    expect(offendingLines(line)).toEqual([]);
  });
});

/**
 * The app suite runs on Node (`runtime.test.ts`), and these core entries bind
 * Bun: the file store's advisory lock reaches libc's `flock` through
 * `bun:ffi`. A runtime import of one from app source or tests fails to load
 * under Node — green under `bun --bun vitest`, broken where the suite is
 * meant to run. Type-only imports are erased and stay allowed.
 */
const BUN_BOUND = /(?:\bfrom|\bimport)\s*\(?\s*['"]@ork\/core\/(?:client-persistence|supervised|managed-state)['"]/;
const TYPE_ONLY = /^\s*(?:import|export)\s+type\b/;

const bunBoundLines = (source: string): string[] =>
  source.split('\n').filter((line) => BUN_BOUND.test(line) && !TYPE_ONLY.test(line));

describe('app source and tests load on Node', () => {
  it('never import a Bun-bound core entry at runtime', () => {
    const offences = sourceFiles.flatMap((file) =>
      bunBoundLines(readFileSync(file, 'utf8')).map((line) => `${relative(SRC, file)}: ${line.trim()}`),
    );
    expect(offences).toEqual([]);
  });

  it.each([
    "import { DraftSaver } from '@ork/core/client-persistence';",
    "export { openClientPersistence } from '@ork/core/client-persistence';",
    "const store = await import('@ork/core/client-persistence');",
    "import { withHostLock } from '@ork/core/supervised';",
  ])('catches %s', (line) => {
    expect(bunBoundLines(line)).toHaveLength(1);
  });

  it.each([
    "import type { DraftTransport } from '@ork/core/client-persistence';",
    "import { canonicalBody } from '@ork/core/types';",
  ])('allows %s', (line) => {
    expect(bunBoundLines(line)).toEqual([]);
  });
});
