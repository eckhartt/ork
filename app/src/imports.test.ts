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
