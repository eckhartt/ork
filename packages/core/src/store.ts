import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

import {
  ACTIVITY_FORMAT,
  directGit,
  gitSeam,
  HISTORY_FORMAT,
  parseActivityLog,
  RECENCY_FORMAT,
  type GitSeam,
  type GitSpawn,
} from './git.js';
import { bodyVersion, canonicalBody } from './body.js';
import { Graph } from './graph.js';
import { WriteQueue } from './queue.js';
import { isUlid, newUlid, slugify } from './ids.js';
import {
  assertOperationIdentity,
  formatOperationMarker,
  OPERATION_MARKER_VERSION,
  parseOperationMarker,
  REVISION_RE,
  type OperationIdentity,
  type OperationMarker,
} from './operationMarker.js';
import { parseNodeFile, serializeNodeFile } from './fm.js';
import { parseConfig, type OrkConfig } from './config.js';
import {
  addTypeCommitMessage,
  addTypesToConfig,
  assertTaxonomyAddition,
  type DeclaredStatuses,
  missingSeedTypes,
  typeNamesIn,
  type TypeAddition,
} from './taxonomy.js';
import type { ActivityCommit } from './protocol.js';
import { activityKeyOf } from './snapshot.js';
import {
  assertServerManifest,
  classifyFormat,
  formatUnsupportedError,
  requiresServerAuthority,
  serverAuthorityRequiredError,
  serverManifest,
  type FormatVerdict,
  type ServerAuthority,
} from './format.js';
import {
  DEFAULT_CONFIG_YML,
  DEFAULT_PROMPTS,
  MANIFEST_FORMAT,
  MIN_MANIFEST_FORMAT,
} from './defaults.js';
import {
  claimOf,
  defaultStatus,
  isTerminalCategory,
  statusCategory,
  statusNames,
  statusesOf,
  type ClaimState,
} from './status.js';
import { validateFrontmatter } from './validate.js';
import { claimVersion, configVersionOf, isLayoutDocument, layoutVersionOf } from './remote/versions.js';
import {
  applyStructuralEdit,
  assertStructuralPreconditions,
  isStructuralOperation,
  sameFrontmatter,
  structuralAllowsFrozen,
  structuralRewritesRecord,
  structuralSubject,
  type StructuralEdit,
} from './structural.js';
import {
  CLAIM_KEY,
  CLAIM_TOKEN_KEY,
  OrkAppAuthoredError,
  OrkBodyConflictError,
  OrkClaimConflictError,
  OrkClaimTokenMismatchError,
  OrkError,
  OrkFormatError,
  OrkFrozenError,
  OrkNotInitializedError,
  OrkPreconditionRequiredError,
  PROTECTED_META_KEYS,
  type EdgeSpec,
  type NodeFrontmatter,
  type NodeStatus,
  type OrkNode,
  type ParseProblem,
} from './types.js';

export const DATA_BRANCH = 'orchestrator';

/**
 * Refuse a generic mutation *input* that names a protected claim field.
 *
 * "Ordinary setMeta, create metadata, and other generic mutation inputs cannot
 * write or clear either protected field" (specification `01M21RJYQP`, decision
 * 5). Refused rather than stripped, and refused for a *no-op* write too: a
 * caller who typed `claimed=` and got success back would believe it had
 * released a claim it still holds, which is the exact failure claims exist to
 * prevent.
 */
function refuseProtectedMeta(meta: Record<string, unknown>, what: string): void {
  const named = PROTECTED_META_KEYS.filter((key) => Object.hasOwn(meta, key));
  if (named.length === 0) return;
  throw new OrkError(
    `${named.join(' and ')} ${named.length === 1 ? 'is a protected claim field' : 'are protected claim fields'} ` +
      `and ${what} cannot write ${named.length === 1 ? 'it' : 'them'}: take a claim with \`ork claim ` +
      '<ref> --owner <label>\` and give it back with `ork release <ref> --token <token>`',
    'ORK_VALIDATION',
  );
}

/**
 * The same rule again, structurally: whatever a patch did to the draft, the
 * two protected fields came out of it exactly as they went in.
 *
 * `refuseProtectedMeta` reads the *input* of the two mutations that take an
 * arbitrary metadata object today. This reads the *result* of every mutation
 * there is, so a later one that grows a metadata surface inherits the rule
 * instead of quietly escaping it.
 */
function assertClaimUnchanged(
  id: string,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): void {
  for (const key of PROTECTED_META_KEYS) {
    if (before?.[key] === after?.[key]) continue;
    throw new OrkError(
      `${key} is a protected claim field on ${id} — only claim and release may write it`,
      'ORK_VALIDATION',
    );
  }
}

/**
 * The edit a conditional body save makes, as a patch: compare the version the
 * caller read with the body loaded inside the queued mutation, then replace.
 * The local save and the server seam apply this one rule.
 */
function bodyReplacement(
  id: string,
  body: string,
  expectBodyVersion: string,
): (node: OrkNode) => void {
  return (node) => {
    // `node.body` is the body as loaded a moment ago inside this mutation,
    // canonical since `parseNodeFile` made it so. Comparing versions
    // rather than text keeps one rule in one place.
    const current = bodyVersion(node.body);
    // Absent covers the wire as well as the type: RPC args arrive as an
    // array, and a client that sends two of them is a client that named no
    // precondition — which is the refusal, not a default.
    if (typeof expectBodyVersion !== 'string' || expectBodyVersion === '') {
      throw new OrkPreconditionRequiredError(id, current);
    }
    if (expectBodyVersion !== current) {
      throw new OrkBodyConflictError(id, node.body, current, expectBodyVersion);
    }
    node.body = body;
  };
}

/**
 * The claim rules, each applied to the node loaded inside one queued
 * mutation. The local claim operations and the server seam apply these same
 * rules, so the two paths cannot drift apart on who wins.
 */

/** Acquisition: only an unclaimed node, under a nonblank label and a token minted by the caller. */
function claimAcquisition(id: string, label: string, token: string): (node: OrkNode) => void {
  return (draft) => {
    const meta: Record<string, unknown> = { ...(draft.fm.meta ?? {}) };
    const current = claimOf(meta);
    if (current.owner !== null) throw new OrkClaimConflictError(id, current.owner);
    meta[CLAIM_KEY] = label;
    meta[CLAIM_TOKEN_KEY] = token;
    draft.fm.meta = meta;
  };
}

/** Normal release: the current token, and only it, removes both claim fields. Reports the owner it released. */
function claimRelease(id: string, token: string, released: (owner: string | null) => void): (node: OrkNode) => void {
  return (draft) => {
    const meta: Record<string, unknown> = { ...(draft.fm.meta ?? {}) };
    const current = claimOf(meta);
    // Absent, legacy-without-a-token, or simply not this claim: one
    // refusal, because from the graph's side they are one fact — the
    // token given is not the token of the claim that is there.
    if (current.token === null || current.token !== token) {
      throw new OrkClaimTokenMismatchError(id, current.owner);
    }
    released(current.owner);
    delete meta[CLAIM_KEY];
    delete meta[CLAIM_TOKEN_KEY];
    draft.fm.meta = meta;
  };
}

/** Force-release: both claim fields go, whoever held them. Reports the owner it broke. */
function claimBreak(released: (owner: string | null) => void): (node: OrkNode) => void {
  return (draft) => {
    const meta: Record<string, unknown> = { ...(draft.fm.meta ?? {}) };
    released(claimOf(meta).owner);
    delete meta[CLAIM_KEY];
    delete meta[CLAIM_TOKEN_KEY];
    draft.fm.meta = meta;
  };
}

/** A claim's owner label as acquisition stores it; a blank one refuses. */
function claimLabel(owner: string): string {
  const label = typeof owner === 'string' ? owner.trim() : '';
  if (label === '') throw new OrkError('a claim needs an owner label to hold it', 'ORK_VALIDATION');
  return label;
}

/** The app-authored type a close-out is recorded as. */
export const SESSION_TYPE = 'session';

/** The fewest non-whitespace characters a close-out summary may carry — the sanctioned `session close` rule. */
export const CLOSEOUT_MIN_CHARS = 40;

interface PatchOptions {
  allowFrozen?: boolean;
  rewritesRecord?: boolean;
  claim?: boolean;
}

/** What a server mutation names about itself, beyond its arguments. */
export interface ServerMutationOptions extends OperationIdentity {
  /**
   * Refuse unless the data branch is still at this revision when the mutation
   * reaches the front of the queue. Optional: the starting revision is always
   * captured inside the queue and recorded in the marker either way.
   */
  expectRevision?: string;
}

/**
 * The outcome of one server mutation — always one of four, never inferred
 * from whether a method threw.
 *
 * Mapped onto receipt states (spec `01M44SZ5ZZ` §6): `committed` is
 * committed/changed, `noop` is committed/unchanged, `precommit-failure` is
 * rejected (no graph mutation, positively established), `uncertain` is
 * unknown and blocks automatic resubmission.
 */
export type ServerMutationOutcome<T> =
  | ServerCommitted<T>
  | ServerNoop<T>
  | ServerPrecommitFailure
  | ServerUncertain;

/** A content commit landed, verified by reading it back. */
export interface ServerCommitted<T> {
  outcome: 'committed';
  changed: true;
  result: T;
  /** The content commit, which carries the marker. */
  revision: string;
  /** The revision it was made on — its one parent. */
  parentRevision: string;
  marker: OperationMarker;
  /**
   * Anything that went wrong after the commit landed: an error answer from a
   * commit that nonetheless happened, a cache that could not be updated.
   * Never a reason to doubt the commit, and never undone.
   */
  warnings: string[];
}

/** Every precondition held and the result is the graph as it already is. */
export interface ServerNoop<T> {
  outcome: 'noop';
  changed: false;
  result: T;
  /** The unchanged revision. No commit was made. */
  revision: string;
}

/** Refused, or failed, with no commit made — and the tree left as found. */
export interface ServerPrecommitFailure {
  outcome: 'precommit-failure';
  error: OrkError;
  /** The branch head, unchanged; null if even that could not be read. */
  revision: string | null;
}

/**
 * A commit may or may not have landed and the store could not tell which.
 * Nothing was rolled back: the files are exactly as the failure left them,
 * for reconciliation against the marker.
 */
export interface ServerUncertain {
  outcome: 'uncertain';
  error: OrkError;
  /** The revision the commit would have been made on. */
  parentRevision: string;
  /** The head as last read after the attempt, when it could be read at all. */
  observedRevision: string | null;
}

/** One commit as the branch has it, for reading a marker back. */
export interface OperationCommit {
  revision: string;
  parents: string[];
  files: string[];
  marker: OperationMarker | null;
}

/** What a planned server mutation would write. */
interface ServerPlan<T> {
  file: string;
  content: string;
  subject: string;
  affectedIds: string[];
  reservedIds: string[];
  result: T;
  /**
   * The edit leaves the graph as it already is, whatever the file's bytes
   * look like — a canonical no-op. A file whose bytes would not change is
   * one too.
   */
  unchanged?: boolean;
  /**
   * Run inside the queue once the commit is verified as this operation's —
   * never for a no-op, a refusal or an uncertain outcome. For state this
   * store holds beside the files, such as the parsed configuration.
   */
  committed?: () => void;
}

/** What a server taxonomy or layout write answers with: the artifact's identity and new version. */
export type ServerArtifactResult =
  | { canvasId: string; version: string }
  | { added: string[]; configVersion: string };

/** A server-path refusal that names a state the store will not touch. */
function recoveryRequired(message: string): OrkError {
  return new OrkError(message, 'ORK_RECOVERY_REQUIRED');
}

