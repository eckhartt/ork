/**
 * The structural version tokens a read exposes and a write names
 * (specification `01M44SZ5ZZ`, Implementation Decisions §5).
 *
 * Each token is `object-v1:` over exactly the slot its write compares, so
 * unrelated edits stay independent:
 *
 * | Token | Slot | Compared by |
 * | --- | --- | --- |
 * | `title` | `fm.title` | `setTitle` |
 * | `statusType` | `{status, type}` | `setStatus`, `retype` |
 * | `frontmatter` | every non-body frontmatter field | `retype` (with `statusType`) |
 * | `parent` | `fm.parent` — absent when unparented | `setParent` |
 * | `archived` | `fm.archived` — absent when not archived | `archive`, `restore` |
 * | `meta[k]`, `bindings[k]` | that one key | `setMeta`, `setBindings`, per touched key |
 * | edge `(type, to)` | membership of that tuple | `addEdge`, `removeEdge` |
 * | `claim` | the `claimed` / `claimToken` pair | `forceRelease` |
 * | layout / config | the whole artifact | `writeLayout`, `addTypes`, `adoptSeedTypes` |
 *
 * A key or tuple a node does not carry has `ABSENT_OBJECT_VERSION`; a client
 * names that to say "I expect this not to exist yet". The tokens are a pure
 * function of the frontmatter, so the server computing them inside its lane
 * and a client computing them from the snapshot it holds produce the same
 * strings.
 */

import type { OrkConfig } from '../config.js';
import type { NodeFrontmatter } from '../types.js';
import { CLAIM_KEY, CLAIM_TOKEN_KEY } from '../types.js';
import { ABSENT, objectVersion, present, slotOf, type FieldSlot } from './canonical.js';

export interface NodeVersions {
  title: string;
  statusType: string;
  frontmatter: string;
  parent: string;
  archived: string;
  claim: string;
  /** One token per key the node carries; an absent key is `ABSENT_OBJECT_VERSION`. */
  meta: Record<string, string>;
  bindings: Record<string, string>;
  /** One entry per edge the node carries, in frontmatter order. */
  edges: Array<{ type: string; to: string; version: string }>;
}

/** Frontmatter without its `undefined`-valued keys: the fields it actually has. */
function presentFields(fm: NodeFrontmatter): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) if (value !== undefined) out[key] = value;
  return out;
}

export function titleVersion(fm: NodeFrontmatter): string {
  return objectVersion(slotOf(fm, 'title'));
}

export function statusTypeVersion(fm: NodeFrontmatter): string {
  return objectVersion(present({ status: fm.status, type: fm.type }));
}

/** The complete non-body frontmatter — what a retype may reinterpret. */
export function frontmatterVersion(fm: NodeFrontmatter): string {
  return objectVersion(present(presentFields(fm)));
}

export function parentVersion(fm: NodeFrontmatter): string {
  return objectVersion(slotOf(fm, 'parent'));
}

export function archivedVersion(fm: NodeFrontmatter): string {
  return objectVersion(slotOf(fm, 'archived'));
}

export function metaKeyVersion(fm: NodeFrontmatter, key: string): string {
  return objectVersion(slotOf(fm.meta, key));
}

export function bindingKeyVersion(fm: NodeFrontmatter, key: string): string {
  return objectVersion(slotOf(fm.bindings, key));
}

/** Membership of one `(type, to)` edge tuple: present or absent, nothing else. */
export function edgeMembershipVersion(fm: NodeFrontmatter, type: string, to: string): string {
  const held = (fm.edges ?? []).some((edge) => edge.type === type && edge.to === to);
  return objectVersion(held ? present({ to, type }) : ABSENT);
}

/**
 * The claim a force-release inspected: the owner label and token as they sit
 * in meta, each included only when the node carries it — so a legacy claim
 * with no token and a claim whose token is literally `null` differ.
 */
export function claimVersion(fm: NodeFrontmatter): string {
  const meta = fm.meta;
  const claim: Record<string, unknown> = {};
  for (const key of [CLAIM_KEY, CLAIM_TOKEN_KEY]) {
    const slot = slotOf(meta, key);
    if (slot.present) claim[key] = slot.value;
  }
  return objectVersion(Object.keys(claim).length === 0 ? ABSENT : present(claim));
}

/**
 * A graph artifact — a layout document or the configuration. `slot` is
 * absent when the artifact does not exist; `readLayout`'s `null` for a missing
 * layout maps to `ABSENT`, never to a present null.
 */
export function artifactVersion(slot: FieldSlot): string {
  return objectVersion(slot);
}

/**
 * The complete configuration version: `info`'s `configVersion`, and what
 * `addTypes` / `adoptSeedTypes` compare. Over the parsed configuration as JSON
 * carries it, so a read and the store's own check inside its queue agree.
 */
export function configVersionOf(config: OrkConfig): string {
  return artifactVersion(present(JSON.parse(JSON.stringify(config)) as unknown));
}

/**
 * One canvas's layout version from its committed text, or null when the
 * canvas has none: `readLayout`'s `version`, and what `writeLayout` compares.
 * Text that is not JSON reads as no layout — `readLayout` answers `null` for
 * it, as the store always has — so it has the absent version too.
 */
export function layoutVersionOf(text: string | null): string {
  if (text === null) return artifactVersion(ABSENT);
  let layout: unknown;
  try {
    layout = JSON.parse(text);
  } catch {
    return artifactVersion(ABSENT);
  }
  return artifactVersion(present(layout));
}

/**
 * A graph-owned layout document is a JSON object. Anything else — `null`
 * above all, which a reader could not tell from no layout — is refused.
 */
export function isLayoutDocument(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Every token a node read carries. */
export function nodeVersions(fm: NodeFrontmatter): NodeVersions {
  const keyed = (record: object | undefined, versionOf: (key: string) => string) =>
    Object.fromEntries(
      Object.keys(record ?? {})
        .filter((key) => slotOf(record, key).present)
        .map((key) => [key, versionOf(key)]),
    );
  return {
    title: titleVersion(fm),
    statusType: statusTypeVersion(fm),
    frontmatter: frontmatterVersion(fm),
    parent: parentVersion(fm),
    archived: archivedVersion(fm),
    claim: claimVersion(fm),
    meta: keyed(fm.meta, (key) => metaKeyVersion(fm, key)),
    bindings: keyed(fm.bindings, (key) => bindingKeyVersion(fm, key)),
    edges: (fm.edges ?? []).map((edge) => ({
      type: edge.type,
      to: edge.to,
      version: edgeMembershipVersion(fm, edge.type, edge.to),
    })),
  };
}
