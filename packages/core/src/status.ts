import type { OrkConfig } from './config.js';
import { CLAIM_KEY, CLAIM_TOKEN_KEY } from './types.js';

/**
 * The status taxonomy, both layers.
 *
 * A node's status has a **name** its type declares in config, and every name
 * maps to one of four fixed **categories**. Names are for humans and differ per
 * type — a decision is `ruled`, a doc is `filed`, a feature is `done`. Code
 * branches on the category, never on the name, so renaming a status in config
 * cannot change behavior.
 *
 * Everything here is a pure function of a node's fields plus the config, which
 * is why it lives on the browser-safe subpath: the CLI and the canvas import
 * the same takeability predicate rather than each writing their own, which is
 * how they came to disagree about the frontier in the first place.
 */

export const STATUS_CATEGORIES = ['todo', 'active', 'done', 'dropped'] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

/** The two categories a node stops at. `freezeAtTerminal` fires on both. */
export const TERMINAL_CATEGORIES: readonly StatusCategory[] = ['done', 'dropped'];

/** One entry of a type's ordered `statuses:` list. */
export interface StatusDecl {
  name: string;
  category: StatusCategory;
}

/**
 * TRANSITIONAL. The pre-rework flat status list, still the vocabulary of any
 * type whose config entry declares no `statuses:` — every type on a data branch
 * that has not been migrated yet. It goes with the migration.
 *
 * `archived` stays in it because unmigrated node files hold it as a status —
 * that is what the word meant before it became a flag, and those files must
 * still parse. No type that declares its own statuses accepts the name, so on
 * migrated data the entry is unreachable and the flag is the only archive
 * mechanism there.
 */
export const LEGACY_ARCHIVED_STATUS = 'archived';
export const LEGACY_STATUSES: readonly StatusDecl[] = [
  { name: 'idea', category: 'todo' },
  { name: 'active', category: 'active' },
  { name: 'done', category: 'done' },
  { name: LEGACY_ARCHIVED_STATUS, category: 'dropped' },
];

/** TRANSITIONAL: reads the archived axis off an unmigrated node's status. */
export function isArchivedStatus(status: string): boolean {
  return status === LEGACY_ARCHIVED_STATUS;
}

/**
 * The statuses a type declares, in declaration order. Never empty, so every
 * function below is total: `parseConfig` refuses an empty list, but a config
 * built in code rather than parsed has no such gate, and a type with no
 * vocabulary would otherwise crash the lookups rather than fail its own load.
 */
export function statusesOf(type: string, config?: OrkConfig): readonly StatusDecl[] {
  const declared = config?.types[type]?.statuses;
  return declared && declared.length > 0 ? declared : LEGACY_STATUSES;
}

/** The legal status names for a type — what an error message lists. */
export function statusNames(type: string, config?: OrkConfig): string[] {
  return statusesOf(type, config).map((s) => s.name);
}

/** A new node of this type is born here: the first name declared. */
export function defaultStatus(type: string, config?: OrkConfig): string {
  return statusesOf(type, config)[0]!.name;
}

/**
 * The category a status maps to, or undefined if the name belongs to no
 * vocabulary this type knows. The legacy table is consulted second so that a
 * derivation never crashes on a node the validator already reported — and so
 * that `archived` resolves to `dropped` while it is still a status.
 */
export function statusCategory(
  type: string,
  status: string,
  config?: OrkConfig,
): StatusCategory | undefined {
  const declared = statusesOf(type, config).find((s) => s.name === status);
  if (declared) return declared.category;
  return LEGACY_STATUSES.find((s) => s.name === status)?.category;
}

export function isTerminalCategory(category: StatusCategory | undefined): boolean {
  return category !== undefined && TERMINAL_CATEGORIES.includes(category);
}

