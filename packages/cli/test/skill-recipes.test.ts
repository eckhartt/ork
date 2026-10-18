import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG_YML, parseConfig } from '@ork/core';
import {
  renderImplementSkill,
  renderInterviewSkill,
  renderSkill,
  renderSpecSkill,
  renderTicketsSkill,
  renderWayfinderSkill,
} from '../src/skill.js';
import { renderMcpSkills } from '../src/skillMcp.js';

/**
 * No shipped recipe teaches the metadata claim any more (`01M21W853G`).
 *
 * Testing gate 13 asks for it directly — "every shipped skill recipe free of
 * the metadata claim idiom" — and decision 9's readiness rule turns it into a
 * release condition: "a build whose recipes still teach the metadata claim ...
 * is not a cutover candidate."
 *
 * It is a text scan, deliberately, and it covers both halves of the same
 * artifact: the **generator**, which is where a recipe is actually written,
 * and the **checked-in copies** under `.claude/skills`, which are what an
 * agent in this repository actually reads. `cli.test.ts` already proves the
 * two agree byte for byte where a live taxonomy exists; this holds for both
 * even in a bare checkout with no data branch, because a recipe that teaches
 * an idiom the store now refuses would send every worker into a failing
 * command with no way to recover.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const SKILLS = join(REPO_ROOT, '.claude', 'skills');

/**
 * The idiom, in the shapes a recipe could write it.
 *
 * `claimed=` covers `ork meta <ref> claimed=<name>` and its release half, and
 * `--meta claimed=`; the second pattern catches an `ork meta` line that
 * touches either protected field however it spells the value.
 */
const FORBIDDEN: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /claimed\s*=/, why: 'the metadata claim idiom (`claimed=`)' },
  { pattern: /claimToken\s*=/, why: 'a metadata write of the claim token' },
  { pattern: /ork meta [^\n]*\bclaim/i, why: 'an `ork meta` line touching a claim field' },
];

/** Every markdown file under `.claude/skills`, recursively. */
async function shippedRecipes(): Promise<Array<{ file: string; text: string }>> {
  const found: Array<{ file: string; text: string }> = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(path, name);
      else if (entry.name.endsWith('.md')) found.push({ file: name, text: await readFile(path, 'utf8') });
    }
  };
  await walk(SKILLS, '');
  return found;
}

/**
 * Every generated recipe, rendered from the seed taxonomy.
 *
 * The seed rather than the live config on purpose: this must hold for the
 * skills a *fresh* repository gets, which is the set a new installation
 * teaches its agents from.
 */
function generatedRecipes(): Array<{ file: string; text: string }> {
  const config = parseConfig(DEFAULT_CONFIG_YML);
  const rendered: Record<string, string | null> = {
    ork: renderSkill(config),
    'ork-wayfinder': renderWayfinderSkill(config),
    'ork-interview': renderInterviewSkill(config),
    'ork-spec': renderSpecSkill(config),
    'ork-tickets': renderTicketsSkill(config),
    'ork-implement': renderImplementSkill(config),
    // The MCP flavour is a recipe an agent reads too, and the same idioms
    // would send it into the same refusals.
    ...Object.fromEntries(Object.entries(renderMcpSkills(config)).map(([name, text]) => [`mcp/${name}`, text])),
  };
  return Object.entries(rendered)
    .filter(([, text]) => text !== null)
    .map(([file, text]) => ({ file, text: text as string }));
}

describe('no shipped recipe teaches the metadata claim', () => {
  it('finds the idiom in none of the checked-in skills', async () => {
    const recipes = await shippedRecipes();
    // A guard on the guard: an empty scan would pass vacuously.
    expect(recipes.length).toBeGreaterThan(5);
    for (const { file, text } of recipes) {
      for (const { pattern, why } of FORBIDDEN) {
        expect(pattern.test(text), `${file} teaches ${why}`).toBe(false);
      }
    }
  });

  it('finds the idiom in none of the generated skills either', () => {
    for (const { file, text } of generatedRecipes()) {
      for (const { pattern, why } of FORBIDDEN) {
        expect(pattern.test(text), `the generated ${file} teaches ${why}`).toBe(false);
      }
    }
  });

  it('would notice: the patterns match the idiom they replaced', () => {
    // The idiom as every one of these recipes used to spell it. If this stops
    // matching, the two tests above have stopped meaning anything.
    for (const idiom of [
      'ork meta <ticket> claimed=<your name>',
      'ork meta <ticket> claimed=          # the empty value deletes the key',
      "ork create feature 'x' --meta claimed=warboss",
    ]) {
      expect(FORBIDDEN.some(({ pattern }) => pattern.test(idiom)), idiom).toBe(true);
    }
  });
});

