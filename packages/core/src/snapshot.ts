import type { Graph } from './graph.js';
import type { NodeFrontmatter, ParseProblem } from './types.js';

/**
 * Wire-format projection of the graph: everything a client needs, with the
 * derived facts computed server-side so no client reimplements derivation.
 */
export interface NodeSnapshot {
  fm: NodeFrontmatter;
  body: string;
  file: string;
  derived: {
    blocked: boolean;
    blockers: string[];
    superseded: boolean;
    supersededBy: string[];
  };
}

export interface GraphSnapshot {
  nodes: NodeSnapshot[];
  problems: ParseProblem[];
}

export function toSnapshot(graph: Graph): GraphSnapshot {
  return {
    nodes: graph.all().map((node) => ({
      fm: node.fm,
      body: node.body,
      file: node.file,
      derived: {
        blocked: graph.isBlocked(node.fm.id),
        blockers: graph.blockers(node.fm.id).map((n) => n.fm.id),
        superseded: graph.isSuperseded(node.fm.id),
        supersededBy: graph.supersededBy(node.fm.id).map((n) => n.fm.id),
      },
    })),
    problems: graph.problems,
  };
}
