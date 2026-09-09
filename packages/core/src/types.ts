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

/**
 * The owner label of a claim — the key the frontier has always tested.
 *
 * It is still ordinary-looking metadata on disk, and it is still what
 * `isClaimed` reads. What changed with atomic claims (`01M21W853G`) is who may
 * write it: acquisition and release, and nothing else.
 */
export const CLAIM_KEY = 'claimed';

/**
 * The claim token: 256 random bits, lowercase hex, written in the same commit
 * as the owner label and removed in the same commit as it.
 *
 * "The token identifies this particular claim; it is coordination data under
 * the same-user model, not a secret authorization system" (specification
 * `01M21RJYQP`, decision 5). It is what makes a release *this claimant's*
 * release rather than anybody's, and claim inspection hands it back — the
 * recovery path after an acquisition whose response was lost.
 *
 * It is a reserved **format-3** field. The graph this build writes is still
 * format 2, so the conversion ticket (`01M21W89QQ`) inherits the rule the
 * specification states: legacy input already carrying `claimToken` without an
 * understood claim shape *blocks* conversion rather than silently discarding
 * it.
 */
export const CLAIM_TOKEN_KEY = 'claimToken';

/**
 * The metadata fields no generic mutation may write or clear.
 *
 * "Ordinary setMeta, create metadata, and other generic mutation inputs cannot
 * write or clear either protected field." Refused, never quietly stripped: a
 * silently dropped `claimed=` is a session that believes it released work it
 * still holds.
 */
export const PROTECTED_META_KEYS = [CLAIM_KEY, CLAIM_TOKEN_KEY] as const;

/**
 * Node already claimed; carries the current owner.
 *
 * Declared here rather than in `protocol.ts` because the store throws it: it
 * belongs with `ORK_FROZEN` and `ORK_VALIDATION`, beside the error class that
 * carries it, not with the daemon's transport refusals.
 */
export const ORK_CLAIM_CONFLICT = 'ORK_CLAIM_CONFLICT';

/** Release token absent or stale; the claim is untouched. */
export const ORK_CLAIM_TOKEN_MISMATCH = 'ORK_CLAIM_TOKEN_MISMATCH';

/**
 * A body save whose precondition names a version the node has moved past.
 *
 * Beside the claim codes, and for the same reason: the store throws it, inside
 * the same queued mutation that would otherwise have committed. It carries the
 * current body and version (specification `01M21RJYQP`, decision 4's
 * identifier table), which is what makes it recoverable rather than merely
 * refused.
 */
export const ORK_BODY_CONFLICT = 'ORK_BODY_CONFLICT';

/** A body replacement that named no expected version. */
export const ORK_PRECONDITION_REQUIRED = 'ORK_PRECONDITION_REQUIRED';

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

/**
 * Somebody already holds this node.
 *
 * It carries the current owner, because that is the fact the loser needs, and
 * it is raised **even when the label matches**: "owner labels are reusable and
 * an equal label is not proof of the same claimant" (specification
 * `01M21RJYQP`, decision 5). A second acquisition is never how a claimant
 * recovers from an uncertain response — claim inspection is.
 */
export class OrkClaimConflictError extends OrkError {
  constructor(
    readonly id: string,
    readonly owner: string,
  ) {
    super(
      `${id} is already claimed by '${owner}' — a claim is never re-acquired, not even under the ` +
        'same label; read the current claim with `ork claim <ref> --json` if you believe it is yours',
      ORK_CLAIM_CONFLICT,
    );
    this.name = 'OrkClaimConflictError';
  }
}

/**
 * A normal release that did not name the token of the claim in place.
 *
 * The comparison and the removal happen in one queued operation, so this
 * refusal means, precisely, that nothing changed: the claim it names is still
 * exactly as it was.
 */
export class OrkClaimTokenMismatchError extends OrkError {
  constructor(
    readonly id: string,
    /** Who holds it now, or null when nothing does. */
    readonly owner: string | null,
  ) {
    super(
      owner === null
        ? `${id} is not claimed, so there is no claim to release — nothing changed`
        : `${id} is claimed by '${owner}' and that claim's token was not the one given — nothing ` +
          'changed; read the current token with `ork claim <ref> --json`, or break the claim ' +
          'deliberately with `ork release <ref> --force`',
      ORK_CLAIM_TOKEN_MISMATCH,
    );
    this.name = 'OrkClaimTokenMismatchError';
  }
}

/**
 * A body replacement whose expected version is not the version the node has.
 *
 * The load, the comparison and the commit happen inside one queued mutation,
 * so this refusal means nothing was written: the body it names is still the
 * body that is there. It carries that body and its version, because the whole
 * point of refusing is that the loser can now see what it was about to
 * destroy — an editor reconciles against it, and a session reads it, edits
 * again, and saves against the version this refusal named.
 */
export class OrkBodyConflictError extends OrkError {
  constructor(
    readonly id: string,
    /** The body as it stands, canonical. */
    readonly body: string,
    /** The version that body is at — what the next save must expect. */
    readonly bodyVersion: string,
    readonly expected: string,
  ) {
    super(
      `${id} has been edited since you read it: you expected ${expected} and it is at ` +
        `${bodyVersion} — nothing was written. Read the body again, redo your edit on top of ` +
        'it, and save against the version you just read.',
      ORK_BODY_CONFLICT,
    );
    this.name = 'OrkBodyConflictError';
  }

  /** The machine-readable half of the refusal, as it rides the RPC envelope. */
  get details(): { id: string; body: string; bodyVersion: string; expected: string } {
    return { id: this.id, body: this.body, bodyVersion: this.bodyVersion, expected: this.expected };
  }
}

/**
 * A body replacement that named no version at all.
 *
 * Refused rather than helpfully completed. "The CLI must not invisibly read
 * the latest version immediately before overwriting it" — a write that reads
 * the current version for you is an unconditional write wearing a
 * precondition's clothes, and it would overwrite exactly the competing edit
 * the precondition exists to protect.
 */
export class OrkPreconditionRequiredError extends OrkError {
  constructor(
    readonly id: string,
    /** What to name once the body has been read. */
    readonly bodyVersion: string,
  ) {
    super(
      `${id}: a body replacement must say which body it replaces. Read the node first ` +
        '(`ork body <ref> --json` answers with `body` and `bodyVersion`), then save with ' +
        '`--expect-body-version <version>`. Nothing was written.',
      ORK_PRECONDITION_REQUIRED,
    );
    this.name = 'OrkPreconditionRequiredError';
  }
}
