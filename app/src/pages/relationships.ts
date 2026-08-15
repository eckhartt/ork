import type { GraphSnapshot, NodeSnapshot } from '@ork/core/types';
import { buildTree } from '../canvas/tree.js';
import { ROOT, shortId } from '../data/graph.js';

/**
 * Every relation a node has, in the order a person reads them, named the way a
 * person names them.
 *
 * The panel used to answer "what is this connected to?" with a grid of bare
 * ULIDs under the edge type that produced them, and only in the outgoing
 * direction — so the two questions people actually ask, *what is blocking me*
 * and *who depends on this*, were the two the surface could not answer. This
 * module answers both from one snapshot: containment first (the parent, then
 * the children), then every edge kind in both directions, each entry carrying
 * the other node's title.
 *
 * Pure and snapshot-in, so the panel can memo it against the snapshot object
 * the connection replaces wholesale on every broadcast, and so the ordering
 * rules below are testable without a canvas or a daemon.
 */

/** The other end of one relation, ready to render. */
export interface RelationshipEntry {
  /** The target's full id — what a click hands back to the panel. */
  id: string;
  /**
   * What the row says. The target's title, or — when the graph has no such
   * node — its short id, because a full ULID is not a name and the one thing
   * this surface must never do is show a bare one where a title belongs.
   */
  title: string;
  /** The target's node type, for the row's colour. Null when unknown. */
  type: string | null;
  archived: boolean;
  /**
   * False for an id the graph does not know: a stale ULID left in an edge
   * after the node it pointed at went away. Such a row renders inert — a dead
   * link is worse than a plain fact.
   */
  known: boolean;
}

/** One heading and the rows under it. Never empty: empty groups are omitted. */
export interface RelationshipGroup {
  /** Stable key — `parent`, `children`, `edge:blocks:in`. */
  key: string;
  /** The heading as written: `parent`, `blocked by`, `mentions (incoming)`. */
  heading: string;
  /** Always `entries.length`; the heading carries it. */
  count: number;
  entries: RelationshipEntry[];
}

export type RelationDirection = 'out' | 'in';

/**
 * How each edge kind reads in each direction.
 *
 * Emphatically **not** the list of legal edge kinds — that lives in the repo's
 * `config.yml` and grows without this file's permission. This is a table of
 * English for the kinds the seed config ships, and every kind not in it still
 * gets a group through the fallback below. A kind removed from config simply
 * stops appearing in data; a kind added to config appears immediately, with a
 * plainer heading, which is the failure this table is allowed to have.
 *
 * `relates` names itself in both directions because the relation is symmetric:
 * there is no "related by". Two identical labels are the signal `relationships`
 * uses to fold that kind's two directions into one list.
 */
const DIRECTION_LABELS: Record<string, { out: string; in: string }> = {
  blocks: { out: 'blocks', in: 'blocked by' },
  supersedes: { out: 'supersedes', in: 'superseded by' },
  implements: { out: 'implements', in: 'implemented by' },
  relates: { out: 'relates', in: 'relates' },
};

/**
 * The heading for one kind in one direction.
 *
 * The fallback is deliberately dull. An unknown kind is a word this file has
 * never seen — it may be a verb (`mentions`), a noun (`duplicate`), or a phrase
 * with a hyphen — and there is no rule that turns an arbitrary word into its
 * passive. So outgoing prints the word itself and incoming marks the direction
 * beside it, which is never wrong for any word config can hold.
 */
export function directionLabel(kind: string, direction: RelationDirection): string {
  const known = DIRECTION_LABELS[kind];
  if (known) return direction === 'out' ? known.out : known.in;
  return direction === 'out' ? kind : `${kind} (incoming)`;
}

/**
 * Kind order: the labelled kinds in the order the table names them, then
 * everything else alphabetically. Which is to say the headings a reader has
 * learned stay put as config grows, and a new kind lands in a predictable
 * place rather than wherever the data happened to mention it first.
 */
const LABELLED_ORDER = Object.keys(DIRECTION_LABELS);

