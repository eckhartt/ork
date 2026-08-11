import type { OrkNode, ParseProblem } from './types.js';

export interface ReverseEdge {
  from: string;
  type: string;
}

/**
 * In-memory view of the node set with the derived indexes the files don't
 * store: children by parent, reverse edges by target. Derived statuses
 * (blocked, superseded) are computed here and never persisted — stored
 * copies of computable facts drift.
 */
export class Graph {
  readonly nodes = new Map<string, OrkNode>();
  readonly problems: ParseProblem[] = [];
  private childrenIx = new Map<string | null, string[]>();
  private reverseIx = new Map<string, ReverseEdge[]>();

  static fromNodes(nodes: OrkNode[], problems: ParseProblem[] = []): Graph {
    const g = new Graph();
    g.problems.push(...problems);
    for (const node of nodes) g.nodes.set(node.fm.id, node);
    g.reindex();
    return g;
  }

  private reindex(): void {
    this.childrenIx = new Map();
    this.reverseIx = new Map();
    for (const node of this.nodes.values()) {
      const parent = node.fm.parent && this.nodes.has(node.fm.parent) ? node.fm.parent : null;
      const siblings = this.childrenIx.get(parent) ?? [];
      siblings.push(node.fm.id);
      this.childrenIx.set(parent, siblings);
      for (const edge of node.fm.edges ?? []) {
        const rev = this.reverseIx.get(edge.to) ?? [];
        rev.push({ from: node.fm.id, type: edge.type });
        this.reverseIx.set(edge.to, rev);
      }
    }
    // ULID-first sorting makes every listing chronological.
    for (const ids of this.childrenIx.values()) ids.sort();
  }

  get(id: string): OrkNode | undefined {
    return this.nodes.get(id);
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  all(): OrkNode[] {
    return [...this.nodes.values()].sort((a, b) => a.fm.id.localeCompare(b.fm.id));
  }

  /** Children of a node; pass null for roots. Sorted by ULID (chronological). */
  childrenOf(parent: string | null): OrkNode[] {
    return (this.childrenIx.get(parent) ?? []).map((id) => this.nodes.get(id)!);
  }

  outEdges(id: string): { to: string; type: string }[] {
    return this.nodes.get(id)?.fm.edges ?? [];
  }

  reverseEdges(id: string): ReverseEdge[] {
    return this.reverseIx.get(id) ?? [];
  }

  /**
   * Blocked derives from incoming `blocks` edges whose source is still in
   * play (idea | active). Done and archived sources stop blocking.
   */
  blockers(id: string): OrkNode[] {
    return this.reverseEdges(id)
      .filter((e) => e.type === 'blocks')
      .map((e) => this.nodes.get(e.from))
      .filter((n): n is OrkNode => !!n && (n.fm.status === 'idea' || n.fm.status === 'active'));
  }

  isBlocked(id: string): boolean {
    return this.blockers(id).length > 0;
  }

  /** Superseded derives from an incoming `supersedes` edge from a done decision. */
  supersededBy(id: string): OrkNode[] {
    return this.reverseEdges(id)
      .filter((e) => e.type === 'supersedes')
      .map((e) => this.nodes.get(e.from))
      .filter((n): n is OrkNode => !!n && n.fm.type === 'decision' && n.fm.status === 'done');
  }

  isSuperseded(id: string): boolean {
    return this.supersededBy(id).length > 0;
  }

  /** Lineage from the node's parent up to a root. Cycle-safe. */
  ancestors(id: string): OrkNode[] {
    const out: OrkNode[] = [];
    const seen = new Set<string>([id]);
    let current = this.nodes.get(id);
    while (current?.fm.parent) {
      const parent = this.nodes.get(current.fm.parent);
      if (!parent || seen.has(parent.fm.id)) break;
      out.push(parent);
      seen.add(parent.fm.id);
      current = parent;
    }
    return out;
  }

  /** Would setting `parent` on `id` create a cycle? */
  wouldCycle(id: string, parent: string): boolean {
    if (id === parent) return true;
    let current = this.nodes.get(parent);
    const seen = new Set<string>();
    while (current) {
      if (current.fm.id === id) return true;
      if (seen.has(current.fm.id)) return false;
      seen.add(current.fm.id);
      current = current.fm.parent ? this.nodes.get(current.fm.parent) : undefined;
    }
    return false;
  }
}
