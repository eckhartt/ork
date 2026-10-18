import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG_YML, parseConfig, type OrkConfig } from '@ork/core';
import { ABSENT_OBJECT_VERSION, OPERATION_NAMES, mcpToolName } from '@ork/core/remote';
import { MCP_SKILL_NAMES, renderMcpSkills } from '../src/skillMcp.js';

/**
 * `write-skill --flavor mcp`: the six workflow skills in Ork MCP tool calls,
 * for an agent with no checkout and no `ork` binary.
 *
 * Text scans, deliberately. What these skills promise is what an agent reads
 * in them, so the checks are on the rendered text: no CLI line survives, every
 * tool named is one the contract defines, and every skill carries the rules
 * the CLI used to follow on the agent's behalf.
 */

const seed = (): OrkConfig => parseConfig(DEFAULT_CONFIG_YML);

/** Each rendered skill's text without its frontmatter, which names the skill `ork`. */
const bodies = (config: OrkConfig): Array<[string, string]> =>
  Object.entries(renderMcpSkills(config)).map(([name, text]) => [name, text.replace(/^---\n[\s\S]*?\n---\n/, '')]);

/** A CLI invocation: `ork <verb>` at a line start or opening a code span. */
const CLI_INVOCATION = /(^|`)ork\s+[a-z-]/m;

/** Every tool the contract defines, as MCP names it. */
const CONTRACT_TOOLS = new Set(OPERATION_NAMES.map(mcpToolName));

/**
 * Tools these skills must never name: taxonomy and publication writes are the
 * graph owner's to make, and `ork_context` is defined but not served.
 */
const NEVER_NAMED = ['ork_sync', 'ork_add_types', 'ork_adopt_seed_types', 'ork_context'];

describe('write-skill --flavor mcp', () => {
  it('renders all six workflow skills from a full taxonomy', () => {
    const skills = renderMcpSkills(seed());
    expect(Object.keys(skills)).toEqual([...MCP_SKILL_NAMES]);
    for (const [name, text] of Object.entries(skills)) {
      expect(text, name).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`));
    }
  });

  it('leaves no CLI invocation in any of them', () => {
    for (const [name, text] of bodies(seed())) {
      expect(text, `${name} has an \`ork <verb>\` line`).not.toMatch(CLI_INVOCATION);
      expect(text, `${name} has a shell block`).not.toContain('```sh');
      expect(text, `${name} has a CLI flag`).not.toMatch(/(^|[\s`(])--[a-z]/m);
      expect(text, `${name} mentions tethers or zoom`).not.toMatch(/\btether|\bzoom\b|ATC_SESSION_ID/);
    }
  });

  it('would notice: the invocation pattern matches CLI lines and spares the prose', () => {
    expect(CLI_INVOCATION.test('ork show <ref> --body')).toBe(true);
    expect(CLI_INVOCATION.test('run `ork frontier <map>` first')).toBe(true);
    expect(CLI_INVOCATION.test('the `ork` skill, through `ork_resolve { graphId, ref }`')).toBe(false);
  });

  it('carries the preconditions-and-receipts section and the ork_info-first rule in every skill', () => {
    for (const [name, text] of bodies(seed())) {
      expect(text, name).toContain('## Preconditions and receipts');
      expect(text, name).toContain('Call `ork_info { graphId }` on that graph before you act on it.');
      expect(text, name).toContain('`expectGeneration`');
      expect(text, name).toContain('Mint one `operationId` per write');
      expect(text, name).toContain('Never reuse an id with other arguments.');
      expect(text, name).toContain('`ork_operation_status { graphId, operationId }`');
      expect(text, name).toContain('`expectBodyVersion`');
      expect(text, name).toContain(ABSENT_OBJECT_VERSION);
      expect(text, name).toContain('ISO-8601 UTC instant');
    }
  });

  it('names only tools the contract defines, and never a taxonomy or publication write', () => {
    for (const [name, text] of bodies(seed())) {
      const named = new Set(text.match(/\bork_[a-z_]+\b/g));
      expect(named.size, name).toBeGreaterThan(5);
      for (const tool of named) expect(CONTRACT_TOOLS.has(tool), `${name} names ${tool}`).toBe(true);
      for (const tool of NEVER_NAMED) expect(named.has(tool), `${name} names ${tool}`).toBe(false);
    }
  });

  it('teaches no relative window and no unconditional body write', () => {
    for (const [name, text] of bodies(seed())) {
      expect(text, name).not.toMatch(/since:\s*"?\d+[dwmy]\b/);
      for (const line of text.split('\n').filter((l) => l.includes('ork_set_body {'))) {
        expect(line, `${name}: ${line}`).toContain('expectBodyVersion');
      }
    }
  });

  it('takes its type and status names from the taxonomy it is rendered from', () => {
    const config = seed();
    const ticket = Object.entries(config.types).find(([, rule]) => rule.freezeAtTerminal)![0];
    const rule = config.types[ticket]!;
    const done = rule.statuses!.find((status) => status.category === 'done')!;
    const renamed: OrkConfig = {
      ...config,
      types: {
        ...config.types,
        [ticket]: {
          ...rule,
          statuses: rule.statuses!.map((status) => (status === done ? { ...status, name: 'settled' } : status)),
        },
      },
    };
    const wayfinder = renderMcpSkills(renamed)['ork-wayfinder']!;
    expect(wayfinder).toContain('status: "settled"');
    expect(wayfinder).not.toContain(`status: "${done.name}"`);
  });

  it('is gated exactly as the CLI flavour: a taxonomy that cannot express a workflow gets no skill for it', () => {
    const config = seed();
    const noBlocks: OrkConfig = { ...config, edgeTypes: config.edgeTypes.filter((edge) => edge !== 'blocks') };
    expect(Object.keys(renderMcpSkills(noBlocks))).toEqual(['ork']);

    const nothingBuildable: OrkConfig = {
      ...config,
      types: Object.fromEntries(
        Object.entries(config.types).map(([name, rule]) => [name, { ...rule, worktree: false, bindings: [] }]),
      ),
    };
    expect(Object.keys(renderMcpSkills(nothingBuildable))).toEqual([
      'ork',
      'ork-wayfinder',
      'ork-interview',
      'ork-spec',
    ]);
  });
});
