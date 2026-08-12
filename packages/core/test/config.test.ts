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