/** The object ID Git gives these bytes as a blob, in the repository's hash. */
function gitBlobId(content: string, algorithm: 'sha1' | 'sha256'): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** The marker read back is the marker that was written, field for field. */
function sameMarker(a: OperationMarker, b: OperationMarker): boolean {
  return (
    a.version === b.version &&
    a.operationId === b.operationId &&
    a.operation === b.operation &&
    a.actorId === b.actorId &&
    a.generation === b.generation &&
    a.requestDigest === b.requestDigest &&
    a.auditTime === b.auditTime &&
    a.parentRevision === b.parentRevision &&
    a.affectedIds.join(',') === b.affectedIds.join(',') &&
    a.reservedIds.join(',') === b.reservedIds.join(',')
  );
}

/** Run a parse or edit whose failure is the caller's invalid request: an `ORK_VALIDATION` refusal. */
function validated<T>(fn: () => T, what: string): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof OrkError && err.code === 'ORK_VALIDATION') throw err;
    throw new OrkError(`${what}: ${(err as Error)?.message ?? err}`, 'ORK_VALIDATION');
  }
}

function asOrkError(err: unknown, code: string, prefix: string): OrkError {
  if (err instanceof OrkError) return err;
  const wrapped = new OrkError(`${prefix}: ${(err as Error)?.message ?? String(err)}`, code);
  (wrapped as { cause?: unknown }).cause = err;
  return wrapped;
}

/** A claim just acquired: the node it is on, its owner, and its token. */
export interface ClaimHold {
  node: OrkNode;
  owner: string;
  token: string;
}

/** A claim just given back, and how. */
export interface ClaimRelease {
  node: OrkNode;
  /** Who held it, or null when nothing did (a forced release of free work). */
  owner: string | null;
  /** True when the token was not checked because `--force` said not to. */
  forced: boolean;
}

export interface StoreOptions {
  branch?: string;
  /** Override the data worktree location. Default: <git-common-dir>/ork/worktree. */
  worktreeDir?: string;
  /**
   * How this store starts Git processes. Default: as direct children of this
   * process (`spawnGitDirectly`), which is right for library, CLI, migration
   * and test code.
   *
   * The daemon passes the supervised runner instead, so that every Git child
   * of a repository context inherits the home and repository lock descriptors
   * and keeps both locks held until it exits — the fence that makes a daemon
   * SIGKILL mid-commit safe (specification `01M21RJYQP`, decision 2). A store
   * built without one is unfenced by construction, which is why the daemon's
   * source is scanned for exactly that (`no-direct-git.test.ts`).
   */
  spawnGit?: GitSpawn;
  /**
   * Open (or create) the branch as this server authority's graph: a format-4
   * manifest requiring the `server-authority` capability and naming exactly
   * this service and graph (specification `01M44SZ5ZZ` §9). Only the API
   * service's managed stores pass it. Without it — every local CLI, daemon,
   * migration and library entrypoint — a server-authority branch refuses
   * `ORK_SERVER_AUTHORITY_REQUIRED` before its worktree is claimed.
   */
  serverAuthority?: ServerAuthority;
}

/** The seam a set of store options asks for; the direct one by default. */
function seamOf(opts: StoreOptions): GitSeam {
  return opts.spawnGit === undefined ? directGit : gitSeam(opts.spawnGit);
}

export interface CreateNodeInput {
  type: string;
  title: string;
  body?: string;
  status?: NodeStatus;
  parent?: string;
  edges?: EdgeSpec[];
  bindings?: NodeFrontmatter['bindings'];
  meta?: Record<string, unknown>;
}

/** What `addTypes` / `adoptSeedTypes` did — enough for a caller to report it. */
export interface AddTypesResult {
  /** Types written, in the order they were added. Empty means nothing changed. */
  added: TypeAddition[];
  /** Names asked for that the branch already declared. The no-op set. */
  present: string[];
  /** The one commit, or null when nothing was written. */
  commit: string | null;
}

export interface SyncResult {
  pulled: boolean;
  pushed: boolean;
  note?: string;
}

/**
 * The format gate. A build opens a branch whose stamp falls in the range it
 * understands and refuses everything else with the one migrate-first error the
 * mechanism exists to give.
 *
 * The bounds are arguments rather than constants read from module scope so that
 * both directions of the refusal are testable in this build: the previous
 * build's bounds were (1, 1) and the build after the cutover has (2, 2), and a
 * test that has to install an old binary to check the gate is a test nobody
 * runs. In the store itself they are always this build's own.
 */
export function assertFormatSupported(
  found: unknown,
  min = MIN_MANIFEST_FORMAT,
  max = MANIFEST_FORMAT,
): void {
  if (typeof found !== 'number' || !Number.isInteger(found) || found < min || found > max) {
    throw new OrkFormatError(found, max);
  }
}

const CANVAS_ID_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;

/**
 * Ceiling on one `activityLog` read. The feed draws the last 50 commits after
 * exclusions; a client asks for a few times that to ride out `layout:` runs.
 * Anything past this is not a feed, it is an export, and exports go through
 * git itself.
 */
export const ACTIVITY_LOG_MAX = 500;

/** `nodes/<ULID>-<slug>.md` → `<slug>`; the ULID is optional for hand-named files. */
const SLUG_RE = /^nodes\/(?:[0-9A-Z]{26}-)?(.+)\.md$/;

/**
 * The searchable part of a node's path. Matching the whole path would let the
 * constant parts answer for the node: 'node', 'md' and 's' are in every path,
 * and ordinary words collide with ULID characters.
 */
function slugOf(file: string): string {
  return (SLUG_RE.exec(file)?.[1] ?? '').toLowerCase();
}

/**
 * Residue of a writeFileAtomic that died between the write and the rename.
 * Nothing else in the tree is named this way, so a match is always ork's own
 * half-written file — and `git add -A` would otherwise commit it.
 */
const TMP_RESIDUE_RE = /\.tmp-\d+-[0-9a-f]{8}$/;

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  await writeFile(tmp, content, 'utf8');
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * The data plane's ground truth: the orchestrator branch, materialized as a
 * hidden worktree under .git/ork/worktree. Main's footprint stays zero, the
 * data stays a folder you can grep, and every mutation is one commit made
 * through one serialized queue.
 */
export class OrkStore {
  private queue = new WriteQueue();
  private cached: Graph | null = null;
  private cachedActivity: Map<string, string> | null = null;
  private identityFlags: string[] = [];
  private observedFormat = MANIFEST_FORMAT;
  private observedStamp: unknown = MANIFEST_FORMAT;
  private observedManifest: unknown = null;
  private serverAuthority: ServerAuthority | null = null;

  /**
   * The format stamp this branch was opened at, which is not necessarily the
   * one this build writes: a format-2 branch stays at 2 until the conversion
   * restamps it. Read by anything that has to know whether it is looking at
   * migrated data. Read-only, because the stamp is a property of the branch and
   * changing it is the migration's job, not an assignment.
   */
  get format(): number {
    return this.observedFormat;
  }

  /**
   * The Git seam this store's children go through.
   *
   * Exposed for one caller: the format-3 conversion, which runs *inside* a
   * repository context and must produce its `git bundle`, its commit and its
   * verification through the same supervised runner as every ordinary write
   * (`01M21W89QQ`). A conversion that spawned Git directly would be a writer
   * this repository's lock does not fence, in the one operation where an
   * unfenced writer matters most.
   */
  get gitSeam(): GitSeam {
    return this.seam;
  }

  /**
   * The stamp exactly as the manifest carries it — including the shapes that
   * are not a number at all.
   *
   * `format` above answers the last *numeric* stamp seen, which is what a
   * reader that already knows the branch is servable wants. This one is what
   * the classification needs: a manifest with no format, or with a string
   * where the number should be, is not a format-2 branch to be converted, and
   * a getter that folded it into a number would lose exactly that difference
   * (`format.ts`, `classifyFormat`).
   */
  get stamp(): unknown {
    return this.observedStamp;
  }

  private constructor(
    readonly repoRoot: string,
    readonly dataDir: string,
    readonly branch: string,
    public config: OrkConfig,
    /**
     * Every Git child this store produces goes through here, for the store's
     * whole life. The daemon's is the supervised runner; everyone else's is
     * the direct spawner.
     */
    private readonly seam: GitSeam,
  ) {}

  // ── discovery / init ────────────────────────────────────────────────

  static async repoRootOf(cwd: string, seam: GitSeam = directGit): Promise<string> {
    try {
      return await seam.git(cwd, 'rev-parse', '--show-toplevel');
    } catch {
      throw new OrkError(`not inside a git repository: ${cwd}`, 'ORK_NO_REPO');
    }
  }

  private static async commonDir(repoRoot: string, seam: GitSeam): Promise<string> {
    const dir = await seam.git(repoRoot, 'rev-parse', '--git-common-dir');
    return isAbsolute(dir) ? dir : resolve(repoRoot, dir);
  }

