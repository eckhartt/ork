import { describe, expect, it } from 'vitest';
import type { ComposedEdge } from './compose.js';
import {
  RELATION_MUTED,
  SPOTLIGHT_DIM,
  SPOTLIGHT_EDGE_Z,
  TREE_EDGE_STYLE,
  flowEdgesOf,
  spotlightOf,
} from './overlay.js';
import type { TreeEdge } from './treeLayout.js';

function relation(source: string, target: string, kind = 'relates', extra: Partial<ComposedEdge> = {}): ComposedEdge {
  return { id: `${source}|${kind}|${target}`, source, target, kind, count: 1, lifted: false, ...extra };
}

/** a — b via blocks, a — c via relates, and d/e off on their own. */
const edges: ComposedEdge[] = [
  relation('a', 'b', 'blocks'),
  relation('c', 'a'),
  relation('d', 'e', 'supersedes'),
];

const structure: TreeEdge[] = [
  { id: 'tree:root>a', source: 'root', target: 'a' },
  { id: 'tree:a>b', source: 'a', target: 'b' },
];

function build(overlay: boolean, emphasised: string | null, pickedEdge: string | null = null) {
  return flowEdgesOf({ structure, edges, pickedEdge, overlay, emphasised });
}

const relationsOf = (out: ReturnType<typeof build>) => out.filter((e) => e.id.includes('|'));
const byId = (out: ReturnType<typeof build>, id: string) => out.find((e) => e.id === id)!;

describe('the spotlight set', () => {
  it('lights the card being asked about and everything its relations reach', () => {
    expect([...spotlightOf(edges, 'a')!].sort()).toEqual(['a', 'b', 'c']);
  });

  it('reaches partners in both directions', () => {
    // `a→b` and `c→a`. Which end the relation is stored on is an accident of
    // whose frontmatter it lives in, and a spotlight that only lit one
    // direction would be answering a question nobody asked.
    expect(spotlightOf(edges, 'a')!.has('b')).toBe(true);
    expect(spotlightOf(edges, 'a')!.has('c')).toBe(true);
  });

  it('lights a card with no relations by itself, rather than lighting nothing', () => {
    // A true answer — "this one touches nothing" — and the reason the resting
    // state is null rather than an empty set.
    expect([...spotlightOf(edges, 'lonely')!]).toEqual(['lonely']);
  });

  it('is null when nobody is asking', () => {
    expect(spotlightOf(edges, null)).toBeNull();
  });

  it('leaves out cards joined only by the tree', () => {
    // `a` is `b`'s parent as well as its blocker, but `root` is only its
    // parent — the spotlight is about relations, and the structure keeps the
    // treatment it always had.
    expect(spotlightOf(edges, 'a')!.has('root')).toBe(false);
  });
});

