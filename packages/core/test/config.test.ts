import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML } from '../src/defaults.js';
import { OrkError } from '../src/types.js';
import { validateFrontmatter } from '../src/validate.js';
import { newUlid } from '../src/ids.js';

function errorOf(yamlText: string): OrkError {
  try {
    parseConfig(yamlText);
  } catch (err) {
    if (err instanceof OrkError) return err;
    throw err;
  }
  throw new Error('expected parseConfig to throw');
}

const withFeature = (rule: string) => `edgeTypes: [relates]\ntypes:\n  feature:\n${rule}\n`;

describe('parseConfig', () => {
  it('accepts the shipped default taxonomy unchanged', () => {
    const config = parseConfig(DEFAULT_CONFIG_YML);
    expect(config.edgeTypes).toEqual(['relates', 'implements', 'supersedes', 'blocks']);
    expect(config.types.feature?.bindings).toEqual(['pr', 'branch']);
    expect(config.types.decision?.freezeAtTerminal).toBe(true);
    expect(config.types.research?.session?.permissionMode).toBe('readOnly');
    expect(config.types.group?.contextWeight).toBe(0.2);
  });

  it('rejects a scalar bindings value instead of iterating its characters', () => {
    // `bindings: pr` parses as the string 'pr'. Blindly cast, validateFrontmatter
    // built `new Set('pr')` = {'p','r'} and demoted every binding-carrying node
    // with the gibberish "allowed: p, r".
    const err = errorOf(withFeature('    bindings: pr'));
    expect(err.code).toBe('ORK_CONFIG');
    expect(err.message).toContain('types.feature.bindings');
    expect(err.message).toContain('"pr"');
    expect(err.message).toMatch(/list of binding key strings/);

    const config = parseConfig(withFeature('    bindings: [pr, branch]'));
    const fm = validateFrontmatter(
      { id: newUlid(), type: 'feature', title: 'ok', status: 'idea', bindings: { pr: 3 } },
      config,
    );
    expect(fm.bindings?.pr).toBe(3);
  });

  it('rejects a bindings list holding non-strings', () => {
    expect(errorOf(withFeature('    bindings: [pr, 7]')).message).toContain(
      'types.feature.bindings',
    );
  });

  describe('chips', () => {
    it('reads a list of meta keys in the order it was written', () => {
      // Declaration order is render order, so it round-trips as written rather
      // than sorted: a repo that wants the ticket flavour read first says so by
      // putting it first.
      expect(
        parseConfig(withFeature('    chips: [ticket, claimed, hitl]')).types.feature?.chips,
      ).toEqual(['ticket', 'claimed', 'hitl']);
    });

    it('leaves the field off a type that never mentioned it', () => {
      // The requirement that keeps every existing config drawing exactly what it
      // draws today: no chips field, no chips, nothing else touched.
      expect(parseConfig(withFeature('    freezeAtDone: true')).types.feature?.chips).toBe(
        undefined,
      );
    });

    it('ships wayfinder chips in the default config', () => {
      // A fresh `ork init` shows planning state on cards out of the box:
      // ticket flavour, claimant and the hitl flag on decisions, claimant on
      // features. A repo that wants none deletes the lines.
      const config = parseConfig(DEFAULT_CONFIG_YML);
      expect(config.types.decision?.chips).toEqual(['ticket', 'claimed', 'hitl']);
      expect(config.types.feature?.chips).toEqual(['claimed', 'ticket']);
    });

    it('rejects a scalar rather than spelling it one chip per letter', () => {
      // `chips: claimed` is the string 'claimed'. Cast blindly it is the list of
      // meta keys c, l, a, i, m, e, d — seven empty chips on every card.
      const err = errorOf(withFeature('    chips: claimed'));
      expect(err.code).toBe('ORK_CONFIG');
      expect(err.message).toContain('types.feature.chips');
      expect(err.message).toContain('"claimed"');
      expect(err.message).toMatch(/list of meta key strings/);
    });

    it('rejects a list holding anything but non-empty strings', () => {
      for (const value of ['[ticket, 7]', '[ticket, [nested]]', '[ticket, null]', '[""]']) {
        const err = errorOf(withFeature(`    chips: ${value}`));
        expect(err.code, value).toBe('ORK_CONFIG');
        expect(err.message, value).toContain('types.feature.chips');
      }
    });

    it('rejects a mapping, which is how a key-to-label table would be written', () => {
      expect(errorOf(withFeature('    chips:\n      ticket: flavour')).message).toContain(
        'types.feature.chips',
      );
    });
  });

  describe('statuses', () => {
    /**
     * The shape as the ruling wrote it, copied out of the spec verbatim. If
     * this stops parsing, config has drifted from the decision that fixed it.
     */
    const SPEC_SNIPPET = `edgeTypes: [relates]
types:
  decision:
    statuses:
      - { name: proposed, category: todo }
      - { name: deciding, category: active }
      - { name: ruled,    category: done }
      - { name: moot,     category: dropped }
    actionable: true
    freezeAtTerminal: true
`;

    it('parses the spec snippet as written, order and all', () => {
      const rule = parseConfig(SPEC_SNIPPET).types.decision;
      expect(rule?.statuses).toEqual([
        { name: 'proposed', category: 'todo' },
        { name: 'deciding', category: 'active' },
        { name: 'ruled', category: 'done' },
        { name: 'moot', category: 'dropped' },
      ]);
      expect(rule?.actionable).toBe(true);
      expect(rule?.freezeAtTerminal).toBe(true);
    });

    const statuses = (...lines: string[]) =>
      withFeature(['    statuses:', ...lines.map((l) => `      - ${l}`)].join('\n'));

    it('rejects a category outside the fixed four', () => {
      // The category set is closed. A repo inventing 'blocked' or 'triage' here
      // would be inventing a fifth branch of every query in the system.
      const err = errorOf(statuses('{ name: todo, category: triage }'));
      expect(err.code).toBe('ORK_CONFIG');
      expect(err.message).toContain('types.feature.statuses[0].category');
      expect(err.message).toContain('"triage"');
      expect(err.message).toContain('todo | active | done | dropped');
    });

    it('rejects a duplicated name and says which one', () => {
      const err = errorOf(
        statuses('{ name: todo, category: todo }', '{ name: todo, category: done }'),
      );
      expect(err.code).toBe('ORK_CONFIG');
      expect(err.message).toContain('types.feature.statuses[1].name');
      expect(err.message).toContain('"todo"');
      expect(err.message).toMatch(/appears once per type/);
    });

    it('rejects an empty status list', () => {
      const err = errorOf(withFeature('    statuses: []'));
      expect(err.code).toBe('ORK_CONFIG');
      expect(err.message).toContain('types.feature.statuses');
      expect(err.message).toMatch(/no status has no lifecycle/);
    });

    it('rejects an actionable type with nothing to take', () => {
      // `actionable` means "its todo nodes are the frontier". A type with no
      // todo-category name promises work it can never offer.
      const err = errorOf(
        `${statuses('{ name: shipped, category: done }')}    actionable: true\n`,
      );
      expect(err.code).toBe('ORK_CONFIG');
      expect(err.message).toContain('types.feature.actionable');
      expect(err.message).toContain('todo category');
    });

    it('rejects a status that is not a { name, category } mapping', () => {
      expect(errorOf(statuses('todo')).message).toContain('types.feature.statuses[0]');
      expect(errorOf(withFeature('    statuses: todo')).message).toContain(
        'types.feature.statuses',
      );
      expect(errorOf(statuses('{ name: todo, category: todo, colour: red }')).message).toMatch(
        /unknown keys: colour/,
      );
      expect(errorOf(statuses('{ category: todo }')).message).toContain(
        'types.feature.statuses[0].name',
      );
    });

    it('leaves an unmigrated type alone rather than inventing a vocabulary', () => {
      // Absent is not empty: a type that has not been migrated yet speaks the
      // legacy vocabulary, and saying nothing must not be a load error or no
      // existing repo could be opened by this build.
      expect(parseConfig(withFeature('    contextWeight: 0.5')).types.feature?.statuses).toBe(
        undefined,
      );
    });
  });

  describe('hiddenByDefault', () => {
    it('reads the key as written, true or false', () => {
      expect(
        parseConfig(withFeature('    hiddenByDefault: true')).types.feature?.hiddenByDefault,
      ).toBe(true);
      expect(
        parseConfig(withFeature('    hiddenByDefault: false')).types.feature?.hiddenByDefault,
      ).toBe(false);
    });

    it('leaves the field off a type that never mentioned it', () => {
      // Absent means visible, which is every existing config: nothing hides
      // until a repo says so.
      expect(parseConfig(withFeature('    actionable: true')).types.feature?.hiddenByDefault).toBe(
        undefined,
      );
    });

    it('rejects anything but a boolean', () => {
      for (const value of ['1', 'hidden', '[true]', 'yes']) {
        const err = errorOf(withFeature(`    hiddenByDefault: ${value}`));
        expect(err.code, value).toBe('ORK_CONFIG');
        expect(err.message, value).toContain('types.feature.hiddenByDefault');
        expect(err.message, value).toContain('must be a boolean');
      }
      // The YAML 1.2 trap gets the message that names it: `hiddenByDefault: yes`
      // is the truthy STRING 'yes', which cast blindly would hide the type.
      expect(errorOf(withFeature('    hiddenByDefault: yes')).message).toMatch(
        /YAML 1\.2 reads .* as a string/,
      );
    });

    it('hides sessions in the seed taxonomy, and nothing else', () => {
      // The ruling: session records leave default listings out of the box.
      // Archived is deliberately NOT a hiddenByDefault key — it is a per-node
      // flag whose defaults live beside each surface's toggle.
      const config = parseConfig(DEFAULT_CONFIG_YML);
      expect(config.types.session?.hiddenByDefault).toBe(true);
      const hidden = Object.entries(config.types)
        .filter(([, rule]) => rule?.hiddenByDefault === true)
        .map(([name]) => name);
      expect(hidden).toEqual(['session']);
    });
  });

  it('keeps freezeAtTerminal and its deprecated spelling in step', () => {
    // Transitional: the CLI and the app still read `freezeAtDone`, and configs
    // in the wild still write it. Either spelling sets both until they migrate.
    expect(parseConfig(withFeature('    freezeAtTerminal: true')).types.feature).toMatchObject({
      freezeAtTerminal: true,
      freezeAtDone: true,
    });
    expect(parseConfig(withFeature('    freezeAtDone: true')).types.feature).toMatchObject({
      freezeAtTerminal: true,
      freezeAtDone: true,
    });
  });

  it('rejects YAML 1.2 boolean-ish strings and names the trap', () => {
    // `freezeAtDone: no` is the truthy STRING 'no' — it used to ENABLE the freeze.
    for (const value of ['no', 'off', 'yes', 'on', 'No', 'OFF']) {
      const err = errorOf(withFeature(`    freezeAtDone: ${value}`));
      expect(err.code).toBe('ORK_CONFIG');
      expect(err.message).toContain('types.feature.freezeAtDone');
      expect(err.message).toContain('must be a boolean');
      expect(err.message).toMatch(/YAML 1\.2 reads .* as a string, write literal true or false/);
    }
    expect(parseConfig(withFeature('    freezeAtDone: false')).types.feature?.freezeAtDone).toBe(
      false,
    );
  });

  it('rejects non-boolean values on every boolean field', () => {
    for (const field of ['worktree', 'freezeAtDone', 'humanAuthored', 'mandatoryContext']) {
      const err = errorOf(withFeature(`    ${field}: 1`));
      expect(err.message).toContain(`types.feature.${field}`);
      expect(err.message).toContain('must be a boolean');
    }
  });

  it('checks contextWeight and traversal weights are numbers', () => {
    expect(errorOf(withFeature('    contextWeight: high')).message).toContain(
      'types.feature.contextWeight',
    );
    expect(errorOf(withFeature('    traversal: relates')).message).toContain(
      'types.feature.traversal',
    );
    expect(errorOf(withFeature('    traversal:\n      relates: strong')).message).toContain(
      'types.feature.traversal.relates',
    );
  });

  it('checks the session profile shape', () => {
    expect(errorOf(withFeature('    session: feature.md')).message).toContain(
      'types.feature.session',
    );
    expect(errorOf(withFeature('    session:\n      skills: [x]')).message).toContain(
      'types.feature.session.prompt',
    );
    expect(
      errorOf(withFeature('    session:\n      prompt: f.md\n      permissionMode: yolo')).message,
    ).toContain('types.feature.session.permissionMode');
    expect(
      errorOf(withFeature('    session:\n      prompt: f.md\n      skills: skill-one')).message,
    ).toContain('types.feature.session.skills');
  });

  it('still accepts an empty rule written as a bare key', () => {
    const config = parseConfig('edgeTypes: [relates]\ntypes:\n  note:\n');
    expect(config.types.note).toEqual({});
  });
});
