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
});
