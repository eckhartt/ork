import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The app names no status.
 *
 * Statuses became per-type vocabulary declared in the repo's `config.yml`, and
 * the way this app got that wrong before was not subtle: four words were
 * written into a picker, a swatch table, a facet list and a dimming test, in
 * four files, and renaming one in config changed nothing anywhere. Every one of
 * those now reads the live config — but nothing about the shape of the code
 * stops the next person adding a fifth copy, and a test that only checked the
 * helpers would never see it.
 *
 * So this scans the source for the words themselves, in code — comments are
 * stripped first, because explaining the taxonomy is the opposite of the
 * problem.
 *
 * The list is the seed vocabulary minus every word that also means something
 * else here. The four category words (`todo`, `active`, `done`, `dropped`) are
 * deliberately absent: they are the closed set of categories, which code *may*
 * name — that is the whole point of the two layers. So are `archived` (a flag,
 * and a label for one), `draft` (the editor's unsaved text) and `closed` (a
 * socket). What is left is unambiguous: a quoted `'ruled'` or `'idea'` in this
 * app is a status word somebody wrote down.
 *
 * Excluded: tests, and `canvas/fixture.ts`, which stands in for the repo's
 * config and has to spell the vocabulary out.
 */

const SRC = resolve(fileURLToPath(new URL('.', import.meta.url)));
const SELF = fileURLToPath(import.meta.url);

/** Status names no code in this app has any business writing down. */
const NAMES = [
  'idea',
  'planned',
  'living',
  'filed',
  'retired',
  'proposed',
  'deciding',
  'ruled',
  'moot',
];

/** The name as a string literal — `'filed'`, `"filed"`, or a template. */
const QUOTED = new RegExp(`(['"\`])(${NAMES.join('|')})\\1`);

const EXEMPT = new Set([resolve(SRC, 'canvas/fixture.ts')]);

/** Comments out, so prose about the taxonomy is free and code is not. */
const codeOnly = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[^\n]*?\/\/.*$/gm, (line) =>
    // A `//` inside a string is not a comment; the only ones in this app are
    // URLs, and dropping the rest of such a line would hide code after it.
    /['"`].*\/\//.test(line) ? line : line.replace(/\/\/.*$/, ''),
  );

const sourceFiles = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
  .map((path) => join(SRC, path))
  .filter((path) => path !== SELF && !EXEMPT.has(path));

describe('app source', () => {
  it('writes down no status name — they all come from the live config', () => {
    const offences = sourceFiles.flatMap((file) =>
      codeOnly(readFileSync(file, 'utf8'))
        .split('\n')
        .filter((line) => QUOTED.test(line))
        .map((line) => `${relative(SRC, file)}: ${line.trim()}`),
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
    "const STATUSES = ['idea', 'active', 'done', 'archived'];",
    "if (node.fm.status === 'ruled') return true;",
    'const label = `${type} is ${"filed"}`;',
    "const STATUSES: string[] = ['proposed', 'deciding'];",
  ])('catches %s', (line) => {
    expect(QUOTED.test(line)).toBe(true);
  });

  it.each([
    // Categories are core's closed set, and naming one is how code is supposed
    // to branch — the layer that exists so the names above can move freely.
    "const CATEGORY_ORDER = ['active', 'todo', 'done', 'dropped'];",
    'if (node.derived.category === undefined) return null;',
    // The flag, which is a field rather than a word — and its label, which is
    // the one place the word `archived` still belongs on screen.
    'const archived = snap.derived.archived;',
    '{archived && <span title="archived">📦</span>}',
    // The editor's unsaved text and a socket, neither of which is a status.
    "discardDraft(node.fm.id, 'draft');",
    "if (socket.state === 'closed') return;",
  ])('allows %s', (line) => {
    expect(QUOTED.test(line)).toBe(false);
  });
});