  private static async branchExists(
    repoRoot: string,
    branch: string,
    seam: GitSeam,
  ): Promise<boolean> {
    return seam.gitOk(repoRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
  }

  /** Open an initialized store. Adopts origin/<branch> on a fresh clone. */
  static async open(cwd: string, opts: StoreOptions = {}): Promise<OrkStore> {
    const store = await OrkStore.openUnchecked(cwd, opts);
    await store.checkManifest();
    return store;
  }

  /**
   * The same, without the format gate — the migration's door, and the only one
   * there is.
   *
   * Once the floor rises past a branch's stamp, `open` refuses that branch by
   * design; that is what the gate is for. But the tool whose whole job is to
   * raise the stamp has to be able to get in, or the migrate-first error names
   * a command that cannot run. Nothing else may use this: a reader that skips
   * the gate is reading a format it does not claim to understand.
   */
  static async openUnchecked(cwd: string, opts: StoreOptions = {}): Promise<OrkStore> {
    const branch = opts.branch ?? DATA_BRANCH;
    const seam = seamOf(opts);
    const repoRoot = await OrkStore.repoRootOf(cwd, seam);
    const local = await OrkStore.branchExists(repoRoot, branch, seam);
    if (!local && !(await seam.gitOk(repoRoot, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`))) {
      throw new OrkNotInitializedError(branch);
    }
    if (opts.serverAuthority === undefined) {
      // A server-authority branch is refused before anything here is claimed:
      // no local branch is created for it and no worktree is added.
      await OrkStore.refuseServerAuthority(repoRoot, local ? `refs/heads/${branch}` : `refs/remotes/origin/${branch}`, seam);
    }
    if (!local) await seam.git(repoRoot, 'branch', branch, `origin/${branch}`);
    const store = await OrkStore.attach(repoRoot, branch, opts, false);
    await store.readStamp();
    return store;
  }

  /** Create the orphan data branch and seed it. Idempotent: opens if present. */
  static async init(cwd: string, opts: StoreOptions = {}): Promise<OrkStore> {
    const branch = opts.branch ?? DATA_BRANCH;
    const seam = seamOf(opts);
    const repoRoot = await OrkStore.repoRootOf(cwd, seam);
    const hasBranch =
      (await OrkStore.branchExists(repoRoot, branch, seam)) ||
      (await seam.gitOk(repoRoot, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`));
    if (hasBranch) return OrkStore.open(cwd, opts);
    const store = await OrkStore.attach(repoRoot, branch, opts, true);
    await store.seed();
    await store.checkManifest();
    return store;
  }

  /** Refuse, unclaimed, a branch whose committed manifest requires the server-authority capability. */
  private static async refuseServerAuthority(repoRoot: string, ref: string, seam: GitSeam): Promise<void> {
    let manifest: unknown = null;
    try {
      manifest = JSON.parse(await seam.git(repoRoot, 'cat-file', 'blob', `${ref}:manifest.json`));
    } catch {
      return; // No readable manifest: the ordinary gate judges it after attach.
    }
    if (requiresServerAuthority(manifest)) throw serverAuthorityRequiredError(ref);
  }

  private static async attach(
    repoRoot: string,
    branch: string,
    opts: StoreOptions,
    creating: boolean,
  ): Promise<OrkStore> {
    const seam = seamOf(opts);
    const common = await OrkStore.commonDir(repoRoot, seam);
    const dataDir = opts.worktreeDir ?? join(common, 'ork', 'worktree');

    const worktreeOk = async (): Promise<boolean> => {
      if (!existsSync(join(dataDir, '.git'))) return false;
      const head = await seam.git(dataDir, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => '');
      // An unborn orphan branch still reports its name via symbolic-ref.
      const symbolic = await seam.git(dataDir, 'symbolic-ref', '--short', '-q', 'HEAD').catch(() => '');
      return head === branch || symbolic === branch;
    };

    let claimed = false;
    if (!(await worktreeOk())) {
      if (existsSync(dataDir)) {
        throw new OrkError(
          `${dataDir} exists but is not the '${branch}' worktree — remove it or pass worktreeDir`,
          'ORK_WORKTREE',
        );
      }
      await seam.git(repoRoot, 'worktree', 'prune');
      await mkdir(join(common, 'ork'), { recursive: true });
      if (creating) {
        await OrkStore.addOrphanWorktree(repoRoot, dataDir, branch, seam);
      } else {
        // Adding the worktree is a permanent claim on the branch: it becomes
        // checked out under .git, where the user cannot see it, and their own
        // `git switch <branch>` is refused from then on. So a branch that only
        // shares ork's name — somebody's own 'orchestrator' — has to be turned
        // away before the claim, not after it.
        if (!(await seam.gitOk(repoRoot, 'cat-file', '-e', `refs/heads/${branch}:config.yml`))) {
          throw new OrkError(`config.yml missing on '${branch}' branch`, 'ORK_CONFIG');
        }
        await seam.git(repoRoot, 'worktree', 'add', dataDir, branch);
      }
      claimed = true;
    }

    try {
      // Config is data: read from the branch once attached (may not exist yet mid-init).
      let config: OrkConfig;
      const configPath = join(dataDir, 'config.yml');
      if (existsSync(configPath)) {
        config = parseConfig(await readFile(configPath, 'utf8'));
      } else if (creating) {
        config = parseConfig(DEFAULT_CONFIG_YML);
      } else {
        throw new OrkError(`config.yml missing on '${branch}' branch`, 'ORK_CONFIG');
      }

      const store = new OrkStore(repoRoot, dataDir, branch, config, seam);
      store.serverAuthority = opts.serverAuthority ?? null;
      if (!(await seam.gitOk(dataDir, 'config', 'user.email'))) {
        store.identityFlags = ['-c', 'user.name=ork', '-c', 'user.email=ork@localhost'];
      }
      return store;
    } catch (err) {
      // What can only be judged after the checkout — an unparseable config.yml,
      // say — still has to hand the branch back before it reports.
      if (claimed) await OrkStore.releaseWorktree(repoRoot, dataDir, seam);
      throw err;
    }
  }

  /**
   * The data worktree on an unborn orphan branch. `--orphan` (git 2.42) is
   * the only form that never resolves HEAD, which is what a repository with
   * no commits cannot do: `git init && ork init` used to die on `invalid
   * reference: HEAD` even though an orphan branch needs nothing from the host
   * history. Older git keeps the original two-step, which does need a commit.
   */
  private static async addOrphanWorktree(
    repoRoot: string,
    dataDir: string,
    branch: string,
    seam: GitSeam,
  ): Promise<void> {
    if (await OrkStore.gitAtLeast(repoRoot, 2, 42, seam)) {
      await seam.git(repoRoot, 'worktree', 'add', '--orphan', '-b', branch, dataDir);
      return;
    }
    await seam.git(repoRoot, 'worktree', 'add', '--detach', dataDir);
    await seam.git(dataDir, 'switch', '--orphan', branch);
  }

  /** `git version 2.42.0`, `git version 2.39.3 (Apple Git-146)`. */
  private static async gitAtLeast(
    cwd: string,
    major: number,
    minor: number,
    seam: GitSeam,
  ): Promise<boolean> {
    const version = /\b(\d+)\.(\d+)/.exec(await seam.git(cwd, '--version').catch(() => ''));
    if (!version) return false;
    const [haveMajor, haveMinor] = [Number(version[1]), Number(version[2])];
    return haveMajor > major || (haveMajor === major && haveMinor >= minor);
  }

  /** Give back a worktree we claimed but turned out not to be able to use. */
  private static async releaseWorktree(
    repoRoot: string,
    dataDir: string,
    seam: GitSeam,
  ): Promise<void> {
    if (await seam.gitOk(repoRoot, 'worktree', 'remove', '--force', dataDir)) return;
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await seam.gitOk(repoRoot, 'worktree', 'prune');
  }

  private async seed(): Promise<void> {
    await mkdir(join(this.dataDir, 'nodes'), { recursive: true });
    await mkdir(join(this.dataDir, 'layout'), { recursive: true });
    await mkdir(join(this.dataDir, 'assets'), { recursive: true });
    await mkdir(join(this.dataDir, 'prompts'), { recursive: true });
    const manifest = this.serverAuthority === null ? { format: MANIFEST_FORMAT } : serverManifest(this.serverAuthority);
    await writeFile(join(this.dataDir, 'manifest.json'), JSON.stringify(manifest) + '\n');
    await writeFile(join(this.dataDir, 'config.yml'), DEFAULT_CONFIG_YML);
    for (const [name, content] of Object.entries(DEFAULT_PROMPTS)) {
      await writeFile(join(this.dataDir, 'prompts', name), content);
    }
    for (const dir of ['nodes', 'layout', 'assets']) {
      await writeFile(join(this.dataDir, dir, '.gitkeep'), '');
    }
    await this.commitAll(`ork init: seed ${this.branch} branch (format ${manifest.format})`);
  }

  /**
   * Read and check the branch's format stamp, and remember it. Remembering it
   * is the point of the `format` field: nothing but the migration may restamp
   * a branch, because a stamp bumped by an ordinary write would lock an old
   * binary out of a branch nobody had migrated yet.
   */
  /**
   * Re-read the branch's format stamp and refuse a format this build does not
   * support — the same gate `open` runs, on a store that is already open.
   *
   * The daemon holds a repository context across many commands, so the gate
   * that ran once at open is not enough: the data branch is Git, and a pull, a
   * `git checkout` or another machine's migration can raise the stamp under a
   * live context. Every explicit acquisition re-runs it, which is what makes
   * "ordinary requests are accepted only when the target repository is ready"
   * true for the second command as well as the first (specification
   * `01M21RJYQP`, decisions 2 and 3).
   */
  async revalidateFormat(): Promise<void> {
    await this.checkManifest();
  }

  /**
   * Re-read the stamp and answer this build's verdict on it, rather than
   * throwing on anything but the current format.
   *
   * What the shared daemon runs at every acquisition. `revalidateFormat` above
   * is the library gate and refuses everything outside the range; the service
   * needs the difference between the two refusals, because one of them
   * (`migrate-required`) still hands the caller a handle and answers three
   * operations on it (specification `01M21RJYQP`, decision 2).
   *
   * A format newer than this build still throws: there is no state for it and
   * no command that fixes it.
   */
  async revalidateVerdict(): Promise<FormatVerdict> {
    const found = await this.readStamp();
    if (this.serverGate()) return 'current';
    const verdict = classifyFormat(found);
    if (verdict === 'unsupported') throw formatUnsupportedError(found, this.dataDir);
    return verdict;
  }

  /**
   * Open a store for the service: no gate, and the verdict beside it.
   *
   * The one door a daemon opens a repository through. `openUnchecked` skips
   * the gate entirely and is the conversion's own door; this skips it and then
   * *classifies*, so a below-floor branch comes back as a store the migration
   * operations can address and an above-ceiling one comes back as a refusal.
   */
  static async openClassified(
    cwd: string,
    opts: StoreOptions = {},
  ): Promise<{ store: OrkStore; verdict: FormatVerdict }> {
    const store = await OrkStore.openUnchecked(cwd, opts);
    if (store.serverGate()) return { store, verdict: 'current' };
    const verdict = classifyFormat(store.stamp);
    if (verdict === 'unsupported') throw formatUnsupportedError(store.stamp, store.dataDir);
    return { store, verdict };
  }

  private async checkManifest(): Promise<void> {
    const found = await this.readStamp();
    if (this.serverGate()) return;
    assertFormatSupported(found);
  }

  /**
   * The server-authority half of the gate, on the manifest just read. For the
   * server's own store: the manifest must be exactly this authority's format-4
   * manifest (true: the branch is servable). For anyone else: a manifest that
   * requires the capability refuses (a stamp raised under a live local
   * context included); otherwise false, and the ordinary format gate judges.
   */
  private serverGate(): boolean {
    if (this.serverAuthority !== null) {
      assertServerManifest(this.observedManifest, this.serverAuthority, this.dataDir);
      return true;
    }
    if (requiresServerAuthority(this.observedManifest)) throw serverAuthorityRequiredError(this.dataDir);
    return false;
  }

  /**
   * The stamp as the branch actually carries it, judged by nobody. Separate
   * from the gate so that `openUnchecked` still reports the true format of a
   * branch this build would refuse — the migration is about to change it, and
   * it has to be able to say what it is changing it from.
   */
  private async readStamp(): Promise<unknown> {
    try {
      const manifest = JSON.parse(await readFile(join(this.dataDir, 'manifest.json'), 'utf8'));
      const found = (manifest as { format?: unknown })?.format;
      this.observedManifest = manifest;
      this.observedStamp = found;
      if (typeof found === 'number') this.observedFormat = found;
      return found;
    } catch {
      this.observedManifest = null;
      this.observedStamp = undefined;
      return undefined;
    }
  }

  // ── commits ─────────────────────────────────────────────────────────

  private async commitAll(message: string): Promise<boolean> {
    let status = await this.seam.git(this.dataDir, 'status', '--porcelain');
    if (await this.sweepTmpResidue(status)) {
      status = await this.seam.git(this.dataDir, 'status', '--porcelain');
    }
    if (status === '') return false;
    await this.seam.git(this.dataDir, 'add', '-A');
    await this.seam.git(this.dataDir, ...this.identityFlags, 'commit', '--quiet', '--no-verify', '-m', message);
    return true;
  }

  /** Delete atomic-write leftovers so `add -A` cannot commit them. */
  private async sweepTmpResidue(status: string): Promise<boolean> {
    const stray = status
      .split('\n')
      .filter((line) => line.startsWith('?? '))
      .map((line) => line.slice(3))
      .filter((file) => TMP_RESIDUE_RE.test(file));
    if (stray.length === 0) return false;
    await Promise.all(stray.map((file) => rm(join(this.dataDir, file), { force: true })));
    return true;
  }

  /**
   * Write one file and commit it as a unit. A commit can fail for reasons
   * that have nothing to do with the caller — a locked signing key, an
   * index.lock left by another git, a full disk — and the write must not
   * outlive the rejection: the file would stay on disk contradicting the
   * graph the caller was told it still had, and the next mutation's
   * `git add -A` would launder it into an unrelated commit's message.
   * So a failed commit puts the file back exactly as it was found, and the
   * original error is what the caller sees.
   */
  private async writeAndCommit(file: string, content: string, message: string): Promise<boolean> {
    const path = join(this.dataDir, file);
    const before = await readFile(path, 'utf8').catch(() => null);
    await writeFileAtomic(path, content);
    try {
      const committed = await this.commitAll(message);
      if (committed) await this.stampActivity(file);
      return committed;
    } catch (err) {
      await this.rollback(file, before);
      throw err;
    }
  }

  /**
   * The recency map's one incremental update, and the reason a write does not
   * cost a fresh log pass.
   *
   * A commit made a moment ago by this process is, by construction, the newest
   * thing that has ever touched that file — so the cached answer can be
   * corrected in place instead of thrown away and rebuilt over the whole
   * branch, which on a real branch is the difference between five milliseconds
   * and a hundred and seventy.
   *
   * The date is READ BACK off the commit rather than taken from our own clock.
   * The two are the same to within a millisecond in normal use, and are not the
   * same at all when `GIT_AUTHOR_DATE` is in the environment — at which point
   * the cache would quietly disagree with what the next full pass finds, which
   * is the one failure a cache like this must not have. One `git log -1` is a
   * cheap price for never having to reason about that.
   *
   * Only node files: nothing looks up `layout/` or `config.yml`, and a map
   * holding them would answer questions nobody asks. A cold cache is left
   * cold — the next reader builds it, and builds it including this commit.
   */
  private async stampActivity(file: string): Promise<void> {
    if (this.cachedActivity === null || !file.startsWith('nodes/')) return;
    const at = await this.seam.git(this.dataDir, 'log', '-1', `--format=${RECENCY_FORMAT}`).catch(() => '');
    // A date we could not read is one we must not guess at: drop the cache and
    // let the next reader rebuild it from the branch.
    if (at === '') this.cachedActivity = null;
    // `?.`: invalidate() may have dropped the cache during the await above. A
    // cache dropped mid-flight is rebuilt by the next reader, commit included.
    else this.cachedActivity?.set(activityKeyOf(file), at);
  }

  /** Undo one writeAndCommit. Best effort: the caller's failure is the news. */
  private async rollback(file: string, before: string | null): Promise<void> {
    try {
      const path = join(this.dataDir, file);
      if (before === null) await rm(path, { force: true });
      else await writeFileAtomic(path, before);
      // commitAll staged the write before failing, so restoring the worktree
      // alone would leave the edit in the index for the next commit to carry.
      // gitOk, not git: an unborn branch has no HEAD to reset the entry to.
      await this.seam.gitOk(this.dataDir, 'reset', '--quiet', '--', file);
    } catch {
      // Nothing left to try; the mutation's own error is already on its way up.
    }
  }

  /**
   * Every node mutation runs here: serialized against the others, and the
   * cached graph never outlives it. Dropping the cache on the failure paths
   * too is what keeps reads from diverging from disk — a rollback is itself
   * best effort, so after a failed mutation only disk is authoritative.
   */
  private async mutate<T>(op: () => Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      try {
        return await op();
      } finally {
        this.cached = null;
      }
    });
  }

