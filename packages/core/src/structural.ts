/**
 * Structural edits on the server path (specification `01M44SZ5ZZ`,
 * Implementation Decisions §4 and §5): what each one compares, and what it
 * changes.
 *
 * Every edit names the version of exactly the semantic object it replaces —
 * the slot its token in `remote/versions.ts` covers — and nothing else, so
 * unrelated edits to one node stay independent:
 *
 * | Edit | Compares | Changes |
 * | --- | --- | --- |
 * | `setTitle` | `title` | the title |
 * | `setStatus` | `statusType` | the status |
 * | `retype` | `statusType` and the whole non-body `frontmatter` | the type, and the status said the new type's way |
 * | `setParent` | `parent` | the parent, or none |
 * | `addEdge`, `removeEdge` | membership of that one `(type, to)` tuple | that tuple |
 * | `setMeta`, `setBindings` | every touched key, all or none | the touched keys; `null` deletes |
 * | `archive`, `restore` | `archived` | the archived flag; never the status |
 *
 * The comparison is a pure function of the frontmatter the edit is applied
 * to. The store runs it inside its queued mutation against the graph it has
 * just loaded; the API's lane runs it against the committed snapshot first,
 * so a stale edit is refused before it reaches the committing transition.
 * Everything else an edit is held to — existence, freeze, app-authored
 * provenance, claim protection, the live configuration, parent and edge
 * targets inside this graph, cycles — is the store's own `preparePatch`,
 * shared with the local path so the two refuse exactly the same edits.
 */

import type { EdgeSpec, NodeFrontmatter } from './types.js';
import { OrkError } from './types.js';
import {
  archivedVersion,
  bindingKeyVersion,
  edgeMembershipVersion,
  frontmatterVersion,
  metaKeyVersion,
  parentVersion,
  statusTypeVersion,
  titleVersion,
} from './remote/versions.js';

export type StructuralEdit =
  | { operation: 'setTitle'; nodeId: string; title: string; expectVersion: string }
  | { operation: 'setStatus'; nodeId: string; status: string; expectVersion: string }
  | { operation: 'setParent'; nodeId: string; parent: string | null; expectVersion: string }
  | { operation: 'retype'; nodeId: string; type: string; expectVersion: string; expectFrontmatterVersion: string }
  | { operation: 'addEdge' | 'removeEdge'; nodeId: string; edgeType: string; to: string; expectVersion: string }
  | { operation: 'setMeta'; nodeId: string; patch: Record<string, unknown>; expectVersions: Record<string, string> }
  | { operation: 'setBindings'; nodeId: string; patch: Record<string, unknown>; expectVersions: Record<string, string> }
  | { operation: 'archive' | 'restore'; nodeId: string; expectVersion: string };

export type StructuralOperation = StructuralEdit['operation'];

/** Every structural edit, in catalogue order. */
export const STRUCTURAL_OPERATIONS: readonly StructuralOperation[] = [
  'setTitle',
  'setStatus',
  'setParent',
  'retype',
  'addEdge',
  'removeEdge',
  'setBindings',
  'setMeta',
  'archive',
  'restore',
];

export function isStructuralOperation(name: unknown): name is StructuralOperation {
  return (STRUCTURAL_OPERATIONS as readonly unknown[]).includes(name);
}

/** One compared slot that did not hold the expected version. */
export interface ObjectConflict {
  /** `title`, `statusType`, `frontmatter`, `parent`, `archived`, `meta`, `bindings` or `edge`. */
  field: string;
  /** The meta or binding key, for a keyed field. */
  key?: string;
  /** The `(type, to)` tuple, for an edge. */
  edge?: EdgeSpec;
  expectVersion: string;
  currentVersion: string;
}

/**
 * The edit named versions the node no longer has. Nothing was written; the
 * details name every compared slot that moved and its current version, so the
 * caller can reread and decide — never retry blind.
 */
export class OrkObjectConflictError extends OrkError {
  constructor(
    readonly nodeId: string,
    readonly conflicts: ObjectConflict[],
  ) {
    super(
      `${nodeId} has changed since it was read (${conflicts.map(describeConflict).join(', ')}) — nothing was written; reread and resubmit deliberately`,
      'ORK_OBJECT_CONFLICT',
    );
    this.name = 'OrkObjectConflictError';
  }

  /** Contract-safe details: versions only, never a value. */
  get details(): Record<string, unknown> {
    return { nodeId: this.nodeId, conflicts: this.conflicts.map((c) => ({ ...c })) };
  }
}

function describeConflict(c: ObjectConflict): string {
  if (c.key !== undefined) return `${c.field}.${c.key}`;
  if (c.edge !== undefined) return `edge ${c.edge.type}→${c.edge.to}`;
  return c.field;
}

/** Each slot the edit compares, with the version it names and the version the node has. */
function compared(fm: NodeFrontmatter, edit: StructuralEdit): ObjectConflict[] {
  switch (edit.operation) {
    case 'setTitle':
      return [{ field: 'title', expectVersion: edit.expectVersion, currentVersion: titleVersion(fm) }];
    case 'setStatus':
      return [{ field: 'statusType', expectVersion: edit.expectVersion, currentVersion: statusTypeVersion(fm) }];
    case 'retype':
      return [
        { field: 'statusType', expectVersion: edit.expectVersion, currentVersion: statusTypeVersion(fm) },
        { field: 'frontmatter', expectVersion: edit.expectFrontmatterVersion, currentVersion: frontmatterVersion(fm) },
      ];
    case 'setParent':
      return [{ field: 'parent', expectVersion: edit.expectVersion, currentVersion: parentVersion(fm) }];
    case 'addEdge':
    case 'removeEdge':
      return [
        {
          field: 'edge',
          edge: { type: edit.edgeType, to: edit.to },
          expectVersion: edit.expectVersion,
          currentVersion: edgeMembershipVersion(fm, edit.edgeType, edit.to),
        },
      ];
    case 'setMeta':
    case 'setBindings': {
      const field = edit.operation === 'setMeta' ? 'meta' : 'bindings';
      const versionOf = edit.operation === 'setMeta' ? metaKeyVersion : bindingKeyVersion;
      return Object.keys(edit.patch).map((key) => ({
        field,
        key,
        // The contract refuses a patch without a version for every touched
        // key; a direct caller that skips the contract is refused here too.
        expectVersion: Object.hasOwn(edit.expectVersions, key) ? edit.expectVersions[key]! : '',
        currentVersion: versionOf(fm, key),
      }));
    }
    case 'archive':
    case 'restore':
      return [{ field: 'archived', expectVersion: edit.expectVersion, currentVersion: archivedVersion(fm) }];
  }
}

