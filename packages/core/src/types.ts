/**
 * Core data types for the ork graph. Mirrors the frontmatter schema v0
 * locked in the design doc: closed core, `meta:` as the only open surface.
 */

/**
 * @deprecated The flat status list, replaced by the per-type vocabularies each
 * type declares in config. It survives as the vocabulary of an unmigrated type
 * — `LEGACY_STATUSES` in `status.ts` is this list plus its categories — and as
 * an import the CLI and the app still hold. Their tickets remove it.
 */
export const NODE_STATUSES = ['idea', 'active', 'done', 'archived'] as const;

/**
 * A status name. Open, because the legal set is per type and lives in config:
 * `statusNames(type, config)` says what a type accepts and
 * `statusCategory(type, status, config)` says what a name means.
 */
export type NodeStatus = string;

export interface EdgeSpec {
  to: string;
  type: string;
}

/** Bindings hold repo-truths only. Machine-local state never lands here. */
export interface NodeBindings {
  pr?: number;
  branch?: string;
}

export interface NodeFrontmatter {
  id: string;
  type: string;
  title: string;
  status: NodeStatus;
  /**
   * "Should I see this?" — a different question from "what happened to it?",
   * which is what status answers. Archiving used to overwrite the status and
   * so destroyed the outcome; as its own axis it preserves it.
   *
   * Typed `true` rather than `boolean` because the key is absent when false.
   * That is the whole invariant: one representation of not-archived, not two.
   */
  archived?: true;
  parent?: string;
  edges?: EdgeSpec[];
  bindings?: NodeBindings;
  meta?: Record<string, unknown>;
}

/** The closed set of core frontmatter keys. Anything else is a validation error. */
export const CORE_KEYS = [
  'id',
  'type',
  'title',
  'status',
  'archived',
  'parent',
  'edges',
  'bindings',
  'meta',
] as const;

export const BINDING_KEYS = ['pr', 'branch'] as const;

export interface OrkNode {
  fm: NodeFrontmatter;
  body: string;
  /** Path relative to the data root, e.g. `nodes/<ulid>-<slug>.md`. */
  file: string;
}

export interface ParseProblem {
  file: string;
  message: string;
}

export class OrkError extends Error {
  constructor(
    message: string,
    readonly code: string = 'ORK_ERROR',
  ) {
    super(message);
    this.name = 'OrkError';
  }
}

export class OrkValidationError extends OrkError {
  constructor(readonly problems: string[]) {
    super(`validation failed:\n  - ${problems.join('\n  - ')}`, 'ORK_VALIDATION');
    this.name = 'OrkValidationError';
  }
}

export class OrkNotInitializedError extends OrkError {
  constructor(branch: string) {
    super(
      `no '${branch}' branch found — run \`ork init\` to create it`,
      'ORK_NOT_INITIALIZED',
    );
    this.name = 'OrkNotInitializedError';
  }
}

export class OrkFormatError extends OrkError {
  constructor(found: unknown, expected: number) {
    super(
      `data branch format is ${JSON.stringify(found)}, this build expects ${expected} — migrate first`,
      'ORK_FORMAT',
    );
    this.name = 'OrkFormatError';
  }
}

/**
 * Freezing is no longer a decision's private habit, and the terminal status is
 * no longer called `done`, so the message names the type and status the node
 * actually carries. The supersede hint stays: reopening has always been a new
 * node plus a `supersedes` edge, and that is the sentence people act on.
 */
export class OrkFrozenError extends OrkError {
  constructor(id: string, type: string, status: string) {
    super(
      `${type} ${id} is ${status} and frozen — supersede it with a new ${type} instead`,
      'ORK_FROZEN',
    );
    this.name = 'OrkFrozenError';
  }
}

/**
 * A type declaring `humanAuthored: false` holds records the app writes and
 * nobody edits afterwards — session close-outs. Sibling of OrkFrozenError:
 * a different reason for the same answer, so it keeps the ORK_FROZEN code and
 * every client that already treats that as a permanent, un-retryable refusal
 * (the editor's draft saver, for one) keeps behaving correctly. Only the class
 * and the message differ, because only the reason does.
 */
export class OrkAppAuthoredError extends OrkError {
  constructor(id: string, type: string, refusal: string) {
    super(`${id}: '${type}' records are app-authored — ${refusal}`, 'ORK_FROZEN');
    this.name = 'OrkAppAuthoredError';
  }
}