function orderKinds(kinds: Iterable<string>): string[] {
  const rank = (kind: string): number => {
    const at = LABELLED_ORDER.indexOf(kind);
    return at === -1 ? LABELLED_ORDER.length : at;
  };
  return [...new Set(kinds)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function entryFor(id: string, byId: Map<string, NodeSnapshot>): RelationshipEntry {
  const node = byId.get(id);
  if (!node) return { id, title: shortId(id), type: null, archived: false, known: false };
  return {
    id,
    title: node.fm.title,
    type: node.fm.type,
    archived: node.derived.archived,
    known: true,
  };
}

/**
 * A group, or null when it holds nothing.
 *
 * Duplicates collapse on the way through: the store refuses a second identical
 * edge, but a hand-edited file can hold one, and the same node listed twice
 * under one heading reads as a bug in the panel rather than a bug in the file.
 */
function groupOf(
  key: string,
  heading: string,
  entries: RelationshipEntry[],
): RelationshipGroup | null {
  const seen = new Set<string>();
  const unique = entries.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
  if (unique.length === 0) return null;
  return { key, heading, count: unique.length, entries: unique };
}

function append(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Containment: the effective parent, the one the canvas draws this node inside.
 *
 * Reading the tree rather than `fm.parent` keeps the panel and the canvas
 * telling one story — `buildTree` re-roots a node whose declared parent is a
 * cycle, and a panel that ignored that would offer a parent link the canvas
 * disagrees with. The one thing the tree throws away is a declared parent the
 * graph does not know, which is a real relation and a broken one, so it comes
 * back here as an inert row.
 */
function parentIdOf(node: NodeSnapshot, tree: ReturnType<typeof buildTree>): string | null {
  const effective = tree.parentOf.get(node.fm.id);
  if (effective && effective !== ROOT) return effective;
  const declared = node.fm.parent;
  if (declared && declared !== node.fm.id && !tree.byId.has(declared)) return declared;
  return null;
}

/**
 * Every relation of `id`, grouped and ordered.
 *
 * Containment leads because it is where a node lives; edges follow, each kind
 * outgoing before incoming. Outgoing entries keep the order the frontmatter
 * declares them in — an author's order carries meaning — and incoming entries,
 * which have no author, sort by title so the list does not reshuffle when the
 * daemon reorders its nodes.
 *
 * An id the snapshot does not hold yields no groups at all rather than a
 * throw: the panel only ever asks about a node it is already rendering, so
 * this is the defensive branch, not a case.
 */
export function relationships(id: string, snapshot: GraphSnapshot): RelationshipGroup[] {
  const tree = buildTree(snapshot);
  const self = tree.byId.get(id);
  if (!self) return [];

  const groups: (RelationshipGroup | null)[] = [];

  const parent = parentIdOf(self, tree);
  groups.push(groupOf('parent', 'parent', parent ? [entryFor(parent, tree.byId)] : []));
  groups.push(
    groupOf(
      'children',
      'children',
      (tree.childrenOf.get(id) ?? []).map((child) => entryFor(child.fm.id, tree.byId)),
    ),
  );

  const outgoing = new Map<string, string[]>();
  for (const edge of self.fm.edges ?? []) append(outgoing, edge.type, edge.to);

  // The backlink scan: one pass over every node's edges. A node's own edges are
  // skipped so a self-edge is one row (outgoing) rather than two.
  const incoming = new Map<string, string[]>();
  for (const other of snapshot.nodes) {
    if (other.fm.id === id) continue;
    for (const edge of other.fm.edges ?? []) {
      if (edge.to === id) append(incoming, edge.type, other.fm.id);
    }
  }
  const byTitle = (a: string, b: string): number => {
    const left = tree.byId.get(a)?.fm.title ?? '';
    const right = tree.byId.get(b)?.fm.title ?? '';
    return left.localeCompare(right) || a.localeCompare(b);
  };
  for (const ids of incoming.values()) ids.sort(byTitle);

  for (const kind of orderKinds([...outgoing.keys(), ...incoming.keys()])) {
    const out = outgoing.get(kind) ?? [];
    const back = incoming.get(kind) ?? [];
    const labelOut = directionLabel(kind, 'out');
    const labelIn = directionLabel(kind, 'in');
    if (labelOut === labelIn) {
      // Symmetric: one heading, one list, the node listed once however many
      // ends of the relation it happens to be written on.
      groups.push(
        groupOf(`edge:${kind}`, labelOut, [...out, ...back].map((to) => entryFor(to, tree.byId))),
      );
    } else {
      groups.push(groupOf(`edge:${kind}:out`, labelOut, out.map((to) => entryFor(to, tree.byId))));
      groups.push(groupOf(`edge:${kind}:in`, labelIn, back.map((to) => entryFor(to, tree.byId))));
    }
  }

  return groups.filter((group): group is RelationshipGroup => group !== null);
}