  // ── reading ─────────────────────────────────────────────────────────

  /** Load (or return the cached) graph. Daemon file-watchers call invalidate(). */
  async load(force = false): Promise<Graph> {
    if (this.cached && !force) return this.cached;
    const nodesDir = join(this.dataDir, 'nodes');
    const nodes: OrkNode[] = [];
    const problems: ParseProblem[] = [];
    const entries = await readdir(nodesDir).catch(() => [] as string[]);
    for (const entry of entries.sort()) {
      if (!entry.endsWith('.md')) continue;
      const rel = `nodes/${entry}`;
      try {
        const raw = await readFile(join(nodesDir, entry), 'utf8');
        const { fm, body } = parseNodeFile(raw);
        const validated = validateFrontmatter(fm, this.config);
        nodes.push({ fm: validated, body, file: rel });
      } catch (err) {
        problems.push({ file: rel, message: (err as Error).message });
      }
    }
    this.cached = Graph.fromNodes(nodes, problems, this.config);
    return this.cached;
  }

  /**
   * When each node was last touched, cached beside the graph.
   *
   * ONE `git log` over the branch, built lazily on the first reader and held
   * until `invalidate()` drops it — the file watcher, a pull, a rebase. Our
   * own writes correct it in place rather than dropping it (`stampActivity`),
   * so a mutation never pays for the pass.
   *
   * A branch whose log cannot be read — an unborn HEAD, a repository somebody
   * moved out from under us — yields an empty map rather than an error.
   * Recency is a field ON the snapshot, not the snapshot's truth: a listing
   * that refused to print because git could not answer a date question would
   * be trading a working command for a missing ornament.
   */
  async lastActivity(force = false): Promise<ReadonlyMap<string, string>> {
    if (this.cachedActivity && !force) return this.cachedActivity;
    this.cachedActivity = await this.seam.lastActivityByNode(this.dataDir).catch(() => new Map());
    return this.cachedActivity;
  }

  /** Drop caches after external changes (file watcher, pull). Re-reads config too. */
  async invalidate(): Promise<void> {
    this.cached = null;
    // The recency map goes with the graph: an external change is a commit this
    // process did not make and could not have stamped.
    this.cachedActivity = null;
    const configPath = join(this.dataDir, 'config.yml');
    if (existsSync(configPath)) {
      this.config = parseConfig(await readFile(configPath, 'utf8'));
    }
  }

  async getNode(id: string): Promise<OrkNode> {
    const graph = await this.load();
    const node = graph.get(id);
    if (!node) throw new OrkError(`no node ${id}`, 'ORK_NOT_FOUND');
    return node;
  }

  /** Resolve a ULID or unambiguous ULID prefix / slug fragment to a node. */
  async resolve(ref: string): Promise<OrkNode> {
    const graph = await this.load();
    if (graph.has(ref)) return graph.get(ref)!;
    const needle = ref.toUpperCase();
    let matches = graph.all().filter((n) => n.fm.id.startsWith(needle));
    if (matches.length === 0) {
      const frag = ref.toLowerCase();
      matches = graph.all().filter((n) => slugOf(n.file).includes(frag));
    }
    if (matches.length === 1) return matches[0]!;
    if (matches.length === 0) throw new OrkError(`no node matches '${ref}'`, 'ORK_NOT_FOUND');
    throw new OrkError(
      `'${ref}' is ambiguous: ${matches
        .slice(0, 5)
        .map((n) => n.fm.id)
        .join(', ')}${matches.length > 5 ? ', …' : ''}`,
      'ORK_AMBIGUOUS',
    );
  }

  // ── mutations (every path commits through the queue) ────────────────

  /**
   * A freezing type stops accepting edits at either terminal category — a
   * decision that was ruled and one that went moot are both settled, and a
   * dead question quietly edited into a live one is the same forgery either
   * way. Non-freezing types never freeze, which is what keeps a doc editable
   * forever at `living` despite `living` being a done-category status.
   */
  private frozen(node: OrkNode): boolean {
    const rule = this.config.types[node.fm.type];
    if (!(rule?.freezeAtTerminal ?? rule?.freezeAtDone)) return false;
    return isTerminalCategory(statusCategory(node.fm.type, node.fm.status, this.config));
  }

  /**
   * Refuse an edit that would rewrite a record its type declares app-authored.
   * Read from live config; an absent `humanAuthored` leaves the type ordinary.
   *
   * This is an integrity-of-record measure, not a security boundary: any
   * process running as this user could rewrite the data branch's git history
   * directly, and design decision 01KZTT1H7R says such a process is trusted.
   * The store simply declines to be the instrument of a silent rewrite.
   */
  private refuseIfAppAuthored(id: string, type: string, refusal: string): void {
    if (this.config.types[type]?.humanAuthored !== false) return;
    throw new OrkAppAuthoredError(id, type, refusal);
  }

  async createNode(input: CreateNodeInput): Promise<OrkNode> {
    return this.mutate(async () => {
      const graph = await this.load(true);
      const node = this.prepareCreate(graph, input, newUlid());
      await this.writeAndCommit(
        node.file,
        serializeNodeFile(node.fm, node.body),
        `node: create ${node.fm.id} ${slugify(node.fm.title)}`,
      );
      return node;
    });
  }

  /**
   * Everything a creation checks, against the graph loaded inside its queued
   * mutation, and the node it would write — shared by the local creation and
   * the server's reserved one, so the two cannot drift apart on validation.
   */
  private prepareCreate(graph: Graph, input: CreateNodeInput, id: string): OrkNode {
    const raw: Record<string, unknown> = {
      id,
      type: input.type,
      title: input.title,
      // A node is born at its type's first-listed status: `todo` for a
      // feature, `proposed` for a decision, `closed` for a session record
      // that has no earlier state to be in.
      status: input.status ?? defaultStatus(input.type, this.config),
    };
    if (input.parent) raw.parent = input.parent;
    if (input.edges?.length) raw.edges = input.edges;
    if (input.bindings && Object.keys(input.bindings).length) raw.bindings = input.bindings;
    if (input.meta && Object.keys(input.meta).length) {
      // A node cannot be born claimed: acquisition is its own operation, and
      // a creation that could seed `claimed` would be one that skipped it.
      refuseProtectedMeta(input.meta, 'create metadata');
      raw.meta = input.meta;
    }
    const fm = validateFrontmatter(raw, this.config);
    if (fm.parent && !graph.has(fm.parent)) {
      throw new OrkError(`parent ${fm.parent} does not exist`, 'ORK_NOT_FOUND');
    }
    for (const edge of fm.edges ?? []) {
      if (!graph.has(edge.to)) {
        throw new OrkError(`edge target ${edge.to} does not exist`, 'ORK_NOT_FOUND');
      }
    }
    const file = `nodes/${fm.id}-${slugify(fm.title)}.md`;
    // Canonical here and not merely trimmed: what the reply carries has to
    // be byte-identical to what a read of the file will return, or the
    // version a caller computes from the reply is a version of nothing.
    return { fm, body: canonicalBody(input.body ?? ''), file };
  }

  private async patchNode(
    id: string,
    /** A function when the subject can only be written once the edit is known. */
    message: string | ((node: OrkNode) => string),
    apply: (node: OrkNode, graph: Graph) => void,
    opts: PatchOptions = {},
  ): Promise<OrkNode> {
    return this.mutate(async () => {
      const graph = await this.load(true);
      const node = this.preparePatch(graph, id, apply, opts);
      await this.writeAndCommit(
        node.file,
        serializeNodeFile(node.fm, node.body),
        typeof message === 'string' ? message : message(node),
      );
      return node;
    });
  }

  /**
   * Every rule an edit to an existing node is held to — existence, freeze,
   * app-authored provenance, claim protection, validation, parent and edge
   * targets — and the node it would write. Shared by the local path and the
   * server seam, so both refuse exactly the same edits.
   */
  private preparePatch(
    graph: Graph,
    id: string,
    apply: (node: OrkNode, graph: Graph) => void,
    opts: PatchOptions,
  ): OrkNode {
    const existing = graph.get(id);
    if (!existing) throw new OrkError(`no node ${id}`, 'ORK_NOT_FOUND');
    if (!opts.allowFrozen && this.frozen(existing)) {
      throw new OrkFrozenError(id, existing.fm.type, existing.fm.status);
    }
    // setBody, setTitle and retype rewrite the record itself; status,
    // archive, parent, meta, edges and bindings only move it around the
    // graph, and stay open so triage can still file a session record away.
    if (opts.rewritesRecord) {
      this.refuseIfAppAuthored(id, existing.fm.type, 'the store will not rewrite one');
    }

    const draft: OrkNode = {
      file: existing.file,
      body: existing.body,
      fm: JSON.parse(JSON.stringify(existing.fm)) as NodeFrontmatter,
    };
    apply(draft, graph);
    // The claim fields, checked on the way out rather than on the way in:
    // `opts.claim` is the only thing in this store allowed to have moved
    // either of them, and everything else is held to what it read.
    if (opts.claim !== true) assertClaimUnchanged(id, existing.fm.meta, draft.fm.meta);

    const fm = validateFrontmatter({ ...draft.fm } as Record<string, unknown>, this.config);
    if (fm.id !== existing.fm.id) throw new OrkError('id is immutable', 'ORK_VALIDATION');
    // Retype into such a type is refused as well. An ordinary node written
    // by hand and then given app-authored provenance is a forged record on
    // its own, and it would reopen the rewrite the check above closes:
    // retype out, edit the body, retype back.
    if (opts.rewritesRecord) {
      this.refuseIfAppAuthored(id, fm.type, 'the store will not turn a node into one');
    }
    if (fm.parent) {
      if (!graph.has(fm.parent)) throw new OrkError(`parent ${fm.parent} does not exist`, 'ORK_NOT_FOUND');
      if (graph.wouldCycle(id, fm.parent)) {
        throw new OrkError(`parent ${fm.parent} would create a cycle`, 'ORK_CYCLE');
      }
    }
    for (const edge of fm.edges ?? []) {
      if (!graph.has(edge.to)) throw new OrkError(`edge target ${edge.to} does not exist`, 'ORK_NOT_FOUND');
    }

    return { file: existing.file, body: canonicalBody(draft.body), fm };
  }