/**
 * No shipped recipe teaches an unconditional body write (`01M21W85DD`).
 *
 * Testing gate 13 again, and the same release condition: "a build whose
 * recipes still teach the metadata claim **or an unconditional body write** is
 * not a cutover candidate." A recipe that taught `ork body <ref> --stdin`
 * would send every worker into an `ORK_PRECONDITION_REQUIRED` with no idea
 * what to do about it — and, worse, would be teaching the exact overwrite the
 * precondition exists to prevent, in the one place an agent looks to learn.
 *
 * Line-oriented, because a command is a line: a write that names no version on
 * its own line is an unconditional write however much prose surrounds it.
 */
const UNCONDITIONAL_BODY_WRITE = /\bork body\b[^\n]*?(?:--stdin|--file|--text)[^\n]*/;
const isUnconditional = (line: string): boolean =>
  UNCONDITIONAL_BODY_WRITE.test(line) && !line.includes('--expect-body-version');

const offendingLines = (text: string): string[] =>
  text.split('\n').filter(isUnconditional);

describe('no shipped recipe teaches an unconditional body write', () => {
  it('finds one in none of the checked-in skills', async () => {
    const recipes = await shippedRecipes();
    expect(recipes.length).toBeGreaterThan(5);
    for (const { file, text } of recipes) {
      expect(offendingLines(text), `${file} writes a body without a precondition`).toEqual([]);
    }
  });

  it('finds one in none of the generated skills either', () => {
    for (const { file, text } of generatedRecipes()) {
      expect(
        offendingLines(text),
        `the generated ${file} writes a body without a precondition`,
      ).toEqual([]);
    }
  });

  it('would notice: the pattern matches the idiom it replaced', () => {
    // Exactly as these recipes used to spell it. If this stops matching, the
    // two tests above have stopped meaning anything.
    for (const idiom of [
      'ork body <ticket> --stdin              # the same document, criteria ticked off',
      'ork body <glossary> --stdin          # write it back whole, with the new entry',
      'ork body <ref> --file <path>                                   # revise one',
      'ork body <ref> --text "a new body"',
    ]) {
      expect(isUnconditional(idiom), idiom).toBe(true);
    }
    // ...and lets the conditional form through, or it would forbid the cure.
    expect(
      isUnconditional('ork body <ticket> --stdin --expect-body-version <version>'),
    ).toBe(false);
  });

  it('teaches the read that supplies the version, and both refusals', () => {
    // A recipe that only forbids the old idiom leaves a worker stuck. Every
    // one of them has to say where a version comes from and what the two
    // refusals mean.
    for (const { file, text } of generatedRecipes()) {
      if (!/ork body [^\n]*--(?:stdin|file|text)/.test(text)) continue;
      expect(text, `${file} never says how to read a bodyVersion`).toMatch(
        /ork body [^\n]*--json/,
      );
      expect(text, `${file} never names ORK_PRECONDITION_REQUIRED`).toContain(
        'ORK_PRECONDITION_REQUIRED',
      );
      expect(text, `${file} never names ORK_BODY_CONFLICT`).toContain('ORK_BODY_CONFLICT');
    }
  });
});

describe('every recipe that claims uses the claim operations', () => {
  /** The recipes that tell a session to take work: all of them but the base. */
  const CLAIMS = ['ork-wayfinder', 'ork-interview', 'ork-spec', 'ork-tickets', 'ork-implement'];

  it('teaches acquisition and release by their own commands', () => {
    for (const { file, text } of generatedRecipes()) {
      if (!CLAIMS.includes(file)) continue;
      expect(text, `${file} does not teach \`ork claim\``).toMatch(/ork claim <\w+> --owner/);
      expect(text, `${file} does not teach \`ork release\``).toMatch(/ork release <\w+> --token/);
    }
  });

  it('teaches the recovery that replaced the re-claim idiom', () => {
    // A session whose acquisition lost its answer must inspect, never
    // re-acquire: "recovery after an uncertain acquisition is claim
    // inspection, never a repeated acquisition" (specification `01M21RJYQP`,
    // decision 5). The worker skill is where that lands.
    const implement = generatedRecipes().find((r) => r.file === 'ork-implement');
    expect(implement).toBeDefined();
    expect(implement!.text).toMatch(/ork claim <ticket> --json/);
    expect(implement!.text).toMatch(/never claim/);
    expect(implement!.text).toContain('ORK_CLAIM_CONFLICT');
  });

  it('says the two fields are protected, so nobody reaches for `ork meta`', () => {
    for (const { file, text } of generatedRecipes()) {
      expect(text, `${file} never says the claim fields are protected`).toMatch(
        /claimToken/,
      );
    }
  });
});