describe('the relation overlay', () => {
  it('rests muted, unlabelled and beneath the cards', () => {
    for (const edge of relationsOf(build(true, null))) {
      expect(edge.style!.opacity, edge.id).toBe(RELATION_MUTED);
      expect(edge.data, edge.id).toEqual({});
      expect(edge.zIndex, edge.id).toBeUndefined();
    }
  });

  it('brings the asked-about card’s relations to full strength, and only those', () => {
    const out = build(true, 'a');
    for (const id of ['a|blocks|b', 'c|relates|a']) {
      expect(byId(out, id).style!.opacity, id).toBeUndefined();
      expect(byId(out, id).data!.label, id).toBeTruthy();
    }
    // The relation between two cards the spotlight never touched stays down.
    expect(byId(out, 'd|supersedes|e').style!.opacity).toBe(RELATION_MUTED);
  });

  it('lifts a lit relation above the cards, and its label with it', () => {
    const out = build(true, 'a');
    expect(byId(out, 'a|blocks|b').zIndex).toBe(SPOTLIGHT_EDGE_Z);
    expect(byId(out, 'a|blocks|b').data!.elevated).toBe(true);
    // A muted one is still under them, which is where every edge rests.
    expect(byId(out, 'd|supersedes|e').zIndex).toBeUndefined();
    expect(byId(out, 'd|supersedes|e').data!.elevated).toBeUndefined();
  });

  /**
   * The pin the amendment asked for: at rest, tree mode draws exactly what it
   * drew before the spotlight existed. Written out in full rather than compared
   * against another call, so a change that moved both sides still fails.
   */
  it('rests exactly as it did before the spotlight existed', () => {
    expect(build(true, null)).toEqual([
      { id: 'tree:root>a', source: 'root', target: 'a', type: 'floating', style: TREE_EDGE_STYLE },
      { id: 'tree:a>b', source: 'a', target: 'b', type: 'floating', style: TREE_EDGE_STYLE },
      {
        id: 'a|blocks|b',
        source: 'a',
        target: 'b',
        type: 'floating',
        data: {},
        style: {
          stroke: 'oklch(0.6 0.19 25)',
          strokeWidth: 2,
          strokeDasharray: undefined,
          opacity: RELATION_MUTED,
        },
      },
      {
        id: 'c|relates|a',
        source: 'c',
        target: 'a',
        type: 'floating',
        data: {},
        style: {
          stroke: 'oklch(0.5 0.02 260)',
          strokeWidth: 1,
          strokeDasharray: undefined,
          opacity: RELATION_MUTED,
        },
      },
      {
        id: 'd|supersedes|e',
        source: 'd',
        target: 'e',
        type: 'floating',
        data: {},
        style: {
          stroke: 'oklch(0.62 0.15 320)',
          strokeWidth: 1.5,
          strokeDasharray: '6 3',
          opacity: RELATION_MUTED,
        },
      },
    ]);
  });

  it('keeps the tree skeleton at one strength, under everything', () => {
    for (const emphasised of [null, 'a', 'd']) {
      const skeleton = build(true, emphasised).filter((e) => e.id.startsWith('tree:'));
      expect(skeleton).toHaveLength(structure.length);
      for (const edge of skeleton) {
        expect(edge.style, `${emphasised}`).toBe(TREE_EDGE_STYLE);
        expect(edge.zIndex, `${emphasised}`).toBeUndefined();
      }
    }
  });

  it('draws structure before relations, so the relations land on top', () => {
    const out = build(true, null);
    expect(out.slice(0, structure.length).every((e) => e.id.startsWith('tree:'))).toBe(true);
    expect(out.slice(structure.length).every((e) => e.id.includes('|'))).toBe(true);
  });

  it('fades the cards far enough to read past and not so far as to erase', () => {
    // The number itself is a judgement, so it is pinned rather than derived:
    // a title has to stay barely legible or the spotlight costs the reader
    // their place on the map.
    expect(SPOTLIGHT_DIM).toBeGreaterThan(0.15);
    expect(SPOTLIGHT_DIM).toBeLessThan(0.4);
  });

  it('lifts above a selected card, which xyflow puts at 1000', () => {
    // Hovering one card while another is selected still has to draw the
    // hovered card's relations over the selected one.
    expect(SPOTLIGHT_EDGE_Z).toBeGreaterThan(1000);
  });
});

describe('nested mode', () => {
  it('draws every relation at full strength, labelled, under the cards', () => {
    for (const edge of relationsOf(build(false, null))) {
      expect(edge.style!.opacity, edge.id).toBeUndefined();
      expect(edge.data!.label, edge.id).toBeTruthy();
      expect(edge.zIndex, edge.id).toBeUndefined();
      expect(edge.data!.elevated, edge.id).toBeUndefined();
    }
  });

  it('is the exact array it was before the overlay existed', () => {
    // The pin for "nested renders byte-identical with the toggle off". Written
    // out in full rather than compared against another call, so that a change
    // to both sides at once still fails.
    expect(flowEdgesOf({ structure: [], edges, pickedEdge: null, overlay: false, emphasised: null })).toEqual([
      {
        id: 'a|blocks|b',
        source: 'a',
        target: 'b',
        type: 'floating',
        data: { label: 'blocks' },
        style: { stroke: 'oklch(0.6 0.19 25)', strokeWidth: 2, strokeDasharray: undefined },
      },
      {
        id: 'c|relates|a',
        source: 'c',
        target: 'a',
        type: 'floating',
        data: { label: 'relates' },
        style: { stroke: 'oklch(0.5 0.02 260)', strokeWidth: 1, strokeDasharray: undefined },
      },
      {
        id: 'd|supersedes|e',
        source: 'd',
        target: 'e',
        type: 'floating',
        data: { label: 'supersedes' },
        style: { stroke: 'oklch(0.62 0.15 320)', strokeWidth: 1.5, strokeDasharray: '6 3' },
      },
    ]);
  });

  it('still counts a merged relation and dashes a lifted one', () => {
    const merged = [relation('a', 'b', 'blocks', { count: 3, lifted: true })];
    const [edge] = flowEdgesOf({
      structure: [],
      edges: merged,
      pickedEdge: null,
      overlay: false,
      emphasised: null,
    });
    expect(edge!.data!.label).toBe('blocks ×3');
    expect(edge!.style!.strokeDasharray).toBe('4 3');
  });

  it('thickens the relation a popover is standing over', () => {
    const picked = byId(build(false, null, 'a|blocks|b'), 'a|blocks|b');
    expect(picked.style!.strokeWidth).toBe(4);
    expect(byId(build(false, null), 'a|blocks|b').style!.strokeWidth).toBe(2);
  });
});