  async setStatus(id: string, status: NodeStatus): Promise<OrkNode> {
    return this.patchNode(id, `node: status ${id} → ${status}`, (node) => {
      node.fm.status = status;
    });
  }

  async setTitle(id: string, title: string): Promise<OrkNode> {
    // Title is authoritative in frontmatter; the filename slug never changes.
    return this.patchNode(
      id,
      `node: retitle ${id}`,
      (node) => {
        node.fm.title = title;
      },
      { rewritesRecord: true },
    );
  }

  async setParent(id: string, parent: string | null): Promise<OrkNode> {
    return this.patchNode(id, `node: reparent ${id} → ${parent ?? 'root'}`, (node) => {
      if (parent === null) delete node.fm.parent;
      else node.fm.parent = parent;
    });
  }

  /**
   * Retype passes the target type's full validation (design decision 16) —
   * which now includes the target's status vocabulary, and a node's status is
   * rarely a word the new type speaks. So the status comes along, translated:
   * the same category, said the target's way.
   *
   * Without that, retype deadlocks. A doc is `planned | draft | living | filed
   * | retired` and no other type declares any of those names, so no status the
   * user could set first would let the node move, and it would be a doc
   * forever. The translation is the migration's own rule — map by category —
   * applied to the one other operation that changes a node's type.
   */
  private translateStatus(node: NodeFrontmatter, target: string): string {
    const legal = statusNames(target, this.config);
    if (legal.includes(node.status)) return node.status;
    const category = statusCategory(node.type, node.status, this.config);
    const sameCategory = statusesOf(target, this.config).find((s) => s.category === category);
    // A target that cannot express the category at all — a session record has
    // only `closed` — takes its default. There is nowhere else to put it.
    return sameCategory?.name ?? defaultStatus(target, this.config);
  }

  async retype(id: string, type: string): Promise<OrkNode> {
    let from: string | undefined;
    return this.patchNode(
      id,
      // A translated status is named in the subject rather than left silent:
      // the commit log is where this graph's history gets read back from.
      (node) =>
        `node: retype ${id} → ${type}` +
        (from === node.fm.status ? '' : ` (status ${from} → ${node.fm.status})`),
      (node) => {
        from = node.fm.status;
        node.fm.status = this.translateStatus(node.fm, type);
        node.fm.type = type;
      },
      { rewritesRecord: true },
    );
  }

  async addEdge(id: string, edge: EdgeSpec): Promise<OrkNode> {
    return this.patchNode(id, `node: edge ${id} -${edge.type}→ ${edge.to}`, (node) => {
      const edges = node.fm.edges ?? [];
      if (edges.some((e) => e.to === edge.to && e.type === edge.type)) {
        throw new OrkError(`edge ${edge.type}→${edge.to} already exists`, 'ORK_DUPLICATE');
      }
      node.fm.edges = [...edges, edge];
    });
  }

  async removeEdge(id: string, edge: EdgeSpec): Promise<OrkNode> {
    return this.patchNode(id, `node: unedge ${id} -${edge.type}→ ${edge.to}`, (node) => {
      const edges = node.fm.edges ?? [];
      const next = edges.filter((e) => !(e.to === edge.to && e.type === edge.type));
      if (next.length === edges.length) {
        throw new OrkError(`no edge ${edge.type}→${edge.to} on ${id}`, 'ORK_NOT_FOUND');
      }
      node.fm.edges = next;
    });
  }

  async setBindings(
    id: string,
    patch: Record<string, number | string | null>,
  ): Promise<OrkNode> {
    const fields = Object.keys(patch).join(',');
    return this.patchNode(id, `node: bind ${id} (${fields})`, (node) => {
      const bindings: Record<string, unknown> = { ...(node.fm.bindings ?? {}) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete bindings[key];
        else bindings[key] = value;
      }
      node.fm.bindings = bindings as NodeFrontmatter['bindings'];
    });
  }

  async setMeta(id: string, patch: Record<string, unknown>): Promise<OrkNode> {
    refuseProtectedMeta(patch, '`ork meta`');
    return this.patchNode(id, `node: meta ${id}`, (node) => {
      const meta: Record<string, unknown> = { ...(node.fm.meta ?? {}) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete meta[key];
        else meta[key] = value;
      }
      node.fm.meta = meta;
    });
  }

  // ── claims ──────────────────────────────────────────────────────────
  //
  // Four operations, and the reason they are operations rather than metadata
  // writes: "Two agents claiming the same node get exactly one winner, and
  // only the holder of the claim's token can release it normally."
  //
  // Every one of them runs through `patchNode`, so every one of them reads the
  // graph and writes it inside *one* queued mutation. That is the whole
  // mechanism — the check and the commit cannot be interleaved because there
  // is nothing to interleave them with, and a second claimant queued behind
  // the first reads a graph that already has the first claim in it.
  //
  // Claims survive disconnect and restart, and have no heartbeat and no
  // expiry: they are graph state, in git, and nothing sweeps them.

  /**
   * Acquire the claim: owner label and a fresh 256-bit token, one commit.
   *
   * Conflicts even under an equal owner label — "owner labels are reusable and
   * an equal label is not proof of the same claimant". After an acquisition
   * whose response was lost, the recovery is `readClaim`, never this.
   */
  async acquireClaim(id: string, owner: string): Promise<ClaimHold> {
    const label = claimLabel(owner);
    const token = randomBytes(32).toString('hex');
    const node = await this.patchNode(id, `node: claim ${id} → ${label}`, claimAcquisition(id, label, token), {
      claim: true,
    });
    return { node, owner: label, token };
  }

  /**
   * Claim inspection: who holds this node, and which claim it is.
   *
   * A read, so it does not queue behind writes and cannot fail the way an
   * acquisition can. This is the specified recovery path after an uncertain
   * acquisition: the token is coordination data, not a secret, so reading it
   * back is how a claimant that lost its response learns whether it won.
   */
  async readClaim(id: string): Promise<ClaimState & { node: OrkNode }> {
    const graph = await this.load();
    const node = graph.get(id);
    if (!node) throw new OrkError(`no node ${id}`, 'ORK_NOT_FOUND');
    return { node, ...claimOf(node.fm.meta) };
  }

  /**
   * Normal release: the token is compared and both fields are removed in the
   * same queued operation, so a refusal means nothing changed.
   */
  async releaseClaim(id: string, token: string): Promise<ClaimRelease> {
    let owner: string | null = null;
    const node = await this.patchNode(
      id,
      () => `node: release ${id}${owner === null ? '' : ` (${owner})`}`,
      claimRelease(id, token, (held) => {
        owner = held;
      }),
      { claim: true },
    );
    return { node, owner, forced: false };
  }

  /**
   * Force-release: break the claim without its token.
   *
   * Separately named and separately reached, deliberately. "Force-release is
   * explicit and does not masquerade as normal release" — it is what breaks a
   * claim whose holder is gone, and the only exit a legacy tokenless claim
   * has. It says what it did: the owner it broke, or nothing.
   */
  async forceReleaseClaim(id: string): Promise<ClaimRelease> {
    let owner: string | null = null;
    const node = await this.patchNode(
      id,
      () =>
        owner === null
          ? `node: force-release ${id} (was unclaimed)`
          : `node: force-release ${id} (was ${owner})`,
      claimBreak((held) => {
        owner = held;
      }),
      { claim: true },
    );
    return { node, owner, forced: true };
  }

  /**
   * Replace the body, but only the body this caller read.
   *
   * The precondition is not optional (`01M21W85DD`): `expectBodyVersion` names
   * the version the new text was written against, and a save that names none
   * is refused rather than completed, because a write that reads the current
   * version for itself would overwrite exactly the competing edit the
   * precondition exists to protect.
   *
   * The load, the comparison, the validation and the commit are one
   * `patchNode`, and therefore one queued mutation: there is nothing to
   * interleave between reading the current body and writing over it, so two
   * replacements from one base produce one commit and one `ORK_BODY_CONFLICT`.
   * The same queue is why a claim taken or a status moved in between changes
   * nothing here — those commits do not touch the body, so the version they
   * leave behind is the version this caller read.
   */
  async setBody(id: string, body: string, expectBodyVersion: string): Promise<OrkNode> {
    return this.patchNode(id, `node: body ${id}`, bodyReplacement(id, body, expectBodyVersion), {
      rewritesRecord: true,
    });
  }

  /**
   * The archived flag, both directions — the one edit a frozen node accepts.
   *
   * `allowFrozen` is passed for either value, not just for archiving. A frozen
   * node that could be archived and never restored would be deletable by
   * housekeeping, in a system whose first rule is that there is no delete.
   *
   * The subject records the status the node kept, because that is the whole
   * point of the split: archiving no longer says what happened to a node, so
   * the commit log has to be able to say it was still `ruled` when it was put
   * away. The migration reads these subjects to recover the outcomes that
   * archive-as-status erased, so the shape is stable.
   */
  private async setArchived(id: string, archived: boolean): Promise<OrkNode> {
    const verb = archived ? 'archive' : 'restore';
    return this.patchNode(
      id,
      (node) => `node: ${verb} ${id} (status ${node.fm.status})`,
      (node) => {
        if (archived) node.fm.archived = true;
        else delete node.fm.archived;
      },
      { allowFrozen: true },
    );
  }

  /**
   * There is no delete anywhere in the system. Archiving is the only removal,
   * and it answers "should I see this?" without touching what happened to the
   * node — a dropped feature stays visibly dropped after it is archived.
   */
  async archive(id: string): Promise<OrkNode> {
    return this.setArchived(id, true);
  }

  /** Undoes an archive. The status was never touched, so it comes back intact. */
  async restore(id: string): Promise<OrkNode> {
    return this.setArchived(id, false);
  }

  // ── server mutation seam ────────────────────────────────────────────
  //
  // The additive path the API server writes through (spec `01M44SZ5ZZ`, §1
  // and §6). Same queue, same validation (`prepareCreate`, `preparePatch`),
  // and none of the local path's habits that a server cannot afford:
  //
  //   - The operation marker is part of the content commit itself. There is
  //     no second commit, so a commit either carries its operation or is not
  //     one of the server's.
  //   - Unknown dirt is refused, not swept: no `add -A`, no residue cleanup.
  //     Exactly one path is staged, and the index is checked to hold only it.
  //   - The answer is read off the branch after the attempt, never inferred
  //     from whether Git exited zero. A commit that landed is never rolled
  //     back — not for an error answer, not for a cache that failed after it —
  //     and an attempt the store cannot classify is reported uncertain with
  //     every file left exactly where it was.
  //
  // The local methods above keep their own contract, unchanged.
  //
  // Two obligations stay with the caller, deliberately outside this seam:
  //
  //   - An `uncertain` outcome does not latch the store. The authority that
  //     owns the graph must close its write admission until the operation is
  //     reconciled (spec §6); this seam would happily run the next write.
  //   - The queue serializes writers inside one OrkStore. Exclusion between
  //     stores or processes on one data worktree is the managed-store lock
  //     (spec §9, ticket managed-git), not something this seam provides.

