// Synthetic ork-shaped graph: a parent tree plus sparse typed edges, the same
// shape the real canvas will render (nodes/*.md files, `parent` field, inline
// typed edges). Seeded so every run and every engine sees the same graph.

import type { Edge, Node } from "@xyflow/react";

export type NodeKind =
  | "feature"
  | "doc"
  | "research"
  | "session"
  | "group"
  | "decision";

export interface SpikeNodeData extends Record<string, unknown> {
  title: string;
  kind: NodeKind;
}

export type SpikeNode = Node<SpikeNodeData>;

const KINDS: { kind: NodeKind; weight: number }[] = [
  { kind: "feature", weight: 0.3 },
  { kind: "doc", weight: 0.25 },
  { kind: "session", weight: 0.15 },
  { kind: "decision", weight: 0.12 },
  { kind: "research", weight: 0.1 },
  { kind: "group", weight: 0.08 },
];

const EDGE_TYPES: { type: string; color: string }[] = [
  { type: "relates", color: "#6b7280" },
  { type: "implements", color: "#4f8ef7" },
  { type: "supersedes", color: "#e8b34f" },
  { type: "blocks", color: "#e8695f" },
];

const TITLE_WORDS =
  "payment retry logic graph writer queue socket schema canvas layout session close worktree spawn context assembly edge index frontmatter parser branch sync status poller share token planner decomposition".split(
    " ",
  );

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateGraph(
  count: number,
  seed = 0x0442,
): { nodes: SpikeNode[]; edges: Edge[] } {
  const rnd = mulberry32(seed);

  const pickKind = (): NodeKind => {
    let r = rnd();
    for (const k of KINDS) {
      if (r < k.weight) return k.kind;
      r -= k.weight;
    }
    return "doc";
  };

  const title = () => {
    const n = 2 + Math.floor(rnd() * 2);
    const words = Array.from(
      { length: n },
      () => TITLE_WORDS[Math.floor(rnd() * TITLE_WORDS.length)],
    );
    words[0] = words[0][0].toUpperCase() + words[0].slice(1);
    return words.join(" ");
  };

  const nodes: SpikeNode[] = [];
  const edges: Edge[] = [];

  for (let i = 0; i < count; i++) {
    // Phyllotaxis scatter: uniform density at any count, no overlap at 150 px
    // node width. Parent bias toward recent nodes keeps tree edges local-ish.
    const angle = i * 2.399963;
    const radius = 190 * Math.sqrt(i);
    nodes.push({
      id: `n${i}`,
      type: "spike",
      position: {
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
      },
      data: { title: title(), kind: pickKind() },
    });

    if (i > 0) {
      const back = 1 + Math.floor(rnd() * rnd() * Math.min(i, 40));
      const parent = i - back;
      edges.push({
        id: `e-parent-${i}`,
        source: `n${parent}`,
        target: `n${i}`,
        style: { stroke: "#3a4252", strokeWidth: 1.5 },
      });
    }

    // ~18% of nodes carry an extra typed edge, as ork nodes will.
    if (i > 4 && rnd() < 0.18) {
      const et = EDGE_TYPES[Math.floor(rnd() * EDGE_TYPES.length)];
      const target = Math.floor(rnd() * i);
      edges.push({
        id: `e-${et.type}-${i}`,
        source: `n${i}`,
        target: `n${target}`,
        style: { stroke: et.color, strokeWidth: 1.5, opacity: 0.7 },
        animated: et.type === "blocks",
      });
    }
  }

  return { nodes, edges };
}
