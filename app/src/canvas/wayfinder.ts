import type { GraphSnapshot, NodeSnapshot, OrkConfig } from '@ork/core/types';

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
 * The wayfinder ticket type: one open question, resolved in one session, frozen
 * at done. Frontier is a statement about tickets specifically — a `feature`
 * with nothing blocking it is not a question anybody can answer — so the type
 * is named here, once, rather than inferred from a config field that happens to
 * correlate today.
 */
export const TICKET_TYPE = 'decision';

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
   * An open question nothing is holding up: the work that could start now.
   * A ticket that is claimed has moved to `active` and left the frontier, so
   * "unclaimed" needs no separate test.
   */
  frontier: boolean;
  /**
   * How many still-open blockers point at this node — the count the card shows.
   * Zero is "not blocked". Blockers that reached done or archived have stopped
   * blocking and are already out of `derived.blockers`, which is computed
   * server-side so that no client re-derives it and disagrees.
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

export function facetsOf(snap: NodeSnapshot): NodeFacets {
  const frontier =
    snap.fm.type === TICKET_TYPE && snap.fm.status === 'idea' && !snap.derived.blocked;
  return {
    frontier,
    blockedBy: snap.derived.blockers.length,
    needsMe: frontier && flagged(snap.fm.meta?.[HITL_KEY]),
  };
}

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
