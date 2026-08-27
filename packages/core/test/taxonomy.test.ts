import * as YAML from 'yaml';
import { describe, expect, it } from 'vitest';

import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML } from '../src/defaults.js';
import {
  addTypeCommitMessage,
  addTypesToConfig,
  missingSeedTypes,
  seedTypeNames,
  typeNamesIn,
} from '../src/taxonomy.js';
import type { OrkError } from '../src/types.js';

/** The seed taxonomy as an older branch would carry it: without `name`. */
function seedWithout(...names: string[]): string {
  const doc = YAML.parseDocument(DEFAULT_CONFIG_YML);
  const types = doc.get('types') as YAML.YAMLMap;
  for (const name of names) types.delete(name);
  return doc.toString({ lineWidth: 0 });
}

describe('adopting a seed type', () => {
  it('adds the seed block and leaves a config parseConfig accepts', () => {
    const before = seedWithout('diagram');
    expect(typeNamesIn(before)).not.toContain('diagram');

    const result = addTypesToConfig(before, ['diagram']);
    expect(result.added).toHaveLength(1);
    expect(result.added[0]).toMatchObject({ name: 'diagram', source: 'seed' });
    expect(result.present).toEqual([]);

    const config = parseConfig(result.text);
    // The whole rule, not a stub: the statuses the seed declares for it.
    expect(config.types.diagram?.statuses?.map((s) => s.name)).toEqual([
      'draft',
      'current',
      'retired',
    ]);
    expect(config.types.diagram?.contextWeight).toBe(0.5);
  });

  it('keeps the comments and the key order the file was written with', () => {
    const before = seedWithout('diagram');
    const { text } = addTypesToConfig(before, ['diagram']);

    // The header explaining the two status layers is the whole reason this is
    // a document edit rather than a reserialization of OrkConfig.
    expect(text).toContain('# ork taxonomy v0 — behavioral contracts per node type.');
    expect(text).toContain('#   todo | active | done | dropped');
    // Per-type commentary survives too, the adopted block's own included.
    expect(text).toContain("# Feature's machinery exactly.");
    expect(text).toContain('# A self-contained HTML+SVG document, not markdown.');

    expect(typeNamesIn(text).slice(0, 7)).toEqual([
      'feature',
      'bug',
      'spike',
      'doc',
      'research',
      'session',
      'group',
    ]);
    // The addition goes on the end; nothing above it moves.
    expect(typeNamesIn(text).at(-1)).toBe('diagram');
    expect(parseConfig(text).edgeTypes).toEqual(['relates', 'implements', 'supersedes', 'blocks']);
  });

  it('is a no-op on a name the config already has', () => {
    const result = addTypesToConfig(DEFAULT_CONFIG_YML, ['diagram']);
    expect(result.added).toEqual([]);
    expect(result.present).toEqual(['diagram']);
    // Byte-identical: nothing to commit, so nothing to reformat either.
    expect(result.text).toBe(DEFAULT_CONFIG_YML);
  });

  it('adds only what is missing when asked for a mixed set', () => {
    const before = seedWithout('diagram', 'decision');
    const result = addTypesToConfig(before, ['feature', 'diagram', 'decision']);
    expect(result.added.map((a) => a.name)).toEqual(['diagram', 'decision']);
    expect(result.present).toEqual(['feature']);
    expect(Object.keys(parseConfig(result.text).types)).toContain('decision');
  });

  it('handles a types mapping that is not the last key in the file', () => {
    const before = `${seedWithout('diagram')}\ntrailing:\n  kept: true\n`;
    const { text } = addTypesToConfig(before, ['diagram']);
    expect(typeNamesIn(text)).toContain('diagram');
    // The reason this is a document edit: appending text would have put the
    // block under `trailing:`.
    expect(YAML.parse(text).trailing).toEqual({ kept: true });
  });
});

describe('a type name the seed has never heard of', () => {
  it('gets the smallest block that is still takeable work', () => {
    const result = addTypesToConfig(DEFAULT_CONFIG_YML, ['plan']);
    expect(result.added[0]).toMatchObject({ name: 'plan', source: 'scaffold' });

    const rule = parseConfig(result.text).types.plan;
    expect(rule?.statuses).toEqual([
      { name: 'todo', category: 'todo' },
      { name: 'active', category: 'active' },
      { name: 'done', category: 'done' },
      { name: 'dropped', category: 'dropped' },
    ]);
    expect(rule?.actionable).toBe(true);
    // Absent, not false: no bindings, no worktree, no session profile.
    expect(rule?.bindings).toBeUndefined();
    expect(rule?.worktree).toBeUndefined();
    expect(rule?.session).toBeUndefined();
  });

  it('reports the block it wrote, exactly as it lands in the file', () => {
    const result = addTypesToConfig(DEFAULT_CONFIG_YML, ['plan']);
    const block = result.added[0]!.block;
    expect(block.startsWith('  plan:\n')).toBe(true);
    // What the command prints is what a reader will find when they open the
    // file to edit it — not a paraphrase of it.
    expect(result.text).toContain(block);
  });

  it('refuses a name that is not usable as a type', () => {
    for (const bad of ['Plan', 'my type', '2fast', '--json', '']) {
      expect(() => addTypesToConfig(DEFAULT_CONFIG_YML, [bad]), bad).toThrow(/usable type name/);
    }
    expect(
      (() => {
        try {
          addTypesToConfig(DEFAULT_CONFIG_YML, ['Plan']);
        } catch (err) {
          return (err as OrkError).code;
        }
      })(),
    ).toBe('ORK_VALIDATION');
  });
});

describe('the seed diff', () => {
  it('names every seed type an old branch is missing, in seed order', () => {
    const before = seedWithout('diagram', 'research');
    expect(missingSeedTypes(typeNamesIn(before))).toEqual(['research', 'diagram']);
    expect(missingSeedTypes(typeNamesIn(DEFAULT_CONFIG_YML))).toEqual([]);
    expect(seedTypeNames()).toContain('diagram');
  });

  it("keeps a repo's own types out of the diff", () => {
    const custom = addTypesToConfig(DEFAULT_CONFIG_YML, ['runbook']).text;
    expect(missingSeedTypes(typeNamesIn(custom))).toEqual([]);
    expect(typeNamesIn(custom)).toContain('runbook');
  });
});

describe('validation is what stands between a block and the branch', () => {
  it('produces text a caller can reject before writing it', () => {
    // A seed whose block parseConfig will not accept — the failure mode the
    // store's validate-before-write gate exists for.
    // 0.5 is the diagram block's alone in the seed.
    const badSeed = DEFAULT_CONFIG_YML.replace('contextWeight: 0.5', 'contextWeight: high');
    const result = addTypesToConfig(seedWithout('diagram'), ['diagram'], badSeed);
    expect(result.added).toHaveLength(1);
    expect(() => parseConfig(result.text)).toThrow(/contextWeight must be a number/);
  });
});

describe('the commit message', () => {
  it('says which types were added and where each block came from', () => {
    const one = addTypeCommitMessage([{ name: 'diagram', source: 'seed', block: '' }]);
    expect(one.split('\n')[0]).toBe('config: add type diagram');
    expect(one).toContain('adopted verbatim from the seed taxonomy');

    const many = addTypeCommitMessage([
      { name: 'diagram', source: 'seed', block: '' },
      { name: 'plan', source: 'scaffold', block: '' },
    ]);
    expect(many.split('\n')[0]).toBe('config: add types diagram, plan');
    expect(many).toContain('plan scaffolded as plain takeable work');
  });
});
