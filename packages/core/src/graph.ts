import type { OrkConfig } from './config.js';
import { isInPlay, statusCategory, statusFactsOf, type StatusCategory } from './status.js';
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
  /**
   * The taxonomy the derived statuses are read against — a status name means
   * nothing without the type that declared it. A graph built without one reads
   * every type as unmigrated, which is what the legacy vocabulary is for.
   */
  private config: OrkConfig | undefined;

  static fromNodes(nodes: OrkNode[], problems: ParseProblem[] = [], config?: OrkConfig): Graph {
    const g = new Graph();
    g.config = config;
    g.problems.push(...problems);
    g.absorb(nodes);
    g.evictParentCycles();
    g.reindex();
    return g;
  }

  /**
   * Insert nodes, at most one per id. Two files claiming the same id used to
   * be a silent last-writer-wins decided by directory read order: the
   * shadowed file stayed committed and invisible, ready to resurrect stale
   * content the day the winner was renamed. The lowest path now wins — an
   * arbitrary rule, but one that does not depend on read order — and every
   * shadowed file is reported, so a load with no problems guarantees that
   * ids are unique across the branch.
   */
  private absorb(nodes: OrkNode[]): void {
    const claims = new Map<string, OrkNode[]>();
    for (const node of nodes) {
      const claimants = claims.get(node.fm.id);
      if (claimants) claimants.push(node);
      else claims.set(node.fm.id, [node]);
    }
    for (const [id, claimants] of claims) {
      claimants.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
      const [winner, ...shadowed] = claimants as [OrkNode, ...OrkNode[]];
      this.nodes.set(id, winner);
      for (const loser of shadowed) {
        this.problems.push({
          file: loser.file,
          message:
            `duplicate node id ${id}: ${winner.file} also declares it and wins (lowest path) — ` +
            `this file is shadowed and must be given a new id or removed`,
        });
      }
    }
  }

  /**
   * Drop nodes whose parent chain loops, reporting each as a parse problem.
   * A node in a parent cycle is unreachable from any root — childrenOf(null)
   * omits it — and once loaded it wedges: every later mutation, archive
   * included, trips patchNode's cycle guard. Keeping it in the map would
   * leave a node that exists on disk and in no listing, so it leaves the
   * graph the way any other unparsable file does, loudly.
   */
  private evictParentCycles(): void {
    const walked = new Set<string>();
    const cycles: string[][] = [];

    for (const start of this.nodes.keys()) {
      if (walked.has(start)) continue;
      const path: string[] = [];
      const onPath = new Set<string>();
      let current: string | undefined = start;
      while (current !== undefined && !walked.has(current)) {
        path.push(current);
        onPath.add(current);
        walked.add(current);
        const parent: string | undefined = this.nodes.get(current)!.fm.parent;
        current = parent !== undefined && this.nodes.has(parent) ? parent : undefined;
        if (current !== undefined && onPath.has(current)) {
          // Rotate to the smallest id so the reported loop is stable
          // whatever order the files were read in.
          const loop = path.slice(path.indexOf(current));
          const pivot = loop.indexOf(loop.reduce((a, b) => (a < b ? a : b)));
          cycles.push([...loop.slice(pivot), ...loop.slice(0, pivot)]);
          break;
        }
      }
    }

    cycles.sort((a, b) => a[0]!.localeCompare(b[0]!));
    for (const cycle of cycles) {
      const loop = [...cycle, cycle[0]!].join(' → ');
      for (const id of cycle) {
        this.problems.push({
          file: this.nodes.get(id)!.file,
          message: `node ${id} is in a parent cycle (${loop}) — no rooted listing can reach it`,
        });
        this.nodes.delete(id);
      }
    }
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

  /**
   * The taxonomy this graph was built against, for the derivations that need
   * more of a type than its status names — `humanAuthored`, say. Read-only and
   * undefined on a graph built without one, exactly as `categoryOf` behaves:
   * a derivation that needs the config cannot invent one.
   */
  get taxonomy(): OrkConfig | undefined {
    return this.config;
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
   * What a node's status *means*, read against the type that declared it. The
   * graph holds the config, so this is the only place that can answer it — and
   * answering it here is what lets the snapshot carry the category outward, so
   * that no client re-implements the name-to-category mapping and none of them
   * can disagree about it.
   *
   * Undefined only for a name the type does not declare, which the validator
   * has already reported as a problem.
   */
  categoryOf(id: string): StatusCategory | undefined {
    const node = this.nodes.get(id);
    if (!node) return undefined;
    return statusCategory(node.fm.type, node.fm.status, this.config);
  }

  /**
   * Blocked derives from incoming `blocks` edges whose source is still in play:
   * a todo- or active-category status, not archived. A blocker that reached
   * either terminal category — finished or dropped — stops blocking, whatever
   * its type happens to call that state.
   */
  blockers(id: string): OrkNode[] {
    return this.reverseEdges(id)
      .filter((e) => e.type === 'blocks')
      .map((e) => this.nodes.get(e.from))
      .filter((n): n is OrkNode => !!n && isInPlay(statusFactsOf(n.fm), this.config));
  }

  isBlocked(id: string): boolean {
    return this.blockers(id).length > 0;
  }

  /**
   * Superseded derives from an incoming `supersedes` edge whose source has
   * actually succeeded — a done-category status, in whatever words the source's
   * own type uses: `ruled` for a decision, `living` or `filed` for a doc, `done`
   * for the rest.
   *
   * The source's type is not consulted. A spec replaces a spec and a doc
   * replaces a doc at least as often as a decision replaces a decision, and the
   * edge means the same thing every time. What the edge does not mean on its
   * own is that the replacement has happened: it is wired when the successor is
   * drafted, by design. So a draft successor supersedes nothing, and one that
   * is dropped or ruled moot goes back to superseding nothing — with no edge
   * removed to say so. Same liveness pattern as blockers, for the same reason:
   * a fact this derivable should never need edge surgery.
   */
  supersededBy(id: string): OrkNode[] {
    return this.reverseEdges(id)
      .filter((e) => e.type === 'supersedes')
      .map((e) => this.nodes.get(e.from))
      .filter(
        (n): n is OrkNode => !!n && statusCategory(n.fm.type, n.fm.status, this.config) === 'done',
      );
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
