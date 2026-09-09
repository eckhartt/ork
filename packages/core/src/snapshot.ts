import { bodyVersion } from './body.js';
import type { Graph } from './graph.js';
import { statusFactsOf, type StatusCategory } from './status.js';
import type { NodeFrontmatter, ParseProblem } from './types.js';

/**
 * The ULID every node file's name starts with. `nodes/<ULID>-<slug>.md` is
 * what `createNode` writes; the prefix is optional only for a file somebody
 * named by hand.
 */
const NODE_FILE_ULID_RE = /^nodes\/([0-9A-Z]{26})-/;

/**
 * What the recency map is keyed by: the ULID in a node file's name, or the
 * whole path when there is none.
 *
 * Keyed by the ULID rather than the path because the path is not stable — a
 * slug change renames the file, and a map keyed by path would read the rename
 * as one node dying and another being born, losing every commit before it. The
 * ULID is the one part of the name nothing may rewrite, so the same node keeps
 * its history across every name it has ever had, with no `--follow` and no
 * rename detection to pay for.
 *
 * A hand-named file falls back to its path, which is the honest answer: it has
 * no stable identity in its name, so it has none here either.
 */
export function activityKeyOf(file: string): string {
  return NODE_FILE_ULID_RE.exec(file)?.[1] ?? file;
}

/**
 * Wire-format projection of the graph: everything a client needs, with the
 * derived facts computed server-side so no client reimplements derivation.
 */
export interface NodeSnapshot {
  fm: NodeFrontmatter;
  /**
   * The canonical body: CRLF normalized, no trailing whitespace, no terminal
   * newline. This is what `parseNodeFile` now returns, so a snapshot's body is
   * byte-identical to the text `bodyVersion` below was computed over.
   */
  body: string;
  /**
   * `body-v1:` plus the SHA-256 of that text — what a save must expect
   * (`01M21W85DD`).
   *
   * On the snapshot rather than in `derived` because it is a fact about the
   * body sitting beside it, not a fact derived from the node's place in the
   * graph. Metadata is excluded from it by construction: a claim taken or a
   * title changed leaves this untouched, which is what lets an editor hold a
   * draft across those edits.
   */
  bodyVersion: string;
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
    /**
     * When this node was last *touched* — the author date, ISO 8601 with the
     * committer's own offset, of the newest commit on the data branch that
     * wrote its file, with its session records' dates rolled in (see
     * `rollUpRecords`). Not when it was created: that is already the ULID.
     *
     * `null` when git knows nothing about the file — a node written but not
     * yet committed, a branch whose log could not be read, or a snapshot built
     * without a recency map at all (`toSnapshot(graph)`, which every pure test
     * of the projection uses). Null is "no recorded activity", so a recency
     * window drops it rather than keeping it: a node nothing has ever touched
     * was not touched in the last seven days either.
     *
     * Compare it by parsing, never as a string: two commits made in different
     * timezones carry different offsets, and `<` on the text would order them
     * by their local wall clocks.
     */
    lastActivity: string | null;
  };
}

export interface GraphSnapshot {
  nodes: NodeSnapshot[];
  problems: ParseProblem[];
}

/**
 * Does this type's nodes count as activity on their parent?
 *
 * Read off the config's `humanAuthored` flag rather than a hardcoded list of
 * type names, for the reason ruling `01kzzjenq0` gave when it put default
 * visibility in config: the taxonomy is data on the data branch, and a repo
 * that names its close-out records something else would find them silently not
 * counting. `humanAuthored: false` is exactly "the app wrote this record of a
 * session that happened" — which under a ticket is the most honest evidence
 * that somebody was there.
 *
 * A graph built with no config rolls nothing up, the same way it reads every
 * status against the legacy vocabulary: a derivation that needs the taxonomy
 * cannot invent one.
 */
function rollsUpToParent(graph: Graph, type: string): boolean {
  return graph.taxonomy?.types[type]?.humanAuthored === false;
}

/** One node's newest touch: the instant, and the text that goes on the wire. */
interface Touch {
  ms: number;
  iso: string;
}

/**
 * Sessions count as activity on their parent: a close-out under a ticket says
 * somebody was there far more honestly than the ticket's own last edit does.
 *
 * **One level only.** A ticket's activity deliberately does not climb to its
 * group — a group fades when all of its children have, which is the whole
 * point of the axis. So this is a single pass over the record nodes, not a
 * walk up the lineage.
 */
function rollUpRecords(graph: Graph, own: ReadonlyMap<string, Touch>): Map<string, Touch> {
  const out = new Map(own);
  for (const node of graph.all()) {
    if (!rollsUpToParent(graph, node.fm.type)) continue;
    const touch = own.get(node.fm.id);
    const parent = node.fm.parent;
    if (touch === undefined || parent === undefined || !graph.has(parent)) continue;
    const held = out.get(parent);
    if (held === undefined || touch.ms > held.ms) out.set(parent, touch);
  }
  return out;
}

/**
 * @param activity Newest commit date per node, keyed by `activityKeyOf` — one
 * `git log` pass over the data branch, built by `lastActivityByNode` and
 * cached beside the graph. Omitted, every node reports `lastActivity: null`,
 * which is what keeps this a pure function of the graph for every caller that
 * has no repository behind it.
 */
export function toSnapshot(
  graph: Graph,
  activity: ReadonlyMap<string, string> = new Map(),
): GraphSnapshot {
  // Parsed once per node, because the roll-up picks a maximum and ISO strings
  // carrying different UTC offsets do not compare as text. The number decides;
  // the text is what goes on the wire, so the two travel together.
  const own = new Map<string, Touch>();
  for (const node of graph.all()) {
    const iso = activity.get(activityKeyOf(node.file));
    if (iso === undefined) continue;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) own.set(node.fm.id, { ms, iso });
  }
  const touched = rollUpRecords(graph, own);

  return {
    nodes: graph.all().map((node) => ({
      fm: node.fm,
      body: node.body,
      bodyVersion: bodyVersion(node.body),
      file: node.file,
      derived: {
        category: graph.categoryOf(node.fm.id),
        archived: statusFactsOf(node.fm).archived,
        blocked: graph.isBlocked(node.fm.id),
        blockers: graph.blockers(node.fm.id).map((n) => n.fm.id),
        superseded: graph.isSuperseded(node.fm.id),
        supersededBy: graph.supersededBy(node.fm.id).map((n) => n.fm.id),
        lastActivity: touched.get(node.fm.id)?.iso ?? null,
      },
    })),
    problems: graph.problems,
  };
}