/**
 * The types the config hides from default listings, in declaration order.
 *
 * The other visibility axis beside `archived`: a `hiddenByDefault` type is a
 * filter that starts engaged — on the canvas as a pre-engaged toggle, in the
 * CLI as a listing gate a reveal flag opens. Resolved here, once, for the same
 * reason takeability is: the CLI and the canvas disagreeing about which types
 * are hidden would be the same bug the shared predicates exist to close.
 * Tolerates null so both callers can ask before their config has arrived.
 */
export function hiddenByDefaultTypes(config?: OrkConfig | null): string[] {
  if (!config) return [];
  return Object.entries(config.types)
    .filter(([, rule]) => rule?.hiddenByDefault === true)
    .map(([name]) => name);
}

/** The status facts every derivation below is a function of. */
export interface NodeStatusFacts {
  type: string;
  status: string;
  archived: boolean;
}

/**
 * The one adapter between a node's stored fields and the facts the predicates
 * take. Archived is its own axis now, so every predicate below reads the flag
 * without knowing there is a flag — they take the fact.
 *
 * The status is still consulted for it, but only through the legacy name: an
 * unmigrated node says `status: archived` and nothing else records that it is
 * archived. A migrated node cannot reach that branch, because no type declares
 * the name. The clause goes with the migration.
 */
export function statusFactsOf(fm: {
  type: string;
  status: string;
  archived?: boolean;
}): NodeStatusFacts {
  return {
    type: fm.type,
    status: fm.status,
    archived: fm.archived === true || isArchivedStatus(fm.status),
  };
}

/** A blocker blocks while it is still in play: todo or active, not archived. */
export function isInPlay(node: NodeStatusFacts, config?: OrkConfig): boolean {
  if (node.archived) return false;
  const category = statusCategory(node.type, node.status, config);
  return category === 'todo' || category === 'active';
}

/**
 * A claim is the `claimed` meta key, alone. Setting an active-category status
 * beside it is workflow convention, not mechanism — assuming a claim implies an
 * active status is precisely the bug that let the canvas offer claimed work.
 */
export function isClaimed(meta: Record<string, unknown> | undefined): boolean {
  const claimed = meta?.[CLAIM_KEY];
  return claimed !== undefined && claimed !== null && claimed !== false && claimed !== '';
}

/** A claim, as it reads off a node: who holds it, and which claim it is. */
export interface ClaimState {
  /** The owner label, or null when nothing holds this node. */
  owner: string | null;
  /**
   * The claim token, or null.
   *
   * Null with a non-null owner is a *legacy* claim: a `claimed` key written by
   * the metadata idiom this replaced, before acquisition minted tokens. It
   * blocks acquisition exactly like any other claim and cannot be released
   * normally — there is no token to give — so `--force` is its only exit. The
   * cutover clears every one of them (specification `01M21RJYQP`, decision 9).
   */
  token: string | null;
}

/**
 * Read the claim off a node's metadata.
 *
 * One reader for the CLI, the daemon and the canvas, for the same reason
 * `isTakeable` is one predicate: three hand-rolled versions of "is this
 * claimed, and by whom" is how they came to disagree the last time.
 */
export function claimOf(meta: Record<string, unknown> | undefined): ClaimState {
  const token = meta?.[CLAIM_TOKEN_KEY];
  return {
    owner: isClaimed(meta) ? String(meta?.[CLAIM_KEY]) : null,
    token: typeof token === 'string' && token.length > 0 ? token : null,
  };
}

export interface TakeabilityInput extends NodeStatusFacts {
  blocked: boolean;
  claimed: boolean;
}

/**
 * The frontier, defined once. A node is takeable when all five hold: its type
 * carries the config's `actionable` marker, its status category is `todo`,
 * nothing in play blocks it, nobody claimed it, and it is not archived.
 *
 * The CLI composes this with map scoping; the canvas calls it per node. One
 * function, so what glows on screen is what an agent would actually take.
 */
export function isTakeable(node: TakeabilityInput, config: OrkConfig): boolean {
  if (node.archived) return false;
  if (config.types[node.type]?.actionable !== true) return false;
  if (statusCategory(node.type, node.status, config) !== 'todo') return false;
  return !node.blocked && !node.claimed;
}
