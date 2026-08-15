import {
  STATUS_CATEGORIES,
  isTerminalCategory,
  statusesOf,
  type NodeSnapshot,
  type OrkConfig,
  type StatusCategory,
} from '@ork/core/types';

/**
 * The repo's live status taxonomy, as the app reads it.
 *
 * Statuses are two layers now: each type declares its own ordered list of
 * **names** in config, and every name maps to one of four fixed **categories**.
 * Nothing in this app may name a status — the words belong to the repo's
 * `config.yml`, and the last time they were written into the source there were
 * four of them in three different files, all of which had to be found and
 * changed together.
 *
 * So this is the one place the app turns the config into vocabulary: what the
 * panel's picker offers, what the status facet lists, and whether a node is
 * frozen. Everything here is a pure function of a snapshot node plus the config
 * the daemon sent on hello, and nothing here decides what anything looks like —
 * colour is `canvas/palette.ts`, and it keys on category, not on these names.
 */

/** One entry in the panel's status picker. */
export interface StatusOption {
  name: string;
  /**
   * False for the node's own status when its type does not declare that name —
   * a node the validator has already reported as a problem. It is offered
   * anyway: a `<select>` whose value is not among its options renders as blank,
   * which would have the panel quietly misreport what the file says.
   */
  declared: boolean;
}

/**
 * Exactly the names this node's type declares, in declaration order — plus the
 * node's own status at the end when that is not one of them.
 *
 * `statusesOf` falls back to the pre-rework vocabulary for a type whose config
 * entry declares no list, so a panel opened on an unmigrated data branch offers
 * that branch's real words rather than nothing at all.
 */
export function statusOptionsFor(node: NodeSnapshot, config: OrkConfig | null): StatusOption[] {
  const declared = statusesOf(node.fm.type, config ?? undefined).map((status) => ({
    name: status.name,
    declared: true,
  }));
  if (declared.some((option) => option.name === node.fm.status)) return declared;
  return [...declared, { name: node.fm.status, declared: false }];
}

/**
 * A frozen node refuses every edit but one. The rule is the type's
 * `freezeAtTerminal` marker in config against the node's status *category*, so
 * it fires at `done` and at `dropped` alike — a moot decision is as settled as
 * a ruled one, and the reason the config key stopped being called
 * `freezeAtDone`.
 *
 * The category is read off the snapshot rather than recomputed from the name:
 * the daemon already answered that question, and a second derivation here is a
 * second thing to disagree with core about.
 *
 * The exception, deliberately not handled here: archiving and restoring stay
 * legal on a frozen node, so the panel's archive control is not gated on this.
 */
export function isFrozen(node: NodeSnapshot, config: OrkConfig | null): boolean {
  return (
    config?.types[node.fm.type]?.freezeAtTerminal === true &&
    isTerminalCategory(node.derived.category)
  );
}

/**
 * A record the app writes for itself — a session, today — rather than one a
 * person authored. The store refuses every hand-written change to one, so
 * anything that offers such a change is offering a write that comes back an
 * error: the panel's edit mode, and the node menu's status submenu.
 *
 * `humanAuthored: false` in config is the marker, and reading it here rather
 * than naming the type is the whole point — the app knows about the property,
 * never about which types happen to have it.
 */
export function isAppAuthored(node: NodeSnapshot, config: OrkConfig | null): boolean {
  return config?.types[node.fm.type]?.humanAuthored === false;
}

/** The status facet's options for one category. */
export interface StatusFacetGroup {
  category: StatusCategory;
  /** Every name in this category that some type in this repo declares. */
  names: string[];
}

/**
 * The status facet's options: every status name declared anywhere in this
 * repo's config, grouped by category and never invented here.
 *
 * The facet selects by **name**, and these are names — a checkbox reading
 * `filed` that also matched `living` would be a control that does not do what
 * it says. What the grouping adds is the thing a name alone cannot say: that a
 * doc's `filed` and a feature's `done` are the same state under two words, so
 * the two sit together under one heading and take one colour. Cross-type
 * questions asked by category alone ("everything dropped") are the CLI's
 * `--category` filter; here the category is how you *find* the names.
 *
 * A category no type uses is dropped rather than shown empty. Types that
 * declare no list of their own contribute the legacy vocabulary, which is what
 * keeps the facet usable against an unmigrated branch.
 */
export function statusFacetGroups(config: OrkConfig | null): StatusFacetGroup[] {
  if (!config) return [];
  const byCategory = new Map<StatusCategory, string[]>();
  for (const type of Object.keys(config.types)) {
    for (const status of statusesOf(type, config)) {
      const names = byCategory.get(status.category);
      if (!names) byCategory.set(status.category, [status.name]);
      else if (!names.includes(status.name)) names.push(status.name);
    }
  }
  // Core's own category order, which is the lifecycle's: a menu read top to
  // bottom is a node's life read start to finish.
  return STATUS_CATEGORIES.filter((category) => byCategory.has(category)).map((category) => ({
    category,
    names: byCategory.get(category)!,
  }));
}
