import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML } from '../src/defaults.js';
import { validateFrontmatter } from '../src/validate.js';
import { OrkValidationError } from '../src/types.js';
import { newUlid } from '../src/ids.js';

const config = parseConfig(DEFAULT_CONFIG_YML);
const base = () => ({
  id: newUlid(),
  type: 'feature',
  title: 'A feature',
  status: 'active',
});

function problemsOf(raw: Record<string, unknown>): string[] {
  try {
    validateFrontmatter(raw, config);
    return [];
  } catch (err) {
    if (err instanceof OrkValidationError) return err.problems;
    throw err;
  }
}

describe('validateFrontmatter', () => {
  it('accepts a minimal valid node', () => {
    const fm = validateFrontmatter(base(), config);
    expect(fm.title).toBe('A feature');
  });

  it('rejects unknown core keys — the schema is closed', () => {
    expect(problemsOf({ ...base(), created: '2026-01-01' })[0]).toMatch(/meta\.created/);
  });

  it('rejects bad status, bad ulid, missing title', () => {
    expect(problemsOf({ ...base(), status: 'blocked' })[0]).toMatch(/status/);
    expect(problemsOf({ ...base(), id: 'nope' })[0]).toMatch(/ULID/);
    expect(problemsOf({ ...base(), title: '  ' })[0]).toMatch(/title/);
  });

  /**
   * Status is checked against the node's own type, which is what stops a typo
   * inventing one and what lets the refusal say where to go instead. A name one
   * type declares is not thereby legal on another: `ruled` is a decision word.
   */
  describe('status is per type', () => {
    it('accepts every name the type declares and no others', () => {
      for (const status of ['planned', 'draft', 'living', 'filed', 'retired']) {
        expect(problemsOf({ ...base(), type: 'doc', status }), status).toEqual([]);
      }
      expect(problemsOf({ ...base(), type: 'doc', status: 'done' })).toHaveLength(1);
      expect(problemsOf({ ...base(), type: 'feature', status: 'living' })).toHaveLength(1);
    });

    it('names the type and lists what it would have accepted', () => {
      const problem = problemsOf({ ...base(), type: 'decision', status: 'done' })[0]!;
      expect(problem).toContain("for type 'decision'");
      expect(problem).toContain('proposed | deciding | ruled | moot');
      expect(problem).toContain('"done"');
    });

    it('reads an unmigrated type through the legacy vocabulary', () => {
      // A type whose entry declares no statuses keeps working exactly as it did
      // before the rework, so a data branch the migration has not reached is
      // still readable by this build.
      const legacy = parseConfig('edgeTypes: [relates]\ntypes:\n  memo:\n');
      const memo = { ...base(), type: 'memo' };
      expect(validateFrontmatter({ ...memo, status: 'idea' }, legacy).status).toBe('idea');
      try {
        validateFrontmatter({ ...memo, status: 'planned' }, legacy);
        throw new Error('expected a rejection');
      } catch (err) {
        expect((err as OrkValidationError).problems[0]).toContain(
          'idea | active | done | archived',
        );
      }
    });
  });

  it('rejects bindings not allowed for the type: research + pr', () => {
    const problems = problemsOf({ ...base(), type: 'research', bindings: { pr: 7 } });
    expect(problems[0]).toMatch(/not valid for type 'research'/);
  });

  it('accepts feature bindings and checks their shapes', () => {
    const ok = validateFrontmatter(
      { ...base(), bindings: { pr: 12, branch: 'feat/x' } },
      config,
    );
    expect(ok.bindings?.pr).toBe(12);
    expect(problemsOf({ ...base(), bindings: { pr: 0 } })[0]).toMatch(/positive integer/);
    expect(problemsOf({ ...base(), bindings: { branch: '' } })[0]).toMatch(/branch/);
  });

  it('rejects a node parented to itself', () => {
    const node = base();
    expect(problemsOf({ ...node, parent: node.id })[0]).toMatch(/parent is the node itself/);
    expect(problemsOf({ ...node, parent: newUlid() })).toEqual([]);
  });

  it('validates edges: type vocabulary, ULID target, self-edge, duplicates', () => {
    const other = newUlid();
    const node = base();
    expect(problemsOf({ ...node, edges: [{ to: other, type: 'causes' }] })[0]).toMatch(/edges\[0\]\.type/);
    expect(problemsOf({ ...node, edges: [{ to: node.id, type: 'relates' }] })[0]).toMatch(/self-edge/);
    expect(
      problemsOf({
        ...node,
        edges: [
          { to: other, type: 'relates' },
          { to: other, type: 'relates' },
        ],
      })[0],
    ).toMatch(/duplicate/);
  });

  it('retype is revalidation under the target type', () => {
    const withPr = { ...base(), bindings: { pr: 5 } };
    validateFrontmatter(withPr, config); // fine as feature
    expect(problemsOf({ ...withPr, type: 'research' })[0]).toMatch(/not valid for type/);
  });

  it('collects multiple problems in one error', () => {
    const problems = problemsOf({ id: 'x', type: 'nope', title: '', status: 'zzz' });
    expect(problems.length).toBeGreaterThanOrEqual(4);
  });

  /**
   * Archived is core frontmatter, not a status and not a meta key. These four
   * are the whole contract: the key parses, false is the same thing as absent,
   * and both places somebody would plausibly put it instead are refused.
   */
  describe('the archived flag', () => {
    it('parses as core frontmatter, and is absent when false', () => {
      expect(validateFrontmatter({ ...base(), archived: true }, config).archived).toBe(true);
      // Normalized rather than rejected: somebody writing it out longhand means
      // exactly what its absence means, and the next write drops the key.
      expect(validateFrontmatter({ ...base(), archived: false }, config).archived).toBeUndefined();
      expect(validateFrontmatter(base(), config).archived).toBeUndefined();
      expect(problemsOf({ ...base(), archived: 'yes' })[0]).toMatch(/archived must be true/);
    });

    it('refuses the meta-key placement, which would silently do nothing', () => {
      const problems = problemsOf({ ...base(), meta: { archived: true } });
      expect(problems[0]).toMatch(/meta\.archived is not the archive flag/);
      expect(problems[0]).toMatch(/core frontmatter/);
      // meta is otherwise as open as it ever was.
      expect(problemsOf({ ...base(), meta: { claimed: 'warboss' } })).toEqual([]);
    });

    it('refuses `archived` as a status on a type that declares its own', () => {
      // Archiving left the status axis, so a feature can no longer be put away
      // by writing the word into status.
      const problems = problemsOf({ ...base(), status: 'archived' });
      expect(problems[0]).toMatch(/status must be one of todo \| active \| done \| dropped/);
      expect(problems[0]).toMatch(/for type 'feature'/);
    });

    it('still reads `archived` as a status on an unmigrated type', () => {
      // A type that declares no statuses speaks the legacy vocabulary, which is
      // every type on a format-1 branch. Those files keep parsing until the
      // migration rewrites them.
      const legacy = parseConfig('edgeTypes: [relates]\ntypes:\n  feature: {}\n');
      const fm = validateFrontmatter({ ...base(), status: 'archived' }, legacy);
      expect(fm.status).toBe('archived');
      expect(fm.archived).toBeUndefined();
    });
  });
});
