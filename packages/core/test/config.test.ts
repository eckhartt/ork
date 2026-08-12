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
    expect(config.types.decision?.freezeAtDone).toBe(true);
    expect(config.types.research?.session?.permissionMode).toBe('readOnly');
    expect(config.types.group).toEqual({ contextWeight: 0.2 });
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