  /**
   * Create a node under an ID the caller reserved beforehand.
   *
   * The reservation is used at most once: an ID already present on the
   * branch — as a node, a node file or a file the loader could not read — is
   * refused before anything is written, so neither a replay of this operation
   * nor a different one can bring the same node into being twice.
   *
   * App-authored types are refused: generic creation does not author records
   * (spec §4). Every other rule is the local creation's own.
   */
  async serverCreateNode(
    reservedId: string,
    input: CreateNodeInput,
    op: ServerMutationOptions,
  ): Promise<ServerMutationOutcome<OrkNode>> {
    return this.serverMutate(op, async (graph) => {
      if (!isUlid(reservedId)) {
        throw new OrkError(`reserved node ID '${reservedId}' is not a ULID`, 'ORK_VALIDATION');
      }
      await this.refuseUsedReservation(graph, reservedId);
      if (Object.hasOwn(this.config.types, input.type)) {
        this.refuseIfAppAuthored(reservedId, input.type, 'generic create will not author one');
      }
      const node = this.prepareCreate(graph, input, reservedId);
      return {
        file: node.file,
        content: serializeNodeFile(node.fm, node.body),
        subject: `node: create ${reservedId} ${slugify(node.fm.title)}`,
        affectedIds: [reservedId],
        reservedIds: [reservedId],
        result: node,
      };
    });
  }

  /**
   * Replace a body, but only the body the caller read — the local conditional
   * save's rule exactly, with a definite outcome. The same canonical body
   * again is a `noop`: no commit, the unchanged revision.
   */
  async serverSetBody(
    id: string,
    body: string,
    expectBodyVersion: string,
    op: ServerMutationOptions,
  ): Promise<ServerMutationOutcome<OrkNode>> {
    return this.serverMutate(op, async (graph) => {
      const node = this.preparePatch(graph, id, bodyReplacement(id, body, expectBodyVersion), {
        rewritesRecord: true,
      });
      return {
        file: node.file,
        content: serializeNodeFile(node.fm, node.body),
        subject: `node: body ${id}`,
        affectedIds: [id],
        reservedIds: [],
        result: node,
        // Compared canonically, so a hand-formatted file holding the same
        // body is not rewritten into a commit that changes nothing.
        unchanged: node.body === graph.get(id)?.body,
      };
    });
  }

  // ── server claims and close-outs (ticket `01M44WR77D`) ──────────────
  //
  // The local claim rules exactly (`claimAcquisition`, `claimRelease`,
  // `claimBreak` through `preparePatch` with `claim: true`, so freeze and
  // every other edit rule still hold) with a definite outcome. The token a
  // server acquisition mints is graph data in the content commit: what a
  // reconciler reads back after a lost answer, never a bearer credential.

  /**
   * Acquire the claim under a fresh token. One winner whatever the labels:
   * the node must be unclaimed when this reaches the front of the queue.
   */
  async serverAcquireClaim(id: string, owner: string, op: ServerMutationOptions): Promise<ServerMutationOutcome<OrkNode>> {
    return this.serverMutate(op, async (graph) => {
      const label = claimLabel(owner);
      const token = randomBytes(32).toString('hex');
      const node = this.preparePatch(graph, id, claimAcquisition(id, label, token), { claim: true });
      return {
        file: node.file,
        content: serializeNodeFile(node.fm, node.body),
        subject: `node: claim ${id} → ${slugify(label)}`,
        affectedIds: [id],
        reservedIds: [],
        result: node,
      };
    });
  }

  /** Normal release: the current token, compared inside the queue. */
  async serverReleaseClaim(id: string, token: string, op: ServerMutationOptions): Promise<ServerMutationOutcome<OrkNode>> {
    return this.serverMutate(op, async (graph) => {
      let owner: string | null = null;
      const node = this.preparePatch(
        graph,
        id,
        claimRelease(id, token, (held) => {
          owner = held;
        }),
        { claim: true },
      );
      return {
        file: node.file,
        content: serializeNodeFile(node.fm, node.body),
        subject: `node: release ${id}${owner === null ? '' : ` (${slugify(owner)})`}`,
        affectedIds: [id],
        reservedIds: [],
        result: node,
      };
    });
  }

  /**
   * Force-release the claim the caller inspected, and only that one: its
   * claim version is compared inside the queue, so a replacement claim taken
   * since the inspection is never broken. An unclaimed node inspected as
   * unclaimed is a no-op.
   */
  async serverForceReleaseClaim(
    id: string,
    expectClaimVersion: string,
    op: ServerMutationOptions,
  ): Promise<ServerMutationOutcome<OrkNode>> {
    return this.serverMutate(op, async (graph) => {
      const existing = graph.get(id);
      if (existing === undefined) throw new OrkError(`no node ${id}`, 'ORK_NOT_FOUND');
      if (claimVersion(existing.fm) !== expectClaimVersion) {
        throw new OrkError(`the claim on ${id} is not the one inspected — nothing was released`, 'ORK_OBJECT_CONFLICT');
      }
      let owner: string | null = null;
      const node = this.preparePatch(
        graph,
        id,
        claimBreak((held) => {
          owner = held;
        }),
        { claim: true },
      );
      return {
        file: node.file,
        content: serializeNodeFile(node.fm, node.body),
        subject: `node: force-release ${id} (${owner === null ? 'was unclaimed' : `was ${slugify(owner)}`})`,
        affectedIds: [id],
        reservedIds: [],
        result: node,
        unchanged: claimVersion(node.fm) === expectClaimVersion,
      };
    });
  }

  /**
   * Write a session close-out record under a reserved ID — the sanctioned
   * path, and the only one by which this store authors an app-authored
   * record for the server. The rules are `ork session close`'s: a summary
   * that is not blank, not the untouched `close.md` template and not too thin
   * to be a durable artifact; the record is a `session` born at its type's
   * done-category status, parented on an existing node of this graph.
   * Generic creation still refuses the type (`serverCreateNode`).
   */
  async serverCloseout(
    reservedId: string,
    input: { parentId: string; markdown: string; title?: string },
    op: ServerMutationOptions,
  ): Promise<ServerMutationOutcome<OrkNode>> {
    return this.serverMutate(op, async (graph) => {
      if (!isUlid(reservedId)) {
        throw new OrkError(`reserved node ID '${reservedId}' is not a ULID`, 'ORK_VALIDATION');
      }
      await this.refuseUsedReservation(graph, reservedId);
      const parent = graph.get(input.parentId);
      if (parent === undefined) throw new OrkError(`parent ${input.parentId} does not exist`, 'ORK_NOT_FOUND');
      const rule = this.config.types[SESSION_TYPE];
      if (rule === undefined || rule.humanAuthored !== false) {
        throw new OrkError(`this graph declares no app-authored '${SESSION_TYPE}' type to record a close-out as`, 'ORK_VALIDATION');
      }
      const summary = typeof input.markdown === 'string' ? input.markdown.trim() : '';
      if (summary === '') throw new OrkError('a close-out summary is required (blank refused)', 'ORK_VALIDATION');
      const template = await this.readPrompt('close.md').catch(() => null);
      if (template !== null && summary === template.trim()) {
        throw new OrkError('the close-out summary is the untouched template — fill it in', 'ORK_VALIDATION');
      }
      if (summary.replace(/\s/g, '').length < CLOSEOUT_MIN_CHARS) {
        throw new OrkError('the close-out summary is too thin to be a durable artifact — say what changed', 'ORK_VALIDATION');
      }
      const title = input.title === undefined ? `session: ${parent.fm.title}` : input.title.trim();
      if (title === '') throw new OrkError('a close-out title cannot be blank', 'ORK_VALIDATION');
      const status = statusesOf(SESSION_TYPE, this.config).find((s) => s.category === 'done')?.name;
      const node = this.prepareCreate(
        graph,
        { type: SESSION_TYPE, title, ...(status === undefined ? {} : { status }), parent: parent.fm.id, body: summary },
        reservedId,
      );
      return {
        file: node.file,
        content: serializeNodeFile(node.fm, node.body),
        subject: `session: close ${reservedId} for ${parent.fm.id}`,
        affectedIds: [reservedId],
        reservedIds: [reservedId],
        result: node,
      };
    });
  }

  // ── server taxonomy and graph-owned layout (ticket `01M44WR8TY`) ──
  //
  // Whole-artifact writes with a definite outcome: the addressed artifact's
  // version is compared inside the queue, the result is validated before a
  // byte is written, and the one changed file is committed with the marker.
  // They change no node, so their marker names no affected ID. The local
  // `addTypes`, `adoptSeedTypes` and `writeLayout` keep their own contract.

  /**
   * The version of one canvas's layout as the worktree holds it — the
   * accepted head, whenever no write is mid-queue — computed exactly as
   * `readLayout`'s answer is. A canvas with no layout has the absent version.
   */
  async layoutVersion(canvasId: string): Promise<string> {
    return layoutVersionOf(await this.readArtifact(await this.layoutFile(canvasId)));
  }

  /**
   * The one file a canvas ID names, refused before anything is read from it
   * when it is not that canvas's own: a bad ID, or a name that differs from an
   * existing layout only by case. On a case-insensitive filesystem such a name
   * opens the other canvas's file, so it is refused here — ahead of any
   * version read — rather than compared as though it were that canvas.
   */
  private async layoutFile(canvasId: string): Promise<string> {
    if (typeof canvasId !== 'string' || !CANVAS_ID_RE.test(canvasId)) throw new OrkError(`bad canvas id '${canvasId}'`, 'ORK_VALIDATION');
    const name = `${canvasId}.json`;
    const dir = join(this.dataDir, 'layout');
    const stat = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (stat === null) return `layout/${name}`;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new OrkError('layout is not a regular graph artifact directory — refusing to follow it', 'ORK_VALIDATION');
    const alias = (await readdir(dir)).find((entry) => entry !== name && entry.toLowerCase() === name.toLowerCase());
    if (alias !== undefined) {
      throw new OrkError(`canvas '${canvasId}' differs from the existing layout ${alias} only by case — refusing to alias it`, 'ORK_VALIDATION');
    }
    return `layout/${name}`;
  }

  /**
   * Replace one canvas's graph-owned layout document, but only the version
   * the caller read. The value must be a JSON object; it is written as the
   * local store always wrote it. The same document again — compared as JSON,
   * not as bytes — is a `noop`.
   *
   * The canvas ID names exactly one file under `layout/`, and nothing else is
   * reachable: a symlink or non-regular file on the way refuses, and so does
   * a canvas whose file name differs from an existing one only by case, which
   * a case-insensitive filesystem would make the same file.
   */
  async serverWriteLayout(
    canvasId: string,
    layout: unknown,
    expectVersion: string,
    op: ServerMutationOptions,
  ): Promise<ServerMutationOutcome<ServerArtifactResult>> {
    return this.serverMutate(op, async () => {
      const file = await this.layoutFile(canvasId);
      if (!isLayoutDocument(layout)) throw new OrkError('a layout document is a JSON object', 'ORK_VALIDATION');
      const current = layoutVersionOf(await this.readArtifact(file));
      if (current !== expectVersion) {
        throw new OrkError(`the layout of canvas ${canvasId} is not the version expected — nothing was written`, 'ORK_OBJECT_CONFLICT');
      }
      const content = JSON.stringify(layout, null, 2) + '\n';
      const version = layoutVersionOf(content);
      await mkdir(join(this.dataDir, 'layout'), { recursive: true });
      return {
        file,
        content,
        subject: `layout: ${canvasId}`,
        affectedIds: [],
        reservedIds: [],
        result: { canvasId, version },
        unchanged: version === current,
      };
    });
  }