/**
 * Refuse unless every slot the edit compares still holds the version it
 * names. A missing version is a missing precondition, never "whatever is
 * there now"; a moved one is an object conflict naming all that moved.
 */
export function assertStructuralPreconditions(fm: NodeFrontmatter, edit: StructuralEdit): void {
  const slots = compared(fm, edit);
  const missing = slots.filter((s) => typeof s.expectVersion !== 'string' || s.expectVersion === '');
  if (missing.length > 0) {
    throw new OrkError(
      `${edit.operation} on ${edit.nodeId} must name the version of ${missing.map(describeConflict).join(', ')} it replaces`,
      'ORK_PRECONDITION_REQUIRED',
    );
  }
  const moved = slots.filter((s) => s.expectVersion !== s.currentVersion);
  if (moved.length > 0) throw new OrkObjectConflictError(edit.nodeId, moved);
}

/**
 * Apply the edit to a draft of the node's frontmatter. A patch touches only
 * its named keys and `null` deletes exactly those; an edge is added once and
 * removed only when present, so an edit whose compared slot already says what
 * it asks for leaves the draft as it was — a no-op, not a second copy.
 * `translateStatus` is the store's retype rule: the same category, said the
 * target type's way.
 */
export function applyStructuralEdit(
  fm: NodeFrontmatter,
  edit: StructuralEdit,
  translateStatus: (fm: NodeFrontmatter, type: string) => string,
): void {
  switch (edit.operation) {
    case 'setTitle':
      fm.title = edit.title;
      return;
    case 'setStatus':
      fm.status = edit.status;
      return;
    case 'retype':
      fm.status = translateStatus(fm, edit.type);
      fm.type = edit.type;
      return;
    case 'setParent':
      if (edit.parent === null) delete fm.parent;
      else fm.parent = edit.parent;
      return;
    case 'addEdge': {
      const edges = fm.edges ?? [];
      if (!edges.some((e) => e.type === edit.edgeType && e.to === edit.to)) {
        fm.edges = [...edges, { to: edit.to, type: edit.edgeType }];
      }
      return;
    }
    case 'removeEdge': {
      const edges = fm.edges ?? [];
      const next = edges.filter((e) => !(e.type === edit.edgeType && e.to === edit.to));
      if (next.length !== edges.length) fm.edges = next;
      return;
    }
    case 'setMeta':
    case 'setBindings': {
      const record: Record<string, unknown> = {
        ...((edit.operation === 'setMeta' ? fm.meta : fm.bindings) ?? {}),
      };
      for (const [key, value] of Object.entries(edit.patch)) {
        if (value === null) delete record[key];
        else record[key] = value;
      }
      if (edit.operation === 'setMeta') fm.meta = record;
      else fm.bindings = record as NodeFrontmatter['bindings'];
      return;
    }
    case 'archive':
      fm.archived = true;
      return;
    case 'restore':
      delete fm.archived;
      return;
  }
}

/**
 * The commit subject: the local path's own shape for the same edit, so the
 * history reads alike whichever path wrote it. Only IDs and validated
 * taxonomy words — never a title, a body or a metadata key or value.
 */
export function structuralSubject(edit: StructuralEdit, before: NodeFrontmatter, after: NodeFrontmatter): string {
  const id = edit.nodeId;
  switch (edit.operation) {
    case 'setTitle':
      return `node: retitle ${id}`;
    case 'setStatus':
      return `node: status ${id} → ${after.status}`;
    case 'retype':
      return `node: retype ${id} → ${after.type}` + (before.status === after.status ? '' : ` (status ${before.status} → ${after.status})`);
    case 'setParent':
      return `node: reparent ${id} → ${after.parent ?? 'root'}`;
    case 'addEdge':
      return `node: edge ${id} -${edit.edgeType}→ ${edit.to}`;
    case 'removeEdge':
      return `node: unedge ${id} -${edit.edgeType}→ ${edit.to}`;
    case 'setBindings':
      return `node: bind ${id} (${Object.keys(edit.patch).join(',')})`;
    case 'setMeta':
      return `node: meta ${id}`;
    case 'archive':
    case 'restore':
      return `node: ${edit.operation} ${id} (status ${after.status})`;
  }
}

/** Does the edit rewrite the record itself (and so stay closed to app-authored records), or only move it? */
export function structuralRewritesRecord(operation: StructuralOperation): boolean {
  return operation === 'setTitle' || operation === 'retype';
}

/** Archive and restore are the one edit a frozen node accepts. */
export function structuralAllowsFrozen(operation: StructuralOperation): boolean {
  return operation === 'archive' || operation === 'restore';
}

/** Two frontmatters that say the same thing — the canonical non-body version of each. */
export function sameFrontmatter(a: NodeFrontmatter, b: NodeFrontmatter): boolean {
  return frontmatterVersion(a) === frontmatterVersion(b);
}
