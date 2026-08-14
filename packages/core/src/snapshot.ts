import type { Graph } from './graph.js';
import { statusFactsOf, type StatusCategory } from './status.js';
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
    /**
     * What the status name means. Carried so that cross-type questions —
     * everything unfinished, everything dropped — are answerable from the
     * snapshot alone, and so that no client has to learn that a doc's `living`
     * and a decision's `ruled` are the same category.
     *
     * Undefined only for a name the node's type does not declare, which the
     * validator has already reported as a problem.
     */
    category: StatusCategory | undefined;
    /**
     * The archived axis. On migrated data this is the frontmatter flag; on an
     * unmigrated branch it still comes off the legacy `archived` status, and a
     * client reading this rather than the status is correct either way.
     */
    archived: boolean;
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
        category: graph.categoryOf(node.fm.id),
        archived: statusFactsOf(node.fm).archived,
        blocked: graph.isBlocked(node.fm.id),
        blockers: graph.blockers(node.fm.id).map((n) => n.fm.id),
        superseded: graph.isSuperseded(node.fm.id),
        supersededBy: graph.supersededBy(node.fm.id).map((n) => n.fm.id),
      },
    })),
    problems: graph.problems,
  };
}