  /**
   * Add the named types to the taxonomy — a seed type's own block verbatim,
   * any other name the scaffold or, when `statuses` declares its lifecycle,
   * exactly those statuses, as `addTypes` does locally — but only to the
   * configuration version the caller read. Names already declared are the
   * no-op set; when every name is, the outcome is a `noop`. A declaration
   * naming one of them refuses.
   */
  async serverAddTypes(
    names: readonly string[],
    expectConfigVersion: string,
    op: ServerMutationOptions,
    statuses: DeclaredStatuses = {},
  ): Promise<ServerMutationOutcome<ServerArtifactResult>> {
    return this.serverApplyTypeAdditions(() => names, expectConfigVersion, op, statuses);
  }

  /** Every seed type the configuration lacks, adopted verbatim, against the configuration version read. */
  async serverAdoptSeedTypes(
    expectConfigVersion: string,
    op: ServerMutationOptions,
  ): Promise<ServerMutationOutcome<ServerArtifactResult>> {
    return this.serverApplyTypeAdditions((have) => missingSeedTypes(have), expectConfigVersion, op);
  }

  private async serverApplyTypeAdditions(
    select: (have: string[]) => readonly string[],
    expectConfigVersion: string,
    op: ServerMutationOptions,
    statuses: DeclaredStatuses = {},
  ): Promise<ServerMutationOutcome<ServerArtifactResult>> {
    return this.serverMutate(op, async () => {
      const file = 'config.yml';
      const text = await this.readArtifact(file);
      if (text === null) throw new OrkError('config.yml is missing on the data branch', 'ORK_UNAVAILABLE');
      const current = validated(() => parseConfig(text), 'the configuration does not parse');
      const currentVersion = configVersionOf(current);
      if (currentVersion !== expectConfigVersion) {
        throw new OrkError('the configuration is not the version expected — nothing was written', 'ORK_OBJECT_CONFLICT');
      }
      const result = validated(() => addTypesToConfig(text, select(typeNamesIn(text)), undefined, statuses), 'the types cannot be added');
      if (result.added.length === 0) {
        return { file, content: text, subject: 'config: unchanged', affectedIds: [], reservedIds: [], result: { added: [], configVersion: currentVersion }, unchanged: true };
      }
      // Before the write, never after: the resulting taxonomy parses, and only adds.
      const next = validated(() => parseConfig(result.text), 'the resulting taxonomy does not validate');
      const added = result.added.map((a) => a.name);
      assertTaxonomyAddition(current, next, added);
      return {
        file,
        content: result.text,
        subject: addTypeCommitMessage(result.added).split('\n')[0]!,
        affectedIds: [],
        reservedIds: [],
        result: { added, configVersion: configVersionOf(next) },
        committed: () => {
          this.config = next;
        },
      };
    });
  }

