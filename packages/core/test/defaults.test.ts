import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML, DEFAULT_PROMPTS } from '../src/defaults.js';
import { statusNames } from '../src/status.js';

/**
 * What a greenfield `ork init` starts with. The seed config is the fresh-repo
 * story and the worked example every repo edits from, so the whole vocabulary
 * is pinned here rather than sampled: a type quietly losing a status is a repo
 * quietly losing a word for something.
 */
describe('the seed taxonomy', () => {
  const config = parseConfig(DEFAULT_CONFIG_YML);

  it('ships the vocabulary table, every type and every name', () => {
    const vocabulary = Object.fromEntries(
      Object.keys(config.types).map((type) => [type, statusNames(type, config)]),
    );
    expect(vocabulary).toEqual({
      feature: ['todo', 'active', 'done', 'dropped'],
      bug: ['todo', 'active', 'done', 'dropped'],
      spike: ['todo', 'active', 'done', 'dropped'],
      research: ['todo', 'active', 'done', 'dropped'],
      group: ['todo', 'active', 'done', 'dropped'],
      decision: ['proposed', 'deciding', 'ruled', 'moot'],
      // Two done-category names: one for a document that is current and stays
      // editable, one for a finished record.
      doc: ['planned', 'draft', 'living', 'filed', 'retired'],
      // Document words minus the planning tail: born being drawn.
      diagram: ['draft', 'current', 'retired'],
      // Born terminal — a record of what already happened.
      session: ['closed'],
    });
  });

  it('marks exactly the types whose todo nodes are takeable work', () => {
    const actionable = Object.entries(config.types)
      .filter(([, rule]) => rule.actionable)
      .map(([name]) => name)
      .sort();
    // Research is findings and a group is scope: you take a group's children,
    // never the group.
    expect(actionable).toEqual(['bug', 'decision', 'feature', 'spike']);
  });

  it('freezes decisions and nothing else', () => {
    const freezing = Object.entries(config.types)
      .filter(([, rule]) => rule.freezeAtTerminal)
      .map(([name]) => name);
    expect(freezing).toEqual(['decision']);
  });

  it('gives bug feature’s machinery exactly — the difference is purpose', () => {
    // A regression is filed as a bug so the bug-to-feature ratio is a query
    // rather than archaeology. Everything about working one is identical, and
    // this pins that: the day they diverge, someone should have to say why.
    expect(config.types.bug).toEqual(config.types.feature);
  });

  it('gives spike a branch and a worktree, and deliberately no PR', () => {
    // Its code is expected to be discarded; a PR binding would promise it ships.
    const spike = config.types.spike;
    expect(spike?.bindings).toEqual(['branch']);
    expect(spike?.worktree).toBe(true);
    expect(spike?.actionable).toBe(true);
    expect(spike?.session?.prompt).toBe('spike.md');
  });

  it('names a prompt every session-spawning type can actually find', () => {
    for (const [type, rule] of Object.entries(config.types)) {
      if (!rule.session) continue;
      expect(Object.keys(DEFAULT_PROMPTS), type).toContain(rule.session.prompt);
      if (rule.session.closeTemplate) {
        expect(Object.keys(DEFAULT_PROMPTS), type).toContain(rule.session.closeTemplate);
      }
    }
  });

  it('says in the header that purpose alone can justify a type', () => {
    // The old bar — "a type exists only when the app or an agent branches on
    // it" — is the one `bug` would have failed, and it was ruled wrong.
    expect(DEFAULT_CONFIG_YML).not.toMatch(/only when the app or an agent branches on it/);
    expect(DEFAULT_CONFIG_YML).toMatch(/purpose alone is enough/);
  });
});

describe('the spike prompt', () => {
  const prompt = DEFAULT_PROMPTS['spike.md']!;

  it('tells the session its code is throwaway and its output is knowledge', () => {
    expect(prompt).toBeTypeOf('string');
    expect(prompt).toMatch(/thrown away|discarded/);
    expect(prompt).toMatch(/knowledge/);
    // It has to say how to hand that knowledge back, or it lands nowhere.
    expect(prompt).toContain('ork node body {{id}} --stdin');
    expect(prompt).toContain('ork session close');
  });

  it('fills in from the same placeholders as the other session prompts', () => {
    for (const slot of ['{{title}}', '{{body}}', '{{context}}', '{{branch}}']) {
      expect(prompt, slot).toContain(slot);
    }
  });
});

describe('the wayfinder map template', () => {
  const template = DEFAULT_PROMPTS['wayfinder-map.md'];

  it('ships with the data branch, so a map body starts from it', () => {
    expect(template).toBeTypeOf('string');
    expect(template.length).toBeGreaterThan(0);
  });

  it('carries the four sections, in the order a map is filled in', () => {
    const headings = template.split('\n').filter((line) => line.startsWith('## '));
    expect(headings).toEqual([
      '## Destination',
      '## Notes',
      '## Not yet specified',
      '## Out of scope',
    ]);
  });

  it('guides each section in a comment rather than leaving it bare', () => {
    // Every heading is followed by guidance the author reads and then replaces;
    // an unexplained empty section is where a map body goes wrong.
    for (const section of template.split(/^## /m).slice(1)) {
      expect(section, section.split('\n')[0]).toContain('<!--');
    }
  });

  /**
   * The one section wayfinder has upstream and ork deliberately drops. The
   * graph listing of the map's done children IS the index and a resolved
   * ticket's frozen body IS the detail, so a "Decisions so far" list would be a
   * second copy of both — the dual-write hazard this template exists to avoid.
   * The template has to say so, or the next author will add the section back.
   */
  it('has no decision index, and says why', () => {
    expect(template).not.toMatch(/^## Decisions so far/m);
    expect(template).toMatch(/no "Decisions so far" section/);
    expect(template).toMatch(/index/);
  });
});
