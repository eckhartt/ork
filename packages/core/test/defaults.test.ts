import { describe, expect, it } from 'vitest';
import { DEFAULT_PROMPTS } from '../src/defaults.js';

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