  /**
   * A graph artifact's committed text, or null when there is none — reached
   * without following a link: every component must be a real directory and
   * the file a regular file, or the write refuses. Server writes start from a
   * clean tree, so this is the accepted head's content.
   */
  private async readArtifact(file: string): Promise<string | null> {
    const parts = file.split('/');
    let path = this.dataDir;
    for (let i = 0; i < parts.length; i += 1) {
      path = join(path, parts[i]!);
      const stat = await lstat(path).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (stat === null) return null;
      const last = i === parts.length - 1;
      if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) {
        throw new OrkError(`${file} is not a regular graph artifact — refusing to follow it`, 'ORK_VALIDATION');
      }
    }
    return readFile(path, 'utf8');
  }

  /**
   * One structural edit — title, status, parent, type, one edge, a metadata
   * or binding patch, archive or restore — compared against exactly the
   * semantic object it replaces (`structural.ts`) inside this queued
   * mutation, then held to every rule the local edit is (`preparePatch`):
   * freeze with its archive/restore exception, app-authored provenance for
   * title and type, the protected claim fields, the live configuration,
   * parent and edge targets inside this graph and cycles. An edit that leaves
   * the node saying what it already said is a `noop`: no commit.
   */
  async serverEditNode(edit: StructuralEdit, op: ServerMutationOptions): Promise<ServerMutationOutcome<OrkNode>> {
    return this.serverMutate(op, async (graph) => {
      const named: unknown = (edit as { operation?: unknown } | null)?.operation;
      if (!isStructuralOperation(named)) throw new OrkError(`'${String(named)}' is not a structural edit`, 'ORK_VALIDATION');
      const existing = graph.get(edit.nodeId);
      if (!existing) throw new OrkError(`no node ${edit.nodeId}`, 'ORK_NOT_FOUND');
      assertStructuralPreconditions(existing.fm, edit);
      if (edit.operation === 'setMeta') refuseProtectedMeta(edit.patch, 'a metadata patch');
      const node = this.preparePatch(
        graph,
        edit.nodeId,
        (draft) => applyStructuralEdit(draft.fm, edit, (fm, type) => this.translateStatus(fm, type)),
        {
          rewritesRecord: structuralRewritesRecord(edit.operation),
          allowFrozen: structuralAllowsFrozen(edit.operation),
        },
      );
      return {
        file: node.file,
        content: serializeNodeFile(node.fm, node.body),
        subject: structuralSubject(edit, existing.fm, node.fm),
        affectedIds: [edit.nodeId],
        reservedIds: [],
        result: node,
        // Compared canonically, so a hand-formatted file saying the same
        // thing is not rewritten into a commit that changes nothing.
        unchanged: sameFrontmatter(existing.fm, node.fm) && node.body === existing.body,
      };
    });
  }

  /**
   * One commit as the branch has it — parents, files touched and the marker
   * it carries, or null. What a caller verifies a committed outcome against,
   * and what a reconciler reads after an uncertain one.
   */
  async readOperationMarker(revision: string): Promise<OperationCommit> {
    if (typeof revision !== 'string' || !REVISION_RE.test(revision)) {
      throw new OrkError(`'${revision}' is not a full commit ID`, 'ORK_VALIDATION');
    }
    const [self, ...parents] = (
      await this.seam.git(this.dataDir, 'rev-list', '--parents', '-n1', `${revision}^{commit}`)
    ).split(' ');
    const message = await this.seam.git(this.dataDir, 'log', '-1', '--format=%B', self!);
    const files = await this.seam.git(
      this.dataDir,
      'diff-tree',
      '--root',
      '--no-commit-id',
      '--name-only',
      '-r',
      '-z',
      self!,
    );
    return {
      revision: self!,
      parents,
      files: files.split('\0').filter(Boolean),
      marker: parseOperationMarker(message),
    };
  }

  /**
   * The server path's one commit sequence. Everything before the commit is
   * definite and leaves the tree as found; everything after it is read back
   * from the branch.
   */
  private async serverMutate<T>(
    op: ServerMutationOptions,
    plan: (graph: Graph) => Promise<ServerPlan<T>>,
  ): Promise<ServerMutationOutcome<T>> {
    return this.mutate(async () => {
      let parent: string;
      try {
        parent = await this.branchHead();
      } catch (err) {
        return {
          outcome: 'precommit-failure',
          error: asOrkError(err, 'ORK_UNAVAILABLE', 'the data branch head could not be read'),
          revision: null,
        };
      }

      let planned: ServerPlan<T>;
      let before: string | null;
      try {
        assertOperationIdentity(op);
        if (op.expectRevision !== undefined) {
          if (typeof op.expectRevision !== 'string' || !REVISION_RE.test(op.expectRevision)) {
            throw new OrkError('expectRevision must be a full commit ID', 'ORK_VALIDATION');
          }
          if (op.expectRevision !== parent) {
            throw new OrkError(
              `the data branch is at ${parent}, not the expected ${op.expectRevision} — nothing was written`,
              'ORK_OBJECT_CONFLICT',
            );
          }
        }
        await this.refuseUnknownDirt();
        planned = await plan(await this.load(true));
        before = await readFile(join(this.dataDir, planned.file), 'utf8').catch((err) => {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw err;
        });
      } catch (err) {
        return {
          outcome: 'precommit-failure',
          error: asOrkError(err, 'ORK_UNAVAILABLE', 'refused before commit'),
          revision: parent,
        };
      }

      if (planned.unchanged === true || before === planned.content) {
        return { outcome: 'noop', changed: false, result: planned.result, revision: parent };
      }

      const marker: OperationMarker = {
        version: OPERATION_MARKER_VERSION,
        operationId: op.operationId,
        operation: op.operation,
        actorId: op.actorId,
        generation: op.generation,
        requestDigest: op.requestDigest,
        auditTime: op.auditTime ?? new Date().toISOString(),
        parentRevision: parent,
        affectedIds: planned.affectedIds,
        reservedIds: planned.reservedIds,
      };

      try {
        await writeFileAtomic(join(this.dataDir, planned.file), planned.content);
        await this.seam.git(this.dataDir, 'add', '--', planned.file);
        const staged = (await this.seam.git(this.dataDir, 'diff', '--cached', '--name-only', '-z'))
          .split('\0')
          .filter(Boolean);
        if (staged.length !== 1 || staged[0] !== planned.file) {
          throw recoveryRequired(`the index holds ${staged.join(', ')} rather than only ${planned.file}`);
        }
      } catch (err) {
        return this.unwindUncommitted(
          planned.file,
          before,
          parent,
          asOrkError(err, 'ORK_COMMIT_FAILED', 'staging failed'),
        );
      }

      let commitError: unknown = null;
      try {
        // No hook of any kind runs here — `--no-verify` alone would still run
        // prepare-commit-msg, which can rewrite the marker, and post-commit,
        // which can dirty the tree after the fact — and nothing signs.
        await this.seam.git(
          this.dataDir,
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgSign=false',
          ...this.identityFlags,
          'commit',
          '--quiet',
          '--no-verify',
          '--cleanup=verbatim',
          '-m',
          planned.subject,
          '-m',
          formatOperationMarker(marker),
        );
      } catch (err) {
        commitError = err;
      }

      let observed: string | null = null;
      try {
        observed = await this.branchHead();
      } catch {
        // Unreadable: classified below as uncertain.
      }

      if (observed === parent) {
        // The branch did not move, so no commit landed: the attempt is over
        // and the tree goes back to exactly what it was before it.
        const reason =
          commitError ?? new Error('git commit reported success but the branch did not move');
        return this.unwindUncommitted(
          planned.file,
          before,
          parent,
          asOrkError(reason, 'ORK_COMMIT_FAILED', 'the commit failed and the branch did not move'),
        );
      }

      const uncertain = (why: string): ServerUncertain => {
        this.cachedActivity = null;
        const error = recoveryRequired(
          `operation ${op.operationId}: ${why} — nothing was rolled back; reconcile against the marker`,
        );
        if (commitError !== null) (error as { cause?: unknown }).cause = commitError;
        return { outcome: 'uncertain', error, parentRevision: parent, observedRevision: observed };
      };
      if (observed === null) return uncertain('the branch head could not be read after the commit attempt');

      let landed: OperationCommit;
      try {
        landed = await this.readOperationMarker(observed);
      } catch {
        return uncertain(`the commit at ${observed} could not be read back`);
      }
      if (
        landed.parents.length !== 1 ||
        landed.parents[0] !== parent ||
        landed.files.length !== 1 ||
        landed.files[0] !== planned.file ||
        landed.marker === null ||
        !sameMarker(landed.marker, marker)
      ) {
        return uncertain(`the branch moved to ${observed}, which is not this operation's commit`);
      }
      // The commit is this operation's; its content must be too. A writer
      // that rewrote the file between the write and the staging would
      // otherwise have its bytes committed under this marker, and the result
      // reported here would describe text that is not on the branch.
      let blob: string;
      try {
        blob = await this.seam.git(this.dataDir, 'rev-parse', '--verify', `${observed}:${planned.file}`);
      } catch {
        return uncertain(`the content committed at ${observed} could not be read back`);
      }
      if (blob !== gitBlobId(planned.content, observed.length === 64 ? 'sha256' : 'sha1')) {
        return uncertain(`the commit at ${observed} holds content other than this operation planned`);
      }

      // Committed. From here nothing may undo it: a failure is a warning.
      planned.committed?.();
      const warnings: string[] = [];
      if (commitError !== null) {
        warnings.push(`the commit answered with an error but landed: ${(commitError as Error)?.message ?? commitError}`);
      }
      try {
        await this.stampActivity(planned.file);
      } catch (err) {
        this.cachedActivity = null;
        warnings.push(`recency cache update failed and was dropped: ${(err as Error)?.message ?? err}`);
      }
      return {
        outcome: 'committed',
        changed: true,
        result: planned.result,
        revision: observed,
        parentRevision: parent,
        marker: landed.marker,
        warnings,
      };
    });
  }

  /** The data branch's own ref, resolved to a commit. */
  private async branchHead(): Promise<string> {
    return this.seam.git(this.dataDir, 'rev-parse', '--verify', `refs/heads/${this.branch}^{commit}`);
  }

  /**
   * Put back the one file a server mutation wrote, before any commit landed.
   * Safe because the tree was clean when the mutation started: the file's
   * previous content is the committed content. If even this fails the
   * outcome is still a definite precommit failure — no commit exists — and
   * the residue is left for the next server write to refuse.
   */
  private async unwindUncommitted(
    file: string,
    before: string | null,
    parent: string,
    error: OrkError,
  ): Promise<ServerPrecommitFailure> {
    try {
      const path = join(this.dataDir, file);
      if (before === null) await rm(path, { force: true });
      else await writeFileAtomic(path, before);
      await this.seam.git(this.dataDir, 'reset', '--quiet', '--', file);
    } catch (err) {
      error.message += ` (and the uncommitted write could not be put back: ${(err as Error)?.message ?? err})`;
    }
    return { outcome: 'precommit-failure', error, revision: parent };
  }

  /**
   * Refuse a reserved ID the branch already holds in any form — a loaded
   * node, a node file by name, or a file the loader could not read that so
   * much as mentions it. An unreadable file has no trustworthy identity, so
   * one naming the ID anywhere (a hand-named file declaring it, say) makes
   * the reservation ambiguous, and an ambiguous reservation is refused.
   */
  private async refuseUsedReservation(graph: Graph, id: string): Promise<void> {
    const entries = await readdir(join(this.dataDir, 'nodes')).catch(() => [] as string[]);
    const named = entries.some((entry) => entry === `${id}.md` || entry.startsWith(`${id}-`));
    let problem = false;
    for (const { file } of graph.problems) {
      if (file.includes(id)) problem = true;
      else {
        const raw = await readFile(join(this.dataDir, file), 'utf8').catch(() => '');
        if (raw.includes(id)) problem = true;
      }
      if (problem) break;
    }
    if (graph.has(id) || named || problem) {
      throw new OrkError(`reserved node ID ${id} is already in use — nothing was written`, 'ORK_OBJECT_CONFLICT');
    }
  }

  /**
   * The managed-store rule: a server mutation starts from a tree that holds
   * exactly the branch head, or it does not start. Untracked files, ignored
   * files, edits, staged entries, hidden index flags, an operation in
   * progress or a detached worktree are all somebody else's state — refused
   * and preserved for an operator, never swept into this operation's commit.
   *
   * Ignored files count: the loader reads `nodes/*.md` from disk whatever Git
   * thinks of them, so an ignored node file would take part in validation —
   * a parent or edge target the branch does not hold — while never showing
   * as dirt. Every ignore source applies (`info/exclude`, a data-branch
   * `.gitignore`, `core.excludesFile`), and so does every path.
   */
  private async refuseUnknownDirt(): Promise<void> {
    const symbolic = await this.seam.git(this.dataDir, 'symbolic-ref', '-q', 'HEAD').catch(() => '');
    if (symbolic !== `refs/heads/${this.branch}`) {
      throw recoveryRequired(
        `the data worktree is not on refs/heads/${this.branch} — refusing, and leaving it as found`,
      );
    }
    const dirty = (
      await this.seam.git(
        this.dataDir,
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignored=matching',
      )
    )
      .split('\0')
      .filter((entry) => /^[ -~]{2} /.test(entry))
      .map((entry) => entry.slice(3));
    const hidden = (await this.seam.git(this.dataDir, 'ls-files', '-v', '-z'))
      .split('\0')
      .filter((entry) => /^[a-zSM] /.test(entry))
      .map((entry) => entry.slice(2));
    const inProgress: string[] = [];
    const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
    const paths = (
      await this.seam.git(this.dataDir, 'rev-parse', ...markers.flatMap((m) => ['--git-path', m]))
    ).split('\n');
    paths.forEach((path, i) => {
      if (existsSync(isAbsolute(path) ? path : join(this.dataDir, path))) inProgress.push(markers[i]!);
    });
    const found = [...dirty, ...hidden.map((f) => `${f} (hidden index flag)`), ...inProgress];
    if (found.length === 0) return;
    throw recoveryRequired(
      'the data worktree holds changes this operation did not make — refusing, and leaving them ' +
        `for inspection: ${found.slice(0, 10).join(', ')}${found.length > 10 ? ', …' : ''}`,
    );
  }

  // ── layout ──────────────────────────────────────────────────────────

  async readLayout(canvasId: string): Promise<unknown | null> {
    if (!CANVAS_ID_RE.test(canvasId)) throw new OrkError(`bad canvas id '${canvasId}'`, 'ORK_VALIDATION');
    try {
      return JSON.parse(await readFile(join(this.dataDir, 'layout', `${canvasId}.json`), 'utf8'));
    } catch {
      return null;
    }
  }

  /** Callers coalesce (idle / canvas close); every call here is one commit. */
  async writeLayout(canvasId: string, data: unknown): Promise<boolean> {
    if (!CANVAS_ID_RE.test(canvasId)) throw new OrkError(`bad canvas id '${canvasId}'`, 'ORK_VALIDATION');
    return this.queue.run(async () => {
      await mkdir(join(this.dataDir, 'layout'), { recursive: true });
      const file = `layout/${canvasId}.json`;
      const next = JSON.stringify(data, null, 2) + '\n';
      const current = await readFile(join(this.dataDir, file), 'utf8').catch(() => null);
      if (current === next) return false;
      // Not a node write, so the graph cache stays: invalidating it here would
      // re-read every node file on each canvas save.
      return this.writeAndCommit(file, next, `layout: ${canvasId}`);
    });
  }

  // ── prompts ─────────────────────────────────────────────────────────

  async readPrompt(name: string): Promise<string> {
    if (!/^[0-9A-Za-z._-]+$/.test(name) || name.includes('..')) {
      throw new OrkError(`bad prompt name '${name}'`, 'ORK_VALIDATION');
    }
    try {
      return await readFile(join(this.dataDir, 'prompts', name), 'utf8');
    } catch {
      throw new OrkError(`no prompt template '${name}'`, 'ORK_NOT_FOUND');
    }
  }

  // ── taxonomy ────────────────────────────────────────────────────────

  /**
   * Add type blocks to `config.yml` — one commit, whatever the count.
   *
   * The whole point of routing this through the store rather than letting a
   * caller edit the hidden worktree: the write is serialized against every
   * other mutation, it is committed by the same `add -A` discipline, a failed
   * commit puts the file back, and the config this process is holding is
   * replaced only once the new one is on the branch.
   *
   * Validation happens on the resulting **text**, before a byte is written. A
   * block that `parseConfig` rejects never reaches disk, so the failure mode is
   * an error message rather than a data branch nothing can open.
   */
  async addTypes(names: readonly string[], statuses: DeclaredStatuses = {}): Promise<AddTypesResult> {
    return this.applyTypeAdditions(() => names, statuses);
  }

  /**
   * Every seed type this branch is missing, adopted verbatim, in one commit.
   * The diff is computed inside the lock so it cannot be stale by the time it
   * is written, and it is the primitive above that does the adding.
   */
  async adoptSeedTypes(): Promise<AddTypesResult> {
    return this.applyTypeAdditions((have) => missingSeedTypes(have));
  }

  private async applyTypeAdditions(
    select: (have: string[]) => readonly string[],
    statuses: DeclaredStatuses = {},
  ): Promise<AddTypesResult> {
    return this.mutate(async () => {
      const file = 'config.yml';
      const current = await readFile(join(this.dataDir, file), 'utf8');
      const result = addTypesToConfig(current, select(typeNamesIn(current)), undefined, statuses);
      if (result.added.length === 0) {
        return { added: [], present: result.present, commit: null };
      }
      // Before the write, never after: this is the gate the whole command
      // exists to put between a hand edit and the branch.
      const config = parseConfig(result.text);
      await this.writeAndCommit(file, result.text, addTypeCommitMessage(result.added));
      this.config = config;
      return {
        added: result.added,
        present: result.present,
        commit: await this.seam.git(this.dataDir, 'rev-parse', 'HEAD'),
      };
    });
  }

  // ── sync ────────────────────────────────────────────────────────────

  /** pull --rebase / push with one retry. Serialized with writes. */
  async sync(): Promise<SyncResult> {
    return this.queue.run(async () => {
      const result: SyncResult = { pulled: false, pushed: false };
      if (!(await this.seam.gitOk(this.dataDir, 'remote', 'get-url', 'origin'))) {
        result.note = 'no origin remote';
        return result;
      }
      const remoteHas = await this.seam.gitOk(
        this.dataDir,
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/remotes/origin/${this.branch}`,
      );
      try {
        if (remoteHas) {
          await this.seam.git(this.dataDir, 'pull', '--rebase', '--quiet', 'origin', this.branch);
          result.pulled = true;
        }
        try {
          await this.seam.git(this.dataDir, 'push', '--quiet', '-u', 'origin', this.branch);
          result.pushed = true;
        } catch {
          await this.seam.git(this.dataDir, 'fetch', '--quiet', 'origin');
          await this.seam.git(this.dataDir, 'pull', '--rebase', '--quiet', 'origin', this.branch);
          await this.seam.git(this.dataDir, 'push', '--quiet', '-u', 'origin', this.branch);
          result.pulled = true;
          result.pushed = true;
        }
      } catch (err) {
        // Whatever failed, a pull may already have rewritten the worktree —
        // including config.yml, which nothing else re-reads. invalidate()
        // drops the graph before it parses the config, so a corrupt pulled
        // config still leaves a clean cache; swallowing its error keeps the
        // sync failure, not a parse error, as what the caller is told.
        await this.invalidate().catch(() => {});
        throw err;
      }
      await this.invalidate();
      return result;
    });
  }

  /** Append-only history for a node file (the audit log is git itself). */
  async nodeHistory(id: string): Promise<string> {
    const node = await this.getNode(id);
    return this.seam.git(this.dataDir, 'log', `--format=${HISTORY_FORMAT}`, '--date=short', '--', node.file);
  }

  /**
   * The data branch's recent commits, newest first — the activity feed's one
   * read. Raw and unfiltered: dropping `layout:` noise and coalescing bursts
   * are the feed's derivation, which stays in the client so its rules live in
   * one place. Read-only; nothing here touches the worktree.
   */
  async activityLog(count: number): Promise<ActivityCommit[]> {
    if (!Number.isInteger(count) || count < 1 || count > ACTIVITY_LOG_MAX) {
      throw new OrkError(
        `activity log count must be an integer between 1 and ${ACTIVITY_LOG_MAX}`,
        'ORK_VALIDATION',
      );
    }
    return parseActivityLog(
      await this.seam.git(this.dataDir, 'log', '-n', String(count), `--format=${ACTIVITY_FORMAT}`),
    );
  }

  async idle(): Promise<void> {
    await this.queue.idle();
  }

  /**
   * How many commits are queued or running right now.
   *
   * A drain reports progress against this (specification `01M21RJYQP`,
   * decision 2: "completes accepted operations and pending commits"), and an
   * operator watching a stop needs to see it fall rather than a spinner.
   */
  get pendingWrites(): number {
    return this.queue.depth;
  }
}
