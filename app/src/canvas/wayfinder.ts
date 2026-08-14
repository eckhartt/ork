import {
  isClaimed,
  isTakeable,
  type GraphSnapshot,
  type NodeSnapshot,
  type OrkConfig,
} from '@ork/core/types';

/**
 * The planning states the canvas draws and the graph never stores.
 *
 * The ruling this file exists to keep: stored facts live in `meta:`, derived
 * states are computed. A `frontier: true` written into frontmatter would be
 * wrong the moment the blocker it depends on is closed by someone else, and
 * nothing would be watching — so nothing here is ever written down. Every
 * function below is a pure function of one snapshot node, recomputed from
 * scratch on every broadcast.
 *
 * It is deliberately not in `autoLayout`. The layout stays blind to what an
 * edge *means* — it spaces boxes, and a test pins that by laying out an
 * invented edge kind and requiring the same result as `blocks`. Reading the
 * kind here, to decide what a card looks like, is the other thing entirely.
 */

/**
 * The `meta:` flag for a ticket only a person can resolve — a taste call, an
 * approval, something with no right answer to look up.
 *
 * The one meta key this file names, and it is named because the *state* is
 * defined in terms of it, not because the canvas wanted to draw it. Keys that
 * are merely worth seeing go through `chips:` in the config instead, and no
 * code knows what they are.
 */
export const HITL_KEY = 'hitl';

/**
 * `hitl: yes` as written, plus the two ways someone will write it by accident.
 * YAML 1.2 reads bare `yes` as the string it looks like, but a config written
 * `hitl: true` parses as a boolean, and a flag that silently meant nothing
 * because of the quoting is the kind of thing nobody finds.
 */
function flagged(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  const text = value.trim().toLowerCase();
  return text === 'yes' || text === 'true';
}

export interface NodeFacets {
  /**
   * Takeable work: what an agent asking for the frontier would actually be
   * handed. Core's `isTakeable` decides it — an actionable type at a
   * todo-category status, unblocked, unclaimed, unarchived — so the accent on
   * screen and `ork frontier` cannot mean two different things.
   */
  frontier: boolean;
  /**
   * How many still-open blockers point at this node — the count the card shows.
   * Zero is "not blocked". A blocker that reached a terminal category or was
   * archived has stopped blocking and is already out of `derived.blockers`,
   * which is computed server-side so that no client re-derives it and
   * disagrees.
   */
  blockedBy: number;
  /**
   * Flagged for a person *and* actually startable — an intersection, not the
   * flag on its own. A `hitl` ticket three blockers deep is not something
   * anybody can act on today, and a view that put it in front of you every
   * session is a view you stop reading.
   */
  needsMe: boolean;
}

/**
 * The facets of one node, against the repo's live config.
 *
 * The frontier test is core's, imported rather than restated. It used to be a
 * local sentence — decision type, `idea` status, nothing blocking — which was
 * the same question answered differently on the two sides of the wire: the
 * canvas offered claimed and archived work, because it tested neither. Calling
 * the shared predicate widens the accent from decisions to every actionable
 * type (feature, bug, spike, decision) and narrows it by the two tests it was
 * missing. Both are the ruled definition, not a change of mind about it.
 *
 * Without a config — before the daemon's hello — nothing is takeable, because
 * which types are actionable and which names are `todo` are facts only the
 * config carries. The accent appears with the first broadcast.
 */
export function facetsOf(snap: NodeSnapshot, config: OrkConfig | null): NodeFacets {
  const frontier =
    config !== null &&
    isTakeable(
      {
        type: snap.fm.type,
        status: snap.fm.status,
        // The snapshot's own answer on either data format — the flag on
        // migrated nodes, the legacy status on nodes that predate it — so the
        // canvas never re-derives the axis it is filtering on.
        archived: snap.derived.archived,
        blocked: snap.derived.blocked,
        claimed: isClaimed(snap.fm.meta),
      },
      config,
    );
  return {
    frontier,
    blockedBy: snap.derived.blockers.length,
    needsMe: frontier && flagged(snap.fm.meta?.[HITL_KEY]),
  };
}

/**
 * Every card's facets, in one pass over the snapshot.
 *
 * Computed once per broadcast and handed to everything that needs them, for the
 * reason `chipsBySnapshot` exists: the size estimate reserves a row for the
 * "needs you" chip before anything is drawn, and the card then draws it. Two
 * consumers deriving the same answer from two copies of the config is how they
 * come to disagree, and a card that draws one more chip than its box was
 * measured for hangs out through the bottom of its group.
 *
 * Dense rather than sparse: every node has facets, and a missing entry would
 * silently read as "not on the frontier".
 */
