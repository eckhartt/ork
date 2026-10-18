import * as YAML from 'yaml';
import { describe, expect, it } from 'vitest';

import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML } from '../src/defaults.js';
import { STATUS_CATEGORIES, defaultStatus, statusNames } from '../src/status.js';
import { STATUS_CATEGORY_NAMES } from '../src/remote/contract.js';
import {
  addTypeCommitMessage,
  addTypesToConfig,
  assertTaxonomyAddition,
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

/** The spec's `memory` type: a record, not work — no todo-category status. */
const MEMORY = [
  { name: 'active', category: 'active' },
  { name: 'superseded', category: 'done' },
  { name: 'retired', category: 'dropped' },
] as const;

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return (err as OrkError).code;
  }
  return undefined;
};

describe('a type added with declared statuses', () => {
  it('gets exactly those statuses, in order, the first its default', () => {
    const result = addTypesToConfig(DEFAULT_CONFIG_YML, ['memory'], undefined, { memory: MEMORY });
    expect(result.added[0]).toMatchObject({ name: 'memory', source: 'declared' });
    const config = parseConfig(result.text);
    expect(config.types.memory?.statuses).toEqual(MEMORY);
    expect(statusNames('memory', config)).toEqual(['active', 'superseded', 'retired']);
    expect(defaultStatus('memory', config)).toBe('active');
    // No todo-category status, so not takeable work — and parseConfig would
    // refuse `actionable: true` on it.
    expect(config.types.memory?.actionable).toBeUndefined();
    expect(config.types.memory?.bindings).toBeUndefined();
    // The block it reports is the block in the file, and it is an addition.
    expect(result.text).toContain(result.added[0]!.block);
    expect(() => assertTaxonomyAddition(parseConfig(DEFAULT_CONFIG_YML), config, ['memory'])).not.toThrow();
  });

  it('is actionable when one of its statuses is in the todo category', () => {
    const statuses = [
      { name: 'queued', category: 'todo' },
      { name: 'running', category: 'active' },
      { name: 'shipped', category: 'done' },
    ] as const;
    const config = parseConfig(addTypesToConfig(DEFAULT_CONFIG_YML, ['job'], undefined, { job: statuses }).text);
    expect(config.types.job?.statuses).toEqual(statuses);
    expect(config.types.job?.actionable).toBe(true);
  });

  it('leaves names without a declaration to the seed block or the scaffold', () => {
    const result = addTypesToConfig(seedWithout('diagram'), ['diagram', 'plan', 'memory'], undefined, { memory: MEMORY });
    expect(result.added.map((a) => [a.name, a.source])).toEqual([
      ['diagram', 'seed'],
      ['plan', 'scaffold'],
      ['memory', 'declared'],
    ]);
    const config = parseConfig(result.text);
    expect(config.types.diagram).toEqual(parseConfig(DEFAULT_CONFIG_YML).types.diagram);
    expect(statusNames('plan', config)).toEqual(['todo', 'active', 'done', 'dropped']);
  });

  it('refuses a declaration for a type the config already has — no later edits', () => {
    const once = addTypesToConfig(DEFAULT_CONFIG_YML, ['memory'], undefined, { memory: MEMORY }).text;
    for (const [text, name] of [[once, 'memory'], [DEFAULT_CONFIG_YML, 'feature']] as const) {
      const statuses = { [name]: [{ name: 'open', category: 'todo' }] } as const;
      expect(() => addTypesToConfig(text, [name], undefined, statuses)).toThrow(
        `the resulting taxonomy is not an addition: type ${name} is already declared, and its statuses cannot be changed`,
      );
      expect(codeOf(() => addTypesToConfig(text, [name], undefined, statuses))).toBe('ORK_VALIDATION');
    }
    // Named without a declaration it is still the no-op it always was.
    expect(addTypesToConfig(once, ['memory'])).toMatchObject({ text: once, added: [], present: ['memory'] });
  });

  it('refuses a declaration for a seed type, which keeps the seed definition', () => {
    expect(() =>
      addTypesToConfig(seedWithout('diagram'), ['diagram'], undefined, { diagram: [{ name: 'draft', category: 'todo' }] }),
    ).toThrow(/diagram is a seed type/);
  });

  it('refuses a bad declaration before anything is built from it', () => {
    const bad: Array<[string, unknown[]]> = [
      ['are empty', []],
      ['not a usable status name', [{ name: 'Active', category: 'active' }]],
      ['not a usable status name', [{ name: 'in review', category: 'active' }]],
      ['not one of todo | active | done | dropped', [{ name: 'active', category: 'live' }]],
      ['name active twice', [{ name: 'active', category: 'active' }, { name: 'active', category: 'done' }]],
    ];
    for (const [why, statuses] of bad) {
      const declared = { memory: statuses } as never;
      expect(() => addTypesToConfig(DEFAULT_CONFIG_YML, ['memory'], undefined, declared), why).toThrow(why);
      expect(codeOf(() => addTypesToConfig(DEFAULT_CONFIG_YML, ['memory'], undefined, declared)), why).toBe('ORK_VALIDATION');
    }
    expect(() => addTypesToConfig(DEFAULT_CONFIG_YML, ['plan'], undefined, { memory: MEMORY })).toThrow(
      /memory, which is not one of the types being added/,
    );
  });

  it('says so in the commit message, under the subject restart reconciliation reads', () => {
    const message = addTypeCommitMessage([{ name: 'memory', source: 'declared', block: '' }]);
    expect(message.split('\n')[0]).toBe('config: add type memory');
    expect(message).toContain('memory added with its declared statuses.');
  });

  it('speaks the same four categories as the remote contract', () => {
    expect([...STATUS_CATEGORY_NAMES]).toEqual([...STATUS_CATEGORIES]);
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