export function facetsBySnapshot(
  snapshot: GraphSnapshot,
  config: OrkConfig | null,
): Map<string, NodeFacets> {
  const out = new Map<string, NodeFacets>();
  for (const snap of snapshot.nodes) out.set(snap.fm.id, facetsOf(snap, config));
  return out;
}

/**
 * How many nodes on the whole graph need a person right now — the number the
 * dock badge carries.
 *
 * Read straight off the snapshot, on purpose. The canvas's view of the same
 * facet is narrowed by focus, filters and the hidden-by-default types, and a
 * badge that followed the view would go quiet whenever the owner happened to
 * be looking somewhere else — which is exactly when it is needed. The badge
 * answers "does the graph want me", not "does the screen show it", so nothing
 * about filter state can reach this function: it does not take any.
 *
 * The predicate is `facetsOf`'s, not a restatement — the count and the amber
 * accents are one derivation, so the dock can never claim work the cards do
 * not light. Archived and claimed nodes are already out, because takeability
 * excludes them; before the daemon's hello nothing is takeable and the count
 * is zero, exactly as the accents behave.
 */
export function needsMeCount(snapshot: GraphSnapshot, config: OrkConfig | null): number {
  let count = 0;
  for (const snap of snapshot.nodes) if (facetsOf(snap, config).needsMe) count += 1;
  return count;
}

/** What a node's facets are when nobody has computed them: nothing is on the
 *  frontier, and the blocked count still comes off the snapshot. */
export function noFacets(snap: NodeSnapshot): NodeFacets {
  return { frontier: false, blockedBy: snap.derived.blockers.length, needsMe: false };
}

/** Nothing computed. Shared so an unresolved composition is not an allocation. */
export const NO_FACETS: ReadonlyMap<string, NodeFacets> = new Map();

// ── config-driven meta chips ─────────────────────────────────────────────

/** One `meta:` entry, as the card draws it. */
export interface MetaChip {
  key: string;
  value: string;
}

/**
 * A meta value as a chip's worth of text.
 *
 * Primitives are themselves. Anything else is a mapping or a list, which is not
 * chip material but is also not something to drop silently — a key the config
 * asked for and the node carries has to appear — so it goes on compactly and the
 * card truncates it. `JSON.stringify` cannot loop here: the snapshot arrived as
 * JSON over the wire, so there is nothing cyclic left in it.
 */
function chipText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value) ?? '';
}

/**
 * The chips one card draws: the meta keys this node's *type* asks for, in the
 * order the config lists them, filtered to the ones this node actually carries.
 *
 * No meta key is named here or anywhere else in the app. The canvas draws
 * whatever the repo's config.yml declares, which is the whole point — `meta:` is
 * the schema's one open surface, and the alternative to this is a code change
 * every time a repo invents a key worth seeing.
 */
export function metaChips(snap: NodeSnapshot, config: OrkConfig | null): MetaChip[] {
  const keys = config?.types[snap.fm.type]?.chips;
  const meta = snap.fm.meta;
  if (!keys || keys.length === 0 || !meta) return [];
  const out: MetaChip[] = [];
  for (const key of keys) {
    const value = meta[key];
    // A key the node does not carry draws nothing. `null` counts as absent:
    // `claimed:` with nothing after it is YAML for "this key is empty", and a
    // chip reading "claimed: null" would say the opposite of what it means.
    if (value === undefined || value === null) continue;
    const text = chipText(value);
    if (text.length > 0) out.push({ key, value: text });
  }
  return out;
}

/** Nothing to draw. Shared so an unconfigured card is not a fresh allocation. */
export const NO_CHIPS: readonly MetaChip[] = [];

/**
 * Every card's chips, in one pass over the snapshot.
 *
 * Sparse on purpose — only nodes with at least one chip are in it — so a repo
 * that configures none gets an empty map, every lookup misses, and the canvas
 * behaves exactly as it did before this existed.
 *
 * Computed once per broadcast rather than per card because two independent
 * consumers need the same answer: the layout engine sizes boxes from the chip
 * count before anything is drawn, and the card then draws these very chips. A
 * card that renders one more chip than the box was measured for is a card
 * hanging out through the bottom of its group.
 */
export function chipsBySnapshot(
  snapshot: GraphSnapshot,
  config: OrkConfig | null,
): Map<string, MetaChip[]> {
  const out = new Map<string, MetaChip[]>();
  if (!config) return out;
  for (const snap of snapshot.nodes) {
    const chips = metaChips(snap, config);
    if (chips.length > 0) out.set(snap.fm.id, chips);
  }
  return out;
}
