import type { Database } from 'bun:sqlite';
import { isAbsolute, join } from 'node:path';
import { newUlid } from '@ork/core';
import { SERVER_AUTHORITY_CAPABILITY, SERVER_MANIFEST_FORMAT } from '@ork/core';
import { canonicalJson } from '@ork/core/remote';
import { ORK_RECOVERY_REQUIRED, type ManagedStateService } from '@ork/core/managed-state';
import { OrkError } from '@ork/core/types';
import { ImportError, ORK_IMPORT_MISMATCH, ORK_IMPORT_PAUSED, readCapture, type HistoryManifest } from '@ork/core/history-import';
import { conversionManifestBytes, populateImport, smokeDerivative, verifyImport, type SmokeReport, type VerificationReport } from './historyImport.js';
import { recordAudit, type AdministratorIdentity, type KeyStore, type KeyTier } from './credentials.js';
import type { AuthorizationGate } from './gate.js';
import {
  describeSelector,
  parseRepositorySelector,
  type AccessEvidence,
  type GitHubConnector,
  type RefEvidence,
  type RepositorySelector,
} from './github.js';

/**
 * GitHub repository registration: the administrator lifecycle that turns an
 * explicitly selected repository into one stable graph (specification
 * `01M44SZ5ZZ` §2, §10, §11; rulings `01M439ZQ89`, `01M42P65JP`).
 *
 * **Identity.** A registration binds GitHub's stable numeric repository ID to
 * a server-minted graph ULID, unique per provider repository across every
 * lifecycle and access state — save one explicit exception: an abandoned,
 * never-activated import the administrator released (`releaseAbandoned`) no
 * longer holds its repository for another `importHistory` attempt, which
 * imports it as a new graph (`register` still refuses it as a duplicate). Owner and name are display metadata: a rename
 * or transfer updates them (a transfer only after access is confirmed under
 * whichever installation grants the repository now); a fork is a different
 * repository ID and registers separately. Nodes are addressed by service,
 * graph and node ID together, so two graphs may hold the same node IDs.
 *
 * **App access alone enrolls nothing.** Nothing here runs because the App
 * can see a repository; `register` is an explicit owner-only administrator
 * command (private IPC), never a data-key operation.
 *
 * **Lifecycle** `staging → verified → active`, any stage → `needs-recovery`.
 * `register` resolves the selector to positive App evidence, reserves the
 * registration, graph ID and import ID in one protected transaction (the
 * duplicate check is in that transaction), then does storage work: a fresh
 * format-4 server-authority store under the reserved graph ID, enrolled with
 * the registration in one transaction, then verified. An interrupted
 * registration stays staging (or needs-recovery, with its reason); rerunning
 * with the same import ID resumes verification of that reservation, and
 * whatever an interrupted attempt left on disk is validated, never deleted
 * and never replaced. A new registration request is never an import retry.
 * `activate` moves a verified graph with no previous authority to active
 * under the service's held ownership with a fresh opaque generation.
 *
 * **Access** is independent: `connected` or `suspended`, durable in
 * `graph_access` and changed only in protected transactions — a suspension
 * inside the authorization gate, so it is linearized against every commit
 * transition. Explicit disconnect and authoritative not-granted evidence
 * suspend; content is never deleted. Positive evidence never reopens a
 * suspended graph: only the explicit `reconnect` does, for the same stable
 * repository, on a fresh positive check, and it never touches storage.
 *
 * **Verification health** (`healthy` | `degraded`) is separate from access:
 * a timeout, rate limit, provider 5xx or any indeterminate answer degrades it
 * and leaves a connected graph's admission alone. Initial registration and
 * reconnect require positive evidence.
 *
 * Every registration change is audited and advances its graph's
 * recovery-needed sequence in the transaction that makes it; health-only
 * changes are worker bookkeeping and do not.
 */

export const ORK_DUPLICATE_REGISTRATION = 'ORK_DUPLICATE_REGISTRATION';

export type Lifecycle = 'staging' | 'verified' | 'active' | 'needs-recovery';
export type AccessState = 'connected' | 'suspended';
export type VerificationHealth = 'healthy' | 'degraded';

/** A registration as the administrator sees it. Non-secret by construction. */
export interface RegistrationView {
  graphId: string;
  provider: 'github';
  repositoryId: string;
  /** Validated provider display metadata; never identity. */
  displayOwner: string;
  displayName: string;
  installationId: string;
  lifecycle: Lifecycle;
  lifecycleReason: string | null;
  storage: 'reserved' | 'started' | 'enrolled';
  importId: string;
  importMode: 'new-graph' | 'local-history';
  accessState: AccessState;
  accessReason: string | null;
  verificationHealth: VerificationHealth;
  verificationReason: string | null;
  /** The last successful positive check recorded durably. */
  lastVerifiedAt: string | null;
  forkOf: string | null;
  publication: { ref: string } | null;
  recovery: { repositoryId: string; ref: string } | null;
  registeredAt: string;
  verifiedAt: string | null;
  activatedAt: string | null;
  /** When an abandoned import was released from its repository for another attempt; null otherwise. */
  releasedAt: string | null;
}

/** What `register` and `activate` report beside the registration. */
export interface RegistrationReport {
  registration: RegistrationView;
  /**
   * Every existing service-wide data key covers this graph, as it will every
   * future registered graph: there is no per-graph grant to add or forget.
   */
  keyCoverage: {
    statement: string;
    keys: Array<{ credentialId: string; name: string; tier: KeyTier }>;
  };
  recoverySequence: { needed: number; covered: number };
}

export interface ActivationReport extends RegistrationReport {
  generation: string;
  format: {
    manifestFormat: number;
    requires: string[];
    /** Always false: the stamp refuses openers that read it; it fences no running process. */
    processFencing: false;
    note: string;
  };
}

/** What `activateImported` reports. */
export interface ImportActivationReport extends ActivationReport {
  acceptedHead: string;
  importId: string;
  github: LiveRefCheck[];
  fence: { sourceHead: string; fencedHead: string };
}

/** The server's proof, for the laptop, that an import was abandoned and never activated. */
export interface AbandonRecord {
  ork: 'handover-abandon';
  v: 1;
  serviceId: string;
  graphId: string;
  importId: string;
  lifecycle: Lifecycle;
  activatedAt: null;
  abandonedAt: string;
}

/** The lifecycle reason an abandoned import keeps forever. */
export const ABANDONED = 'handover-abandoned';

/**
 * The server's answer to `releaseAbandoned`: this abandoned, never-activated
 * import no longer holds its repository, so another attempt may import it as
 * a new graph. The released registration itself stays abandoned for ever.
 */
export interface ReleaseRecord {
  ork: 'handover-release';
  v: 1;
  serviceId: string;
  graphId: string;
  importId: string;
  repositoryId: string;
  lifecycle: Lifecycle;
  lifecycleReason: typeof ABANDONED;
  activatedAt: null;
  releasedAt: string;
}

/** The laptop's fence record, as activation reads it. */
export interface FenceArg {
  handoverId: string;
  serviceId: string;
  graphId: string;
  manifestDigest: string;
  bundleSha256: string;
  sourceHead: string;
  fencedHead: string;
  fencedManifest: string;
  fencedAt: string;
  recoveryRefs: { source: string; fenced: string };
}

const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function readFenceArg(value: unknown): FenceArg {
  const v = value as Record<string, unknown> | null;
  const bad = (what: string) => new OrkError(`the fence record is not one \`ork handover fence\` wrote (${what})`, 'ORK_VALIDATION');
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw bad('not an object');
  if (v.ork !== 'handover-fence' || v.v !== 1) throw bad('kind');
  for (const k of ['handoverId', 'serviceId', 'graphId', 'manifestDigest', 'bundleSha256', 'sourceHead', 'fencedHead', 'fencedManifest', 'fencedAt'] as const) {
    if (typeof v[k] !== 'string') throw bad(k);
  }
  if (!OID_RE.test(v.sourceHead as string) || !OID_RE.test(v.fencedHead as string)) throw bad('heads');
  const verified = v.verified as Record<string, unknown> | undefined;
  if (verified?.ref !== 'server-authority') throw bad('the fence did not read back a server-authority ref');
  const refs = v.recoveryRefs as Record<string, unknown> | undefined;
  if (typeof refs?.source !== 'string' || typeof refs?.fenced !== 'string') throw bad('recoveryRefs');
  return {
    handoverId: v.handoverId as string,
    serviceId: v.serviceId as string,
    graphId: v.graphId as string,
    manifestDigest: v.manifestDigest as string,
    bundleSha256: v.bundleSha256 as string,
    sourceHead: v.sourceHead as string,
    fencedHead: v.fencedHead as string,
    fencedManifest: v.fencedManifest as string,
    fencedAt: v.fencedAt as string,
    recoveryRefs: { source: refs.source, fenced: refs.fenced },
  };
}

export interface ReconcileOutcome {
  graphId: string;
  evidence: AccessEvidence['kind'];
  reason?: string;
  /** What changed durably, if anything. */
  changed: string[];
}

/** One live GitHub ref as an import found it. */
export interface LiveRefCheck {
  ref: string;
  state: 'absent' | 'contained';
  revision: string | null;
}

/**
 * The live GitHub graph refs an import must not leave behind: the captured
 * data branch's name on GitHub, and the configured publication ref. Each must
 * be absent, or a commit of the captured data-branch history. Read through
 * the connector at the moment of the check, never from the source's
 * last-fetched tracking ref. Throws a refusal; returns what it checked.
 */
async function checkLiveRemote(
  connector: GitHubConnector,
  target: { repositoryId: string; installationId: string; publicationRef: string | null },
  manifest: HistoryManifest,
): Promise<LiveRefCheck[]> {
  if (connector.graphRef === undefined) {
    throw new ImportError('this GitHub connector cannot read live graph refs, so a history import cannot prove GitHub holds nothing it would leave behind', 'ORK_CAPABILITY_UNSUPPORTED', 'remote-unverified');
  }
  const refs = [...new Set([`refs/heads/${manifest.source.branch}`, ...(target.publicationRef === null ? [] : [target.publicationRef])])].sort();
  const contained = new Set(manifest.history.dataBranchCommits);
  const out: LiveRefCheck[] = [];
  for (const ref of refs) {
    const found: RefEvidence = await connector.graphRef(target.repositoryId, target.installationId, ref);
    if (found.kind === 'degraded') {
      throw new ImportError(`GitHub's ${ref} could not be read live (${found.reason}); nothing proves the capture contains it — retry when the provider answers`, 'ORK_UNAVAILABLE', 'remote-unverified', { ref, provider: found.reason });
    }
    if (found.kind === 'absent') out.push({ ref, state: 'absent', revision: null });
    else if (contained.has(found.revision)) out.push({ ref, state: 'contained', revision: found.revision });
    else {
      throw new ImportError(
        `GitHub's ${ref} is at ${found.revision.slice(0, 12)}, which the captured history does not contain; reconcile it into the local data branch and capture again`,
        ORK_IMPORT_PAUSED,
        'remote-not-contained',
        { ref, remote: found.revision },
      );
    }
  }
  return out;
}

/** What `importHistory` reports beside the registration. */
export interface ImportReport extends RegistrationReport {
  /** The live GitHub refs checked just before verification was recorded. */
  github: LiveRefCheck[];
  manifestDigest: string;
  verification: VerificationReport;
  smoke: SmokeReport;
  inactive: { lifecycle: 'verified'; activated: false; statement: string };
}

interface ImportRow {
  graph_id: string;
  import_id: string;
  manifest_digest: string;
  source_head: string;
  bundle_sha256: string;
  phase: 'bound' | 'copied' | 'enrolled' | 'verified';
  imported_head: string | null;
  candidate_head: string | null;
  reason: string | null;
  bound_at: string;
  verified_at: string | null;
}

/** The non-secret provenance a binding records: source head, GitHub comparison, inventory digests. */
function importSummary(capture: ReturnType<typeof readCapture>): Record<string, unknown> {
  const m = capture.manifest;
  return {
    manifestDigest: capture.digest,
    sourceHead: m.source.head,
    graphFormat: m.source.graphFormat,
    github: { head: m.github.head, relation: m.github.relation, localOnlyCommits: m.github.localOnlyCommits },
    commits: m.history.commits,
    objects: m.history.objects,
    bundleSha256: m.bundle.sha256,
  };
}

interface Row {
  graph_id: string;
  provider: 'github';
  repository_id: string;
  display_owner: string;
  display_name: string;
  installation_id: string;
  lifecycle: Lifecycle;
  lifecycle_reason: string | null;
  storage: 'reserved' | 'started' | 'enrolled';
  import_id: string;
  import_mode: 'new-graph' | 'local-history';
  verification_health: VerificationHealth;
  verification_reason: string | null;
  last_verified_at: string | null;
  fork_of: string | null;
  publication_ref: string | null;
  recovery_repository_id: string | null;
  recovery_ref: string | null;
  recovery_installation_id: string | null;
  registered_at: string;
  verified_at: string | null;
  activated_at: string | null;
  released_at: string | null;
  access_state: AccessState | null;
  access_reason: string | null;
}

const ROW_SELECT = `
  select r.*, a.access_state, a.reason as access_reason
  from graph_registration r left join graph_access a on a.graph_id = r.graph_id`;

const toView = (row: Row): RegistrationView => ({
  graphId: row.graph_id,
  provider: row.provider,
  repositoryId: row.repository_id,
  displayOwner: row.display_owner,
  displayName: row.display_name,
  installationId: row.installation_id,
  lifecycle: row.lifecycle,
  lifecycleReason: row.lifecycle_reason,
  storage: row.storage,
  importId: row.import_id,
  importMode: row.import_mode,
  accessState: row.access_state ?? 'connected',
  accessReason: row.access_reason,
  verificationHealth: row.verification_health,
  verificationReason: row.verification_reason,
  lastVerifiedAt: row.last_verified_at,
  forkOf: row.fork_of,
  publication: row.publication_ref === null ? null : { ref: row.publication_ref },
  recovery: row.recovery_repository_id === null ? null : { repositoryId: row.recovery_repository_id, ref: row.recovery_ref! },
  registeredAt: row.registered_at,
  verifiedAt: row.verified_at,
  activatedAt: row.activated_at,
  releasedAt: row.released_at,
});

const now = (): string => new Date().toISOString();

/** A graph-storage ref: a branch ref with safe components. Never a URL, path or arbitrary remote. */
const STORAGE_REF_RE = /^refs\/heads\/(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)))[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}(?<![./])$/;
const IMPORT_ID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const GRAPH_ID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Advance one graph's recovery-needed sequence. Call inside the transaction that made the included change. */
export function advanceGraphRecoveryNeeded(db: Database, graphId: string): void {
  const scope = `graph:${graphId}`;
  db.query('insert or ignore into recovery_sequence (scope, needed, covered) values (?, 0, 0)').run(scope);
  db.query('update recovery_sequence set needed = needed + 1 where scope = ?').run(scope);
}

function event(db: Database, graphId: string, name: string, detail: Record<string, unknown> = {}): void {
  db.query('insert into registration_event (graph_id, at, event, detail) values (?, ?, ?, ?)').run(graphId, now(), name, canonicalJson(detail));
}

/** Write a graph's suspension. Call inside `AuthorizationGate.suspend`'s protected transaction. */
export function writeSuspension(db: Database, graphId: string, reason: string): void {
  db.query(
    `insert into graph_access (graph_id, access_state, reason, changed_at) values (?, 'suspended', ?, ?)
     on conflict (graph_id) do update set access_state = 'suspended', reason = excluded.reason, changed_at = excluded.changed_at`,
  ).run(graphId, reason, now());
}

function strictArgs(args: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new OrkError(`unknown argument${extra.length > 1 ? 's' : ''}: ${extra.join(', ')}`, 'ORK_VALIDATION');
}

function checkGraphId(value: unknown): string {
  if (typeof value !== 'string' || !GRAPH_ID_RE.test(value)) throw new OrkError('name the graph by its graph ID', 'ORK_VALIDATION');
  return value;
}

function checkRef(value: unknown, what: string): string {
  if (typeof value !== 'string' || !STORAGE_REF_RE.test(value)) {
    throw new OrkError(`${what} must be a branch ref such as refs/heads/ork-graph`, 'ORK_VALIDATION');
  }
  return value;
}

/** A refusal that carries safe details for the administrator. */
export class RegistryError extends OrkError {
  constructor(
    message: string,
    code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message, code);
  }
}

function evidenceRefusal(evidence: AccessEvidence, what: string): RegistryError {
  if (evidence.kind === 'degraded') {
    return new RegistryError(
      `${what} needs positive GitHub App evidence, and verification is degraded (${evidence.reason}); nothing was changed — retry when the provider answers`,
      'ORK_UNAVAILABLE',
      { verification: 'degraded', reason: evidence.reason },
    );
  }
  if (evidence.kind === 'not-granted') {
    return new RegistryError(`the GitHub App does not grant this repository (${evidence.reason}); nothing was changed`, 'ORK_SCOPE_DENIED', {
      reason: evidence.reason,
    });
  }
  return new RegistryError(`${what} refused`, 'ORK_UNAVAILABLE');
}

interface RegisterArgs {
  selector: RepositorySelector | null;
  importId: string | null;
  publicationRef: string | null;
  publishPublic: boolean;
  recovery: { selector: RepositorySelector; ref: string } | null;
}

function parseRegister(args: Record<string, unknown>): RegisterArgs {
  strictArgs(args, ['repository', 'mode', 'importId', 'publicationRef', 'publishPublic', 'recoveryRepository', 'recoveryRef']);
  const mode = args.mode ?? 'new-graph';
  if (mode === 'local-history') {
    throw new OrkError('an initial local-history import is its own administrator operation (`importHistory`), with a captured manifest', 'ORK_VALIDATION');
  }
  if (mode !== 'new-graph') throw new OrkError('mode must be new-graph', 'ORK_VALIDATION');
  if (args.importId !== undefined && (typeof args.importId !== 'string' || !IMPORT_ID_RE.test(args.importId))) {
    throw new OrkError('an import ID is the ULID a previous registration reserved', 'ORK_VALIDATION');
  }
  if (args.repository === undefined && args.importId === undefined) {
    throw new OrkError('name the GitHub repository to register (owner/name or repository ID)', 'ORK_VALIDATION');
  }
  if (args.publishPublic !== undefined && typeof args.publishPublic !== 'boolean') {
    throw new OrkError('publishPublic is true or false', 'ORK_VALIDATION');
  }
  const recovery = parseRecovery(args);
  return {
    selector: args.repository === undefined ? null : parseRepositorySelector(args.repository),
    importId: (args.importId as string | undefined) ?? null,
    publicationRef: args.publicationRef === undefined ? null : checkRef(args.publicationRef, 'publicationRef'),
    publishPublic: args.publishPublic === true,
    recovery,
  };
}

/** The optional private recovery target a registration or an import names: both its repository and its ref, or neither. */
function parseRecovery(args: Record<string, unknown>): { selector: RepositorySelector; ref: string } | null {
  if ((args.recoveryRepository === undefined) !== (args.recoveryRef === undefined)) {
    throw new OrkError('a recovery target names both its private repository and its ref', 'ORK_VALIDATION');
  }
  return args.recoveryRepository === undefined
    ? null
    : { selector: parseRepositorySelector(args.recoveryRepository), ref: checkRef(args.recoveryRef, 'recoveryRef') };
}

/**
 * Resolve a named recovery target through the App, live: it must be granted,
 * private and writable. It binds once, at reservation, and is never changed
 * afterwards. Graph publication and recovery checkpoints would write one
 * branch, so the graph repository's own publication ref refuses.
 */
async function resolveRecoveryTarget(
  connector: GitHubConnector,
  requested: { selector: RepositorySelector; ref: string },
  graph: { repositoryId: string; publicationRef: string | null },
): Promise<{ repositoryId: string; ref: string; installationId: string }> {
  const target = await connector.resolve(requested.selector);
  if (target.kind !== 'granted') throw evidenceRefusal(target, 'the recovery target');
  if (!target.repository.private) throw new OrkError('a recovery target must be a private repository', 'ORK_VALIDATION');
  if (target.grant.contents !== 'write') throw new OrkError('the GitHub App needs contents write on the recovery target', 'ORK_SCOPE_DENIED');
  if (target.repository.repositoryId === graph.repositoryId && requested.ref === graph.publicationRef) {
    throw new OrkError('the recovery ref cannot be the graph repository\'s own publication ref', 'ORK_VALIDATION');
  }
  // The installation the App reaches the recovery repository through: checkpoints check access, and upload, through it.
  return { repositoryId: target.repository.repositoryId, ref: requested.ref, installationId: target.grant.installationId };
}

/** Required access for a registration: metadata always; contents write only where publication needs it. */
function lacksAccess(evidence: Extract<AccessEvidence, { kind: 'granted' }>, publication: boolean): boolean {
  return evidence.grant.metadata !== 'read' || (publication && evidence.grant.contents !== 'write');
}

export interface GraphRegistryOptions {
  managed: ManagedStateService;
  gate: AuthorizationGate;
  keys: KeyStore;
  /** Null: no connector is configured, and registration, reconnect and verification refuse. */
  connector: GitHubConnector | null;
}

/** Who caused a change: the checked administrator, or the provider's evidence. */
export type SuspensionCause = { administrator: AdministratorIdentity } | { provider: true } | { service: string };
type Cause = SuspensionCause;

const causeLabel = (cause: Cause): string =>
  'administrator' in cause ? cause.administrator.label : 'service' in cause ? `service: ${cause.service}` : 'github-app-evidence';
const causeKind = (cause: Cause): string => ('administrator' in cause ? 'administrator' : 'service' in cause ? 'service' : 'provider');

export class GraphRegistry {
  private tail: Promise<unknown> = Promise.resolve();
  /** The last positive check per graph, in memory: worker progress, not a durable change. */
  private readonly lastChecked = new Map<string, string>();

  constructor(private readonly options: GraphRegistryOptions) {}

  private get metadata() {
    return this.options.managed.metadata;
  }

  /** Registry operations run one at a time. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private connector(): GitHubConnector {
    if (this.options.connector === null) {
      throw new OrkError('no GitHub connector is configured for this service', 'ORK_CAPABILITY_UNSUPPORTED');
    }
    return this.options.connector;
  }

  private row(graphId: string): Row | null {
    return this.metadata.read((db) => db.query<Row, [string]>(`${ROW_SELECT} where r.graph_id = ?`).get(graphId));
  }

  private requireRow(graphId: string): Row {
    const row = this.row(graphId);
    if (row === null) throw new OrkError(`no registered graph ${graphId}`, 'ORK_GRAPH_NOT_FOUND');
    return row;
  }

  /** Every registration, in graph-ID order. */
  list(): RegistrationView[] {
    return this.metadata.read((db) => db.query<Row, []>(`${ROW_SELECT} order by r.graph_id`).all().map(toView));
  }

  get(graphId: string): RegistrationView | null {
    const row = this.row(graphId);
    return row === null ? null : toView(row);
  }

  /** A graph's registration history, oldest first. */
  history(graphId: string): Array<{ at: string; event: string; detail: Record<string, unknown> }> {
    return this.metadata.read((db) =>
      db
        .query<{ at: string; event: string; detail: string }, [string]>(
          'select at, event, detail from registration_event where graph_id = ? order by position',
        )
        .all(graphId)
        .map((r) => ({ at: r.at, event: r.event, detail: JSON.parse(r.detail) as Record<string, unknown> })),
    );
  }

  /** The last time a positive check confirmed this graph, durable or this run's. */
  lastPositiveCheck(graphId: string): string | null {
    return this.lastChecked.get(graphId) ?? this.row(graphId)?.last_verified_at ?? null;
  }

  private report(row: Row): RegistrationReport {
    const keys = this.options.keys
      .list()
      .filter((k) => k.revokedAt === null)
      .map((k) => ({ credentialId: k.credentialId, name: k.name, tier: k.tier }));
    const sequences = this.options.keys.recoverySequences();
    return {
      registration: toView(row),
      keyCoverage: {
        statement:
          `all ${keys.length} existing service-wide data key${keys.length === 1 ? '' : 's'} will include this graph once it is active, ` +
          'as every key covers all current and future registered graphs; no per-graph grant exists, and registration grants no administration or execution',
        keys,
      },
      recoverySequence: sequences[`graph:${row.graph_id}`] ?? { needed: 0, covered: 0 },
    };
  }

  /** Refuse a duplicate: audited, the existing registration untouched, with a safe hint. */
  private duplicate(admin: AdministratorIdentity, existing: Row, selector: string): RegistryError {
    const suspended = existing.access_state === 'suspended';
    this.metadata.transact((db) =>
      recordAudit(db, {
        action: 'graph.register',
        outcome: 'refused',
        administrator: admin.label,
        graphId: existing.graph_id,
        errorCode: ORK_DUPLICATE_REGISTRATION,
        detail: { repositoryId: existing.repository_id },
      }),
    );
    return new RegistryError(
      `${selector} is already registered as graph ${existing.graph_id} (repository ${existing.repository_id}, ${existing.lifecycle}, ${existing.access_state ?? 'connected'}); ` +
        (suspended ? 'a suspended registration is restored only by `reconnect`' : 'registration never makes a second graph or imports another copy'),
      ORK_DUPLICATE_REGISTRATION,
      {
        graphId: existing.graph_id,
        repositoryId: existing.repository_id,
        lifecycle: existing.lifecycle,
        accessState: existing.access_state ?? 'connected',
        // A released abandoned import never resumes: there is nothing to retry under its import ID.
        hint: suspended ? 'reconnect' : existing.lifecycle === 'active' || existing.released_at !== null ? 'none' : `retry with importId ${existing.import_id}`,
      },
    );
  }

  /** Audit a refusal that changed nothing. */
  recordRefusal(admin: AdministratorIdentity, action: string, code: string, graphId: string | null): void {
    this.metadata.transact((db) =>
      recordAudit(db, { action, outcome: 'refused', administrator: admin.label, graphId, errorCode: code }),
    );
  }

  /**
   * Register a repository explicitly, or resume an interrupted registration
   * by its import ID. Ends verified (or refuses, leaving staging or
   * needs-recovery with its reason). Activation is separate.
   */
  register(admin: AdministratorIdentity, input: Record<string, unknown>): Promise<RegistrationReport> {
    return this.exclusive(async () => {
      const args = parseRegister(input);
      const connector = this.connector();
      let reserved: Row | null = null;
      if (args.importId !== null) {
        reserved = this.metadata.read((db) => db.query<Row, [string]>(`${ROW_SELECT} where r.import_id = ?`).get(args.importId!));
        if (reserved === null) {
          throw new OrkError(`no registration reserved import ID ${args.importId}; a new registration is not an import retry`, 'ORK_NOT_FOUND');
        }
        if (reserved.activated_at !== null || reserved.lifecycle === 'verified' || reserved.lifecycle === 'active') {
          throw new RegistryError(`import ${args.importId} is already ${reserved.lifecycle}; there is nothing to resume`, 'ORK_OBJECT_CONFLICT', {
            graphId: reserved.graph_id,
          });
        }
        if (reserved.access_state === 'suspended') {
          throw new RegistryError(`graph ${reserved.graph_id} is suspended; it is restored only by reconnect`, 'ORK_GRAPH_SUSPENDED');
        }
        if (reserved.import_mode !== 'new-graph') {
          throw new RegistryError(`import ${args.importId} is a local-history import; it resumes only through importHistory with its own capture`, 'ORK_OBJECT_CONFLICT', {
            graphId: reserved.graph_id,
          });
        }
      } else {
        // Fast duplicate refusal by what the administrator named — a stable ID,
        // or a current display name — before any provider call, so a suspended
        // registration whose access is gone still refuses as a duplicate.
        // A released abandoned import still holds its repository here: only
        // another import-history attempt may follow it (releaseAbandoned).
        const selector = args.selector!;
        const existing = this.metadata.read((db) =>
          'repositoryId' in selector
            ? db.query<Row, [string]>(`${ROW_SELECT} where r.repository_id = ? order by r.released_at is not null`).get(selector.repositoryId)
            : db
                .query<Row, [string, string]>(`${ROW_SELECT} where lower(r.display_owner) = lower(?) and lower(r.display_name) = lower(?) order by r.released_at is not null`)
                .get(selector.owner, selector.name),
        );
        if (existing !== null) throw this.duplicate(admin, existing, describeSelector(selector));
      }

      if (reserved !== null && (args.publicationRef !== null || args.recovery !== null)) {
        throw new OrkError('a retry resumes its reservation as reserved; publication and recovery targets are not changed by it', 'ORK_VALIDATION');
      }
      const selector: RepositorySelector = args.selector ?? { repositoryId: reserved!.repository_id };
      const evidence = await connector.resolve(selector);
      if (evidence.kind !== 'granted') throw evidenceRefusal(evidence, 'registration');
      const repository = evidence.repository;
      if (reserved !== null && repository.repositoryId !== reserved.repository_id) {
        throw new RegistryError(
          `import ${reserved.import_id} reserved repository ${reserved.repository_id}, not ${repository.repositoryId}; a retry never binds another repository`,
          'ORK_OBJECT_CONFLICT',
        );
      }
      const publicationRef = args.publicationRef ?? reserved?.publication_ref ?? null;
      if (lacksAccess(evidence, publicationRef !== null)) {
        throw new RegistryError(
          `the GitHub App's grant lacks the access this registration needs (metadata read${publicationRef === null ? '' : ', contents write'})`,
          'ORK_SCOPE_DENIED',
        );
      }
      if (args.publicationRef !== null && !repository.private && !args.publishPublic) {
        throw new OrkError(
          `${repository.owner}/${repository.name} is public: graph publication to it requires explicit publishPublic`,
          'ORK_VALIDATION',
        );
      }
      let recovery: { repositoryId: string; ref: string; installationId: string } | null =
        reserved?.recovery_repository_id == null
          ? null
          : { repositoryId: reserved.recovery_repository_id, ref: reserved.recovery_ref!, installationId: reserved.recovery_installation_id ?? reserved.installation_id };
      if (args.recovery !== null) {
        recovery = await resolveRecoveryTarget(connector, args.recovery, { repositoryId: repository.repositoryId, publicationRef });
      }

      // Reserve (or refresh the reservation) before any storage work.
      let graphId: string;
      if (reserved === null) {
        graphId = newUlid();
        const importId = newUlid();
        const found: { duplicate: Row | null } = { duplicate: null };
        this.metadata.transact((db) => {
          found.duplicate = db.query<Row, [string]>(`${ROW_SELECT} where r.provider = 'github' and r.repository_id = ? order by r.released_at is not null`).get(repository.repositoryId);
          if (found.duplicate !== null) return;
          const at = now();
          db.query(
            `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle,
               storage, import_id, import_mode, verification_health, last_verified_at, fork_of, publication_ref,
               recovery_repository_id, recovery_ref, recovery_installation_id, registered_at)
             values (?, 'github', ?, ?, ?, ?, 'staging', 'reserved', ?, 'new-graph', 'healthy', ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            graphId,
            repository.repositoryId,
            repository.owner,
            repository.name,
            evidence.grant.installationId,
            importId,
            at,
            repository.fork ? repository.parentRepositoryId : null,
            publicationRef,
            recovery?.repositoryId ?? null,
            recovery?.ref ?? null,
            recovery?.installationId ?? null,
            at,
          );
          db.query("insert into graph_access (graph_id, access_state, reason, changed_at) values (?, 'connected', null, ?)").run(graphId, at);
          event(db, graphId, 'reserved', { repositoryId: repository.repositoryId, importId, owner: repository.owner, name: repository.name });
          recordAudit(db, {
            action: 'graph.reserve',
            outcome: 'succeeded',
            administrator: admin.label,
            graphId,
            detail: { repositoryId: repository.repositoryId, importId },
          });
          advanceGraphRecoveryNeeded(db, graphId);
        });
        if (found.duplicate !== null) throw this.duplicate(admin, found.duplicate, describeSelector(selector));
      } else {
        graphId = reserved.graph_id;
        this.metadata.transact((db) => {
          db.query(
            `update graph_registration set display_owner = ?, display_name = ?, installation_id = ?, verification_health = 'healthy',
               verification_reason = null, last_verified_at = ? where graph_id = ?`,
          ).run(repository.owner, repository.name, evidence.grant.installationId, now(), graphId);
          event(db, graphId, 'resumed', { importId: reserved!.import_id, storage: reserved!.storage });
          advanceGraphRecoveryNeeded(db, graphId);
        });
      }
      this.lastChecked.set(graphId, now());

      // Storage: a fresh server-authority store under the reserved graph ID.
      let row = this.requireRow(graphId);
      if (row.storage !== 'enrolled') {
        const resume = row.storage === 'started';
        if (!resume) {
          this.metadata.transact((db) => {
            db.query("update graph_registration set storage = 'started' where graph_id = ?").run(graphId);
            event(db, graphId, 'storage-started');
          });
        }
        try {
          await this.options.managed.enrollNewGraph({
            graphId,
            serverAuthority: true,
            resume,
            alongside: (db, enrolled) => {
              db.query("update graph_registration set storage = 'enrolled', lifecycle = 'staging', lifecycle_reason = null where graph_id = ?").run(graphId);
              event(db, graphId, 'store-enrolled', { acceptedHead: enrolled.acceptedHead, format: SERVER_MANIFEST_FORMAT });
              advanceGraphRecoveryNeeded(db, graphId);
            },
          });
        } catch (err) {
          this.needsRecovery(graphId, 'storage', err);
          throw new RegistryError(
            `graph ${graphId}'s storage did not complete (${(err as Error).message}); the reservation and anything on disk are kept — retry with importId ${row.import_id}`,
            ORK_RECOVERY_REQUIRED,
            { graphId, importId: row.import_id },
          );
        }
      }

      // Verification: the enrolled store checks exactly.
      const reasons = await this.options.managed.checkGraphNow(graphId).catch((err: Error) => [{ code: ORK_RECOVERY_REQUIRED, message: err.message }]);
      if (reasons.length > 0) {
        this.needsRecovery(graphId, 'verification', new Error(reasons[0]!.message));
        throw new RegistryError(`graph ${graphId} did not verify: ${reasons[0]!.message}`, ORK_RECOVERY_REQUIRED, {
          graphId,
          importId: row.import_id,
        });
      }
      this.metadata.transact((db) => {
        db.query("update graph_registration set lifecycle = 'verified', lifecycle_reason = null, verified_at = ? where graph_id = ?").run(now(), graphId);
        event(db, graphId, 'verified');
        recordAudit(db, {
          action: 'graph.register',
          outcome: 'succeeded',
          administrator: admin.label,
          graphId,
          detail: { repositoryId: repository.repositoryId, importId: row.import_id },
        });
        advanceGraphRecoveryNeeded(db, graphId);
      });
      row = this.requireRow(graphId);
      return this.report(row);
    });
  }

  /**
   * An initial local-history import (specification `01M44SZ5ZZ` §2, §10):
   * reserve (or resume) a `local-history` registration for an explicitly
   * selected repository, bind its import ID to one captured manifest, stage
   * the captured history in the reserved graph's inactive managed store, and
   * verify it exactly. Ends `verified` and inactive, or refuses leaving
   * staging/needs-recovery with its reason and every file. It never
   * activates: the source authority stays the original until a separately
   * approved cutover.
   *
   * - A new request is refused as a duplicate for any repository already
   *   registered (any mode, lifecycle or access state), and never imports
   *   into an existing graph. The one registration that no longer holds its
   *   repository is an abandoned import the administrator explicitly
   *   released (`releaseAbandoned`): another attempt is then a new import,
   *   under a new graph and import ID, and its reservation names the
   *   released attempts it follows.
   * - A resume names the import ID and the same capture: a different
   *   manifest, a new-graph reservation, a verified/active or suspended
   *   registration refuses. Reconnect never reaches here.
   */
  importHistory(admin: AdministratorIdentity, input: Record<string, unknown>): Promise<ImportReport> {
    return this.exclusive(async () => {
      strictArgs(input, ['repository', 'importId', 'capture', 'publicationRef', 'publishPublic', 'recoveryRepository', 'recoveryRef']);
      if (typeof input.capture !== 'string' || !isAbsolute(input.capture)) {
        throw new OrkError('name the capture directory by absolute path', 'ORK_VALIDATION');
      }
      if (input.importId !== undefined && (typeof input.importId !== 'string' || !IMPORT_ID_RE.test(input.importId))) {
        throw new OrkError('an import ID is the ULID a previous import reserved', 'ORK_VALIDATION');
      }
      if ((input.repository === undefined) === (input.importId === undefined)) {
        throw new OrkError('name the repository for a new import, or the import ID to resume — not both', 'ORK_VALIDATION');
      }
      if (input.publishPublic !== undefined && typeof input.publishPublic !== 'boolean') throw new OrkError('publishPublic is true or false', 'ORK_VALIDATION');
      const publicationRefArg = input.publicationRef === undefined ? null : checkRef(input.publicationRef, 'publicationRef');
      if (input.importId !== undefined && publicationRefArg !== null) {
        throw new OrkError('a resume keeps its reservation as reserved; the publication target is not changed by it', 'ORK_VALIDATION');
      }
      const recoveryArg = parseRecovery(input);
      if (input.importId !== undefined && recoveryArg !== null) {
        throw new OrkError('a resume keeps its reservation as reserved; the recovery target is not changed by it', 'ORK_VALIDATION');
      }
      const capture = readCapture(input.capture);
      const connector = this.connector();

      let reserved: Row | null = null;
      if (input.importId !== undefined) {
        reserved = this.metadata.read((db) => db.query<Row, [string]>(`${ROW_SELECT} where r.import_id = ?`).get(input.importId as string));
        if (reserved === null) throw new OrkError(`no registration reserved import ID ${input.importId}; a new import is not a retry`, 'ORK_NOT_FOUND');
        if (reserved.import_mode !== 'local-history') {
          throw new RegistryError(`import ${reserved.import_id} reserved a new graph; a history import never reuses it`, 'ORK_OBJECT_CONFLICT', { graphId: reserved.graph_id });
        }
        if (reserved.activated_at !== null || reserved.lifecycle === 'verified' || reserved.lifecycle === 'active') {
          throw new RegistryError(`import ${reserved.import_id} is already ${reserved.lifecycle}; there is nothing to resume`, 'ORK_OBJECT_CONFLICT', { graphId: reserved.graph_id });
        }
        if (reserved.access_state === 'suspended') throw new RegistryError(`graph ${reserved.graph_id} is suspended; it is restored only by reconnect`, 'ORK_GRAPH_SUSPENDED');
        if (reserved.lifecycle_reason === ABANDONED) {
          // The laptop may have resumed its original authority on this proof: never verified or activated again.
          throw new RegistryError(`import ${reserved.import_id} was abandoned before activation; it never resumes`, 'ORK_OBJECT_CONFLICT', { graphId: reserved.graph_id, reason: ABANDONED });
        }
        const bound = this.importRow(reserved.graph_id)!;
        if (bound.manifest_digest !== capture.digest) {
          this.recordRefusal(admin, 'graph.import-history', ORK_IMPORT_MISMATCH, reserved.graph_id);
          throw new RegistryError(
            `import ${reserved.import_id} is bound to capture ${bound.manifest_digest.slice(0, 12)}, not ${capture.digest.slice(0, 12)}; a resume revalidates the same manifest and never imports another copy`,
            ORK_IMPORT_MISMATCH,
            { graphId: reserved.graph_id, importId: reserved.import_id, reason: 'manifest-mismatch' },
          );
        }
      } else {
        const selector = parseRepositorySelector(input.repository);
        const existing = this.metadata.read((db) =>
          'repositoryId' in selector
            ? db.query<Row, [string]>(`${ROW_SELECT} where r.repository_id = ? and r.released_at is null`).get(selector.repositoryId)
            : db
                .query<Row, [string, string]>(`${ROW_SELECT} where lower(r.display_owner) = lower(?) and lower(r.display_name) = lower(?) and r.released_at is null`)
                .get(selector.owner, selector.name),
        );
        if (existing !== null) throw this.duplicate(admin, existing, describeSelector(selector));
      }

      const selector: RepositorySelector = reserved === null ? parseRepositorySelector(input.repository) : { repositoryId: reserved.repository_id };
      const evidence = await connector.resolve(selector);
      if (evidence.kind !== 'granted') throw evidenceRefusal(evidence, 'importing history');
      const repository = evidence.repository;
      if (reserved !== null && repository.repositoryId !== reserved.repository_id) {
        throw new RegistryError(`import ${reserved.import_id} reserved repository ${reserved.repository_id}, not ${repository.repositoryId}`, 'ORK_OBJECT_CONFLICT');
      }
      const publicationRef = publicationRefArg ?? reserved?.publication_ref ?? null;
      if (lacksAccess(evidence, publicationRef !== null)) {
        throw new RegistryError("the GitHub App's grant lacks the access this registration needs", 'ORK_SCOPE_DENIED');
      }
      if (publicationRefArg !== null && !repository.private && input.publishPublic !== true) {
        throw new OrkError(`${repository.owner}/${repository.name} is public: graph publication to it requires explicit publishPublic`, 'ORK_VALIDATION');
      }
      // Bound only by a new reservation, before anything is reserved; a resume keeps what was reserved.
      const recovery = recoveryArg === null ? null : await resolveRecoveryTarget(connector, recoveryArg, { repositoryId: repository.repositoryId, publicationRef });
      // GitHub now, not as the source last fetched it: before anything is reserved or staged.
      const liveTarget = { repositoryId: repository.repositoryId, installationId: evidence.grant.installationId, publicationRef };
      try {
        await checkLiveRemote(connector, liveTarget, capture.manifest);
      } catch (err) {
        if (reserved !== null) this.importBlocked(reserved.graph_id, 'remote-check', err);
        else this.recordRefusal(admin, 'graph.import-history', (err as OrkError).code ?? ORK_IMPORT_PAUSED, null);
        throw new RegistryError((err as Error).message, (err as OrkError).code ?? ORK_IMPORT_PAUSED, {
          ...(reserved === null ? {} : { graphId: reserved.graph_id, importId: reserved.import_id }),
          reason: err instanceof ImportError ? err.reason : 'remote-unverified',
          ...(err instanceof ImportError ? err.details : {}),
        });
      }

      let graphId: string;
      let importId: string;
      if (reserved === null) {
        graphId = newUlid();
        importId = newUlid();
        const found: { duplicate: Row | null } = { duplicate: null };
        this.metadata.transact((db) => {
          found.duplicate = db.query<Row, [string]>(`${ROW_SELECT} where r.provider = 'github' and r.repository_id = ? and r.released_at is null`).get(repository.repositoryId);
          if (found.duplicate !== null) return;
          const at = now();
          db.query(
            `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle,
               storage, import_id, import_mode, verification_health, last_verified_at, fork_of, publication_ref,
               recovery_repository_id, recovery_ref, recovery_installation_id, registered_at)
             values (?, 'github', ?, ?, ?, ?, 'staging', 'reserved', ?, 'local-history', 'healthy', ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            graphId,
            repository.repositoryId,
            repository.owner,
            repository.name,
            evidence.grant.installationId,
            importId,
            at,
            repository.fork ? repository.parentRepositoryId : null,
            publicationRef,
            recovery?.repositoryId ?? null,
            recovery?.ref ?? null,
            recovery?.installationId ?? null,
            at,
          );
          db.query("insert into graph_access (graph_id, access_state, reason, changed_at) values (?, 'connected', null, ?)").run(graphId, at);
          db.query(
            `insert into graph_import (graph_id, import_id, manifest_digest, source_head, bundle_sha256, phase, bound_at)
             values (?, ?, ?, ?, ?, 'bound', ?)`,
          ).run(graphId, importId, capture.digest, capture.manifest.source.head, capture.manifest.bundle.sha256, at);
          // Another attempt names the released abandoned attempts it follows: the lineage is in the record, never inferred.
          const follows = db
            .query<{ graph_id: string; import_id: string }, [string]>(
              "select graph_id, import_id from graph_registration where provider = 'github' and repository_id = ? and released_at is not null order by released_at, graph_id",
            )
            .all(repository.repositoryId)
            .map((r) => ({ graphId: r.graph_id, importId: r.import_id }));
          event(db, graphId, 'reserved', {
            repositoryId: repository.repositoryId,
            importId,
            mode: 'local-history',
            owner: repository.owner,
            name: repository.name,
            ...(follows.length === 0 ? {} : { follows }),
          });
          event(db, graphId, 'import-bound', importSummary(capture));
          recordAudit(db, {
            action: 'graph.reserve',
            outcome: 'succeeded',
            administrator: admin.label,
            graphId,
            detail: { repositoryId: repository.repositoryId, importId, mode: 'local-history', manifestDigest: capture.digest },
          });
          advanceGraphRecoveryNeeded(db, graphId);
        });
        if (found.duplicate !== null) throw this.duplicate(admin, found.duplicate, describeSelector(selector));
      } else {
        graphId = reserved.graph_id;
        importId = reserved.import_id;
        this.metadata.transact((db) => {
          db.query(
            `update graph_registration set display_owner = ?, display_name = ?, installation_id = ?, verification_health = 'healthy',
               verification_reason = null, last_verified_at = ? where graph_id = ?`,
          ).run(repository.owner, repository.name, evidence.grant.installationId, now(), graphId);
          event(db, graphId, 'resumed', { importId, storage: reserved!.storage, manifestDigest: capture.digest });
          advanceGraphRecoveryNeeded(db, graphId);
        });
      }
      this.lastChecked.set(graphId, now());

      // Storage: the captured history, staged and enrolled inactive.
      const managed = this.options.managed;
      let row = this.requireRow(graphId);
      if (row.storage !== 'enrolled') {
        if (row.storage === 'reserved') {
          this.metadata.transact((db) => {
            db.query("update graph_registration set storage = 'started' where graph_id = ?").run(graphId);
            event(db, graphId, 'storage-started');
          });
        }
        try {
          await managed.enrollImportedGraph({
            graphId,
            populate: (graph, authority) =>
              populateImport(graph, authority, {
                importId,
                manifest: capture.manifest,
                sourceBundle: capture.bundlePath,
                onCopied: (importedHead) =>
                  this.metadata.transact((db) => {
                    db.query("update graph_import set phase = 'copied', imported_head = ? where graph_id = ? and phase = 'bound'").run(importedHead, graphId);
                  }),
              }),
            alongside: (db, enrolled) => {
              db.query("update graph_registration set storage = 'enrolled', lifecycle = 'staging', lifecycle_reason = null where graph_id = ?").run(graphId);
              db.query("update graph_import set phase = 'enrolled', imported_head = ?, candidate_head = ?, reason = null where graph_id = ?").run(
                capture.manifest.source.head,
                enrolled.acceptedHead,
                graphId,
              );
              event(db, graphId, 'store-enrolled', { acceptedHead: enrolled.acceptedHead, importedHead: capture.manifest.source.head, format: SERVER_MANIFEST_FORMAT });
              advanceGraphRecoveryNeeded(db, graphId);
            },
          });
        } catch (err) {
          this.importBlocked(graphId, 'staging', err);
          throw new RegistryError(
            `graph ${graphId}'s import staging did not complete (${(err as Error).message}); the reservation, its capture binding and everything on disk are kept — resume with importId ${importId} and the same capture`,
            err instanceof ImportError ? err.code! : ORK_RECOVERY_REQUIRED,
            { graphId, importId, reason: err instanceof ImportError ? err.reason : 'interrupted' },
          );
        }
      }

      // Verification of the inactive candidate, the smoke derivative, then the candidate again.
      const candidate = this.importRow(graphId)!.candidate_head!;
      let verification: VerificationReport;
      let smoke: SmokeReport;
      let github: LiveRefCheck[];
      try {
        const graph = managed.graph(graphId);
        const authority = { serviceId: managed.serviceId, graphId };
        const first = await verifyImport(graph, authority, { importId, manifest: capture.manifest, candidate });
        smoke = await smokeDerivative(managed, join(managed.home, 'graphs', graphId), { importId, manifest: capture.manifest });
        verification = await verifyImport(graph, authority, { importId, manifest: capture.manifest, candidate });
        if (canonicalJson(first) !== canonicalJson(verification)) throw new ImportError('the candidate changed across the smoke test', ORK_IMPORT_MISMATCH, 'smoke-contamination');
        // And GitHub again, at the last moment before verification is recorded.
        github = await checkLiveRemote(connector, liveTarget, capture.manifest);
      } catch (err) {
        this.importBlocked(graphId, 'verification', err);
        throw new RegistryError(
          `graph ${graphId}'s staged import did not verify: ${(err as Error).message}; it stays inactive with every file kept`,
          err instanceof ImportError ? err.code! : ORK_RECOVERY_REQUIRED,
          { graphId, importId, reason: err instanceof ImportError ? err.reason : 'interrupted', ...(err instanceof ImportError ? err.details : {}) },
        );
      }
      this.metadata.transact((db) => {
        const at = now();
        db.query("update graph_registration set lifecycle = 'verified', lifecycle_reason = null, verified_at = ? where graph_id = ?").run(at, graphId);
        db.query("update graph_import set phase = 'verified', reason = null, verified_at = ? where graph_id = ?").run(at, graphId);
        event(db, graphId, 'import-verified', {
          candidateHead: candidate,
          importedHead: capture.manifest.source.head,
          commits: verification.objects.commits,
          objects: verification.objects.objects,
          smokeDerivative: smoke.derivativeId,
          github,
        });
        recordAudit(db, {
          action: 'graph.import-history',
          outcome: 'succeeded',
          administrator: admin.label,
          graphId,
          detail: { repositoryId: repository.repositoryId, importId, manifestDigest: capture.digest, candidateHead: candidate },
        });
        advanceGraphRecoveryNeeded(db, graphId);
      });
      row = this.requireRow(graphId);
      return {
        ...this.report(row),
        manifestDigest: capture.digest,
        github,
        verification,
        smoke,
        inactive: {
          lifecycle: 'verified',
          activated: false,
          statement:
            'verified and inactive: the original source authority remains the graph\'s authority; activating imported history is the separately approved cutover and is not served by this command',
        },
      };
    });
  }

  private importRow(graphId: string): ImportRow | null {
    return this.metadata.read((db) => db.query<ImportRow, [string]>('select * from graph_import where graph_id = ?').get(graphId));
  }

  /** A staging or verification failure: needs-recovery with its reason, the binding and files kept. */
  private importBlocked(graphId: string, stage: string, err: unknown): void {
    const reason = err instanceof ImportError ? err.reason : 'interrupted';
    try {
      this.metadata.transact((db) => {
        db.query("update graph_registration set lifecycle = 'needs-recovery', lifecycle_reason = ? where graph_id = ?").run(`${stage}: ${reason}`, graphId);
        db.query('update graph_import set reason = ? where graph_id = ?').run(`${stage}: ${reason}`, graphId);
        event(db, graphId, 'needs-recovery', { stage, reason, code: (err as OrkError).code ?? null });
        advanceGraphRecoveryNeeded(db, graphId);
      });
    } catch {
      // The metadata itself refused (maintenance): the reservation keeps its last durable phase.
    }
  }

  private needsRecovery(graphId: string, stage: string, err: unknown): void {
    try {
      this.metadata.transact((db) => {
        db.query("update graph_registration set lifecycle = 'needs-recovery', lifecycle_reason = ? where graph_id = ?").run(
          `${stage}-interrupted`,
          graphId,
        );
        event(db, graphId, 'needs-recovery', { stage, code: (err as OrkError).code ?? null });
        advanceGraphRecoveryNeeded(db, graphId);
      });
    } catch {
      // The metadata itself refused (maintenance): the reservation still says staging.
    }
  }

  /**
   * Activate a verified graph with no previous authority: a fresh opaque
   * generation, under the service's held ownership of the graph, after a
   * positive access check and a fresh store check.
   */
  activate(admin: AdministratorIdentity, input: Record<string, unknown>): Promise<ActivationReport> {
    return this.exclusive(async () => {
      strictArgs(input, ['graph']);
      const graphId = checkGraphId(input.graph);
      const row = this.requireRow(graphId);
      if (row.access_state === 'suspended') throw new RegistryError(`graph ${graphId} is suspended`, 'ORK_GRAPH_SUSPENDED');
      if (row.lifecycle !== 'verified' || row.activated_at !== null) {
        throw new RegistryError(`graph ${graphId} is ${row.lifecycle}; only a verified graph with no previous authority activates`, 'ORK_OBJECT_CONFLICT');
      }
      if (row.import_mode === 'local-history') {
        // The source authority still exists: activating imported history is the
        // separately approved cutover (fence the former writer, route clients,
        // fresh generation), never this command.
        throw new RegistryError(
          `graph ${graphId} holds imported history whose source authority is still the original; activation is the separately approved cutover, not served here`,
          'ORK_CAPABILITY_UNSUPPORTED',
          { graphId, importId: row.import_id },
        );
      }
      const evidence = await this.connector().check(row.repository_id, row.installation_id);
      if (evidence.kind === 'not-granted') {
        await this.suspend(graphId, 'access-removed', { provider: true });
        throw evidenceRefusal(evidence, 'activation');
      }
      if (evidence.kind !== 'granted') throw evidenceRefusal(evidence, 'activation');
      this.lastChecked.set(graphId, now());
      const reasons = await this.options.managed.checkGraphNow(graphId);
      if (reasons.length > 0) {
        this.needsRecovery(graphId, 'activation', new Error(reasons[0]!.message));
        throw new RegistryError(`graph ${graphId} no longer verifies: ${reasons[0]!.message}`, ORK_RECOVERY_REQUIRED);
      }
      const generation = this.options.managed.renewGeneration(graphId, (db) => {
        const changed = db
          .query("update graph_registration set lifecycle = 'active', activated_at = ? where graph_id = ? and lifecycle = 'verified' and activated_at is null")
          .run(now(), graphId).changes;
        if (changed !== 1) throw new OrkError(`graph ${graphId} changed while activating`, 'ORK_OBJECT_CONFLICT');
        event(db, graphId, 'activated');
        recordAudit(db, { action: 'graph.activate', outcome: 'succeeded', administrator: admin.label, graphId, detail: { repositoryId: row.repository_id } });
        advanceGraphRecoveryNeeded(db, graphId);
      });
      return {
        ...this.report(this.requireRow(graphId)),
        generation,
        format: {
          manifestFormat: SERVER_MANIFEST_FORMAT,
          requires: [SERVER_AUTHORITY_CAPABILITY],
          processFencing: false,
          note:
            'the format-4 stamp makes local entrypoints refuse this graph and older builds reject it; it does not stop, drain or fence any process that is already running',
        },
      };
    });
  }

  /**
   * Activate imported history: the stopped-service cutover's server step
   * (specification `01M44SZ5ZZ` §10). "Before activation, keep the laptop
   * copy as a recovery artifact, stamp/fence its former active copy,
   * establish direct routing and prove the stopped old service cannot resume
   * a migrated local writer. Activation then durably records the verified
   * server head, fresh generation and active lifecycle under exclusive
   * ownership."
   *
   * Takes the capture the import is bound to (by digest) and the laptop's
   * fence record, and refuses unless every fact lines up: the registration
   * is a verified local-history import that never activated; the fence names
   * this service, graph and import, moved the laptop branch off exactly the
   * captured head, and carries exactly the server-authority manifest; GitHub
   * — read live, now — still holds nothing the capture lacks; App access is
   * positively granted; the store passes every start-time check at the
   * verified candidate head. Then one protected transaction renews the
   * generation and records the active lifecycle, the activation event (with
   * the fence and GitHub evidence) and its audit: active with a fresh
   * generation, or still verified — never in between, and never guessed.
   *
   * A refusal changes nothing (a store check that fails marks
   * needs-recovery, as `activate` does). The fence is the operator's
   * evidence carried from the laptop: the server checks it is the right one,
   * not that the laptop still holds it — that is what the runbook's
   * read-backs and the laptop's own refusal checks are for.
   */
  activateImported(admin: AdministratorIdentity, input: Record<string, unknown>): Promise<ImportActivationReport> {
    return this.exclusive(async () => {
      strictArgs(input, ['graph', 'capture', 'fence']);
      const graphId = checkGraphId(input.graph);
      if (typeof input.capture !== 'string' || !isAbsolute(input.capture)) throw new OrkError('name the capture directory by absolute path', 'ORK_VALIDATION');
      const fence = readFenceArg(input.fence);
      const row = this.requireRow(graphId);
      if (row.import_mode !== 'local-history') {
        throw new RegistryError(`graph ${graphId} is a new graph; it activates with \`graphs activate\``, 'ORK_OBJECT_CONFLICT');
      }
      if (row.access_state === 'suspended') throw new RegistryError(`graph ${graphId} is suspended`, 'ORK_GRAPH_SUSPENDED');
      if (row.lifecycle === 'active' || row.activated_at !== null) {
        throw new RegistryError(`graph ${graphId} is already active; activation happens once`, 'ORK_OBJECT_CONFLICT', { graphId, lifecycle: row.lifecycle });
      }
      if (row.lifecycle !== 'verified') {
        throw new RegistryError(`graph ${graphId} is ${row.lifecycle}${row.lifecycle_reason === null ? '' : ` (${row.lifecycle_reason})`}; only a verified import activates`, 'ORK_OBJECT_CONFLICT', {
          graphId,
          lifecycle: row.lifecycle,
          reason: row.lifecycle_reason,
        });
      }
      const imported = this.importRow(graphId);
      if (imported === null || imported.phase !== 'verified' || imported.candidate_head === null) {
        throw new RegistryError(`graph ${graphId}'s import is not verified`, 'ORK_OBJECT_CONFLICT');
      }
      const capture = readCapture(input.capture);
      const serviceId = this.options.managed.serviceId;
      const mismatch = (what: string): RegistryError =>
        new RegistryError(`the fence and capture do not describe this verified import (${what}); nothing was activated`, ORK_IMPORT_MISMATCH, { graphId, reason: what });
      if (capture.digest !== imported.manifest_digest) throw mismatch('capture-digest');
      if (fence.manifestDigest !== imported.manifest_digest) throw mismatch('fence-capture');
      if (fence.handoverId !== imported.import_id) throw mismatch('fence-import-id');
      if (fence.graphId !== graphId || fence.serviceId !== serviceId) throw mismatch('fence-authority');
      if (fence.sourceHead !== capture.manifest.source.head || fence.sourceHead !== imported.source_head) throw mismatch('fence-source-head');
      if (fence.fencedManifest !== conversionManifestBytes({ serviceId, graphId })) throw mismatch('fence-manifest');
      if (fence.bundleSha256 !== capture.manifest.bundle.sha256) throw mismatch('fence-bundle');

      const connector = this.connector();
      const evidence = await connector.check(row.repository_id, row.installation_id);
      if (evidence.kind === 'not-granted') {
        await this.suspend(graphId, 'access-removed', { provider: true });
        throw evidenceRefusal(evidence, 'activation');
      }
      if (evidence.kind !== 'granted') throw evidenceRefusal(evidence, 'activation');
      this.lastChecked.set(graphId, now());
      // GitHub now, after verification and after the fence: still nothing the capture lacks.
      let github: LiveRefCheck[];
      try {
        github = await checkLiveRemote(connector, { repositoryId: row.repository_id, installationId: evidence.grant.installationId, publicationRef: row.publication_ref }, capture.manifest);
      } catch (err) {
        this.recordRefusal(admin, 'graph.import-activate', (err as OrkError).code ?? ORK_IMPORT_PAUSED, graphId);
        throw new RegistryError(`${(err as Error).message}; the graph stays verified and inactive`, (err as OrkError).code ?? ORK_IMPORT_PAUSED, {
          graphId,
          reason: err instanceof ImportError ? err.reason : 'remote-unverified',
          ...(err instanceof ImportError ? err.details : {}),
        });
      }
      const reasons = await this.options.managed.checkGraphNow(graphId);
      if (reasons.length > 0) {
        this.needsRecovery(graphId, 'activation', new Error(reasons[0]!.message));
        throw new RegistryError(`graph ${graphId} no longer verifies: ${reasons[0]!.message}`, ORK_RECOVERY_REQUIRED);
      }
      const head = this.options.managed.diagnosis().graphs[graphId]?.acceptedHead ?? null;
      if (head !== imported.candidate_head) {
        throw new RegistryError(`graph ${graphId}'s accepted head ${String(head).slice(0, 12)} is not the verified candidate ${imported.candidate_head.slice(0, 12)}`, ORK_IMPORT_MISMATCH, { graphId, reason: 'candidate-head' });
      }
      const activatedAt = now();
      const generation = this.options.managed.renewGeneration(graphId, (db) => {
        const changed = db
          .query("update graph_registration set lifecycle = 'active', activated_at = ? where graph_id = ? and lifecycle = 'verified' and activated_at is null")
          .run(activatedAt, graphId).changes;
        if (changed !== 1) throw new OrkError(`graph ${graphId} changed while activating`, 'ORK_OBJECT_CONFLICT');
        event(db, graphId, 'activated', {
          importId: imported.import_id,
          candidateHead: imported.candidate_head,
          importedHead: imported.source_head,
          fence: { sourceHead: fence.sourceHead, fencedHead: fence.fencedHead, fencedAt: fence.fencedAt, recoveryRefs: fence.recoveryRefs },
          github,
        });
        recordAudit(db, {
          action: 'graph.import-activate',
          outcome: 'succeeded',
          administrator: admin.label,
          graphId,
          detail: { repositoryId: row.repository_id, importId: imported.import_id, candidateHead: imported.candidate_head, fencedHead: fence.fencedHead },
        });
        advanceGraphRecoveryNeeded(db, graphId);
      });
      return {
        ...this.report(this.requireRow(graphId)),
        generation,
        acceptedHead: imported.candidate_head,
        importId: imported.import_id,
        github,
        fence: { sourceHead: fence.sourceHead, fencedHead: fence.fencedHead },
        format: {
          manifestFormat: SERVER_MANIFEST_FORMAT,
          requires: [SERVER_AUTHORITY_CAPABILITY],
          processFencing: false,
          note: 'the laptop copy was stamped and fenced before this; the stamp refuses openers, it stops no running process — the laptop daemon is stopped and retired by the handover',
        },
      };
    });
  }

  /**
   * Abandon an import before it ever activated — the one pre-handover way
   * back (specification `01M44SZ5ZZ` §10: "If verification failed before
   * handover, retain the original laptop authority and resume it only after
   * confirming the server never activated").
   *
   * Atomic against activation (both run one at a time here, and the update
   * is conditional on never having activated): an active graph refuses, and
   * an abandoned one can never activate — the reservation ends
   * needs-recovery with reason `handover-abandoned`, which neither
   * activation nor an import resume accepts. The answer is the proof the
   * laptop's `resume-original` requires. History, files and the capture
   * binding are all kept.
   */
  abandonImport(admin: AdministratorIdentity, input: Record<string, unknown>): Promise<AbandonRecord> {
    return this.exclusive(async () => {
      strictArgs(input, ['graph', 'reason']);
      const graphId = checkGraphId(input.graph);
      if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 500)) throw new OrkError('reason is a short text', 'ORK_VALIDATION');
      const row = this.requireRow(graphId);
      if (row.import_mode !== 'local-history') throw new RegistryError(`graph ${graphId} is not an imported graph`, 'ORK_OBJECT_CONFLICT');
      if (row.lifecycle === 'active' || row.activated_at !== null) {
        this.recordRefusal(admin, 'graph.import-abandon', 'ORK_HANDOVER_ACTIVE', graphId);
        throw new RegistryError(
          `graph ${graphId} is active: the server accepted authority at ${row.activated_at}. the original laptop authority is never resumed; recovery is the manual procedure that preserves the server's accepted edits`,
          'ORK_HANDOVER_ACTIVE',
          { graphId, lifecycle: row.lifecycle, activatedAt: row.activated_at },
        );
      }
      const at = now();
      if (row.lifecycle_reason !== ABANDONED) {
        this.metadata.transact((db) => {
          const changed = db
            .query("update graph_registration set lifecycle = 'needs-recovery', lifecycle_reason = ? where graph_id = ? and lifecycle != 'active' and activated_at is null")
            .run(ABANDONED, graphId).changes;
          if (changed !== 1) throw new OrkError(`graph ${graphId} changed while abandoning`, 'ORK_OBJECT_CONFLICT');
          event(db, graphId, ABANDONED, { importId: row.import_id, reason: (input.reason as string | undefined) ?? null, previous: row.lifecycle });
          recordAudit(db, { action: 'graph.import-abandon', outcome: 'succeeded', administrator: admin.label, graphId, detail: { importId: row.import_id } });
          advanceGraphRecoveryNeeded(db, graphId);
        });
      }
      const after = this.requireRow(graphId);
      return {
        ork: 'handover-abandon',
        v: 1,
        serviceId: this.options.managed.serviceId,
        graphId,
        importId: after.import_id,
        lifecycle: after.lifecycle,
        activatedAt: null,
        abandonedAt: this.history(graphId).filter((e) => e.event === ABANDONED).at(-1)?.at ?? at,
      };
    });
  }

  /**
   * Release an abandoned import from its repository, so that another cutover
   * attempt may import the same repository (the owner's retry decision,
   * release acceptance §D). Explicit administrator maintenance, never a side
   * effect of a new import.
   *
   * Only an import that was abandoned and never activated is released; an
   * active graph refuses `ORK_HANDOVER_ACTIVE`, and anything not abandoned
   * refuses `ORK_HANDOVER_NOT_ABANDONED`. One protected transaction, audited,
   * conditional on exactly that state; a repeat answers the same release.
   *
   * The released registration keeps its graph ID, history, files, capture
   * binding and abandon record, and stays `needs-recovery: handover-abandoned`
   * for ever — the schema refuses any change to a released row's lifecycle
   * and any undoing of the release. It is never resumed, reused or
   * activated: another attempt is a new import, under a new graph and import
   * ID, through the whole cutover again. The laptop must have resumed its
   * original authority before it can capture again (a fenced branch does not
   * capture); the server cannot see the laptop and does not try.
   */
  releaseAbandoned(admin: AdministratorIdentity, input: Record<string, unknown>): Promise<ReleaseRecord> {
    return this.exclusive(async () => {
      strictArgs(input, ['graph', 'reason']);
      const graphId = checkGraphId(input.graph);
      if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 500)) throw new OrkError('reason is a short text', 'ORK_VALIDATION');
      const row = this.requireRow(graphId);
      if (row.import_mode !== 'local-history') throw new RegistryError(`graph ${graphId} is not an imported graph`, 'ORK_OBJECT_CONFLICT');
      if (row.lifecycle === 'active' || row.activated_at !== null) {
        throw new RegistryError(
          `graph ${graphId} is active: the server accepted authority at ${row.activated_at}. an activated graph holds its repository for good; nothing is released`,
          'ORK_HANDOVER_ACTIVE',
          { graphId, lifecycle: row.lifecycle, activatedAt: row.activated_at },
        );
      }
      if (row.lifecycle_reason !== ABANDONED) {
        throw new RegistryError(
          `graph ${graphId} is ${row.lifecycle}${row.lifecycle_reason === null ? '' : ` (${row.lifecycle_reason})`}: only an abandoned import is released. abandon it first (\`abandon-import\`), and resume the laptop's original authority on that proof`,
          'ORK_HANDOVER_NOT_ABANDONED',
          { graphId, lifecycle: row.lifecycle, reason: row.lifecycle_reason },
        );
      }
      if (row.released_at === null) {
        this.metadata.transact((db) => {
          const changed = db
            .query(
              `update graph_registration set released_at = ? where graph_id = ? and released_at is null
                 and import_mode = 'local-history' and lifecycle = 'needs-recovery' and lifecycle_reason = ? and activated_at is null`,
            )
            .run(now(), graphId, ABANDONED).changes;
          if (changed !== 1) throw new OrkError(`graph ${graphId} changed while releasing`, 'ORK_OBJECT_CONFLICT');
          event(db, graphId, 'released', { importId: row.import_id, repositoryId: row.repository_id, reason: (input.reason as string | undefined) ?? null });
          recordAudit(db, {
            action: 'graph.import-release',
            outcome: 'succeeded',
            administrator: admin.label,
            graphId,
            detail: { importId: row.import_id, repositoryId: row.repository_id },
          });
          advanceGraphRecoveryNeeded(db, graphId);
        });
      }
      const after = this.requireRow(graphId);
      return {
        ork: 'handover-release',
        v: 1,
        serviceId: this.options.managed.serviceId,
        graphId,
        importId: after.import_id,
        repositoryId: after.repository_id,
        lifecycle: after.lifecycle,
        lifecycleReason: ABANDONED,
        activatedAt: null,
        releasedAt: after.released_at!,
      };
    });
  }

  /**
   * Suspend a graph's access inside the authorization gate: durable before
   * the gate is released, audited, recovery-needed advanced. Content and
   * history are untouched. Already suspended: unchanged.
   */
  suspend(graphId: string, reason: string, cause: Cause): Promise<boolean> {
    return this.options.gate.suspend(graphId, () =>
      this.metadata.transact((db) => {
        const current = db.query<{ access_state: AccessState }, [string]>('select access_state from graph_access where graph_id = ?').get(graphId);
        const known =
          current !== null ||
          db.query('select 1 from graph_registration where graph_id = ?').get(graphId) !== null ||
          db.query('select 1 from graph_enrollment where graph_id = ?').get(graphId) !== null;
        if (!known) throw new OrkError(`graph ${graphId} is not registered`, 'ORK_GRAPH_NOT_FOUND');
        if (current?.access_state === 'suspended') return false;
        writeSuspension(db, graphId, reason);
        event(db, graphId, 'suspended', { reason, by: causeKind(cause) });
        recordAudit(db, {
          action: 'graph.suspend',
          outcome: 'succeeded',
          administrator: causeLabel(cause),
          graphId,
          detail: { reason },
        });
        advanceGraphRecoveryNeeded(db, graphId);
        return true;
      }),
    );
  }

  /** Explicit administrator disconnect: suspend, keep identity and history. */
  disconnect(admin: AdministratorIdentity, input: Record<string, unknown>): Promise<RegistrationView> {
    return this.exclusive(async () => {
      strictArgs(input, ['graph']);
      const graphId = checkGraphId(input.graph);
      const row = this.requireRow(graphId);
      if (row.access_state === 'suspended') throw new RegistryError(`graph ${graphId} is already suspended`, 'ORK_OBJECT_CONFLICT');
      await this.suspend(graphId, 'disconnected', { administrator: admin });
      return toView(this.requireRow(graphId));
    });
  }

  /**
   * Explicit reconnect of a suspended registration: the same stable
   * repository, on a fresh positive check of its current App access. Restores
   * access to the existing graph and touches no storage; it never imports,
   * replaces or rebinds anything.
   */
  reconnect(admin: AdministratorIdentity, input: Record<string, unknown>): Promise<RegistrationView> {
    return this.exclusive(async () => {
      strictArgs(input, ['graph', 'repository']);
      const graphId = checkGraphId(input.graph);
      const row = this.requireRow(graphId);
      if (row.access_state !== 'suspended') throw new RegistryError(`graph ${graphId} is not suspended`, 'ORK_OBJECT_CONFLICT');
      const connector = this.connector();
      if (input.repository !== undefined) {
        // An administrator naming a repository must name this one, by stable identity.
        const named = parseRepositorySelector(input.repository);
        const resolved = 'repositoryId' in named ? null : await connector.resolve(named);
        const namedId = 'repositoryId' in named ? named.repositoryId : resolved?.kind === 'granted' ? resolved.repository.repositoryId : null;
        if (namedId === null) throw evidenceRefusal(resolved!, 'reconnect');
        if (namedId !== row.repository_id) {
          throw new RegistryError(
            `graph ${graphId} belongs to repository ${row.repository_id}, not ${namedId}; reconnect never binds another repository or imports a copy`,
            'ORK_OBJECT_CONFLICT',
          );
        }
      }
      const evidence = await connector.check(row.repository_id, row.installation_id);
      if (evidence.kind !== 'granted' || evidence.repository.repositoryId !== row.repository_id) {
        throw evidenceRefusal(evidence, 'reconnect');
      }
      if (lacksAccess(evidence, row.publication_ref !== null)) {
        throw new RegistryError("the GitHub App's grant lacks the access this registration needs", 'ORK_SCOPE_DENIED');
      }
      const at = now();
      this.metadata.transact((db) => {
        db.query("update graph_access set access_state = 'connected', reason = null, changed_at = ? where graph_id = ?").run(at, graphId);
        db.query(
          `update graph_registration set display_owner = ?, display_name = ?, installation_id = ?, verification_health = 'healthy',
             verification_reason = null, last_verified_at = ? where graph_id = ?`,
        ).run(evidence.repository.owner, evidence.repository.name, evidence.grant.installationId, at, graphId);
        event(db, graphId, 'reconnected', { installationId: evidence.grant.installationId });
        recordAudit(db, { action: 'graph.reconnect', outcome: 'succeeded', administrator: admin.label, graphId, detail: { repositoryId: row.repository_id } });
        advanceGraphRecoveryNeeded(db, graphId);
      });
      this.lastChecked.set(graphId, at);
      return toView(this.requireRow(graphId));
    });
  }

  /**
   * One reconciliation pass over every registration (the background check,
   * and `graphs.verify`). Positive evidence refreshes display metadata and
   * clears degraded health on a connected graph — never a suspension.
   * Authoritative not-granted evidence suspends. Anything else degrades
   * health and leaves access as it was. Writes only what changed.
   */
  reconcile(only?: string): Promise<ReconcileOutcome[]> {
    return this.exclusive(async () => {
      if (this.options.connector === null) return [];
      const connector = this.options.connector;
      const rows = this.metadata.read((db) => db.query<Row, []>(`${ROW_SELECT} order by r.graph_id`).all());
      const outcomes: ReconcileOutcome[] = [];
      for (const row of rows) {
        if (only !== undefined && row.graph_id !== only) continue;
        outcomes.push(await this.reconcileOne(connector, row));
      }
      return outcomes;
    });
  }

  private async reconcileOne(connector: GitHubConnector, row: Row): Promise<ReconcileOutcome> {
    const graphId = row.graph_id;
    const evidence = await connector.check(row.repository_id, row.installation_id);
    const changed: string[] = [];
    if (evidence.kind === 'granted' && evidence.repository.repositoryId === row.repository_id && !lacksAccess(evidence, row.publication_ref !== null)) {
      const at = now();
      this.lastChecked.set(graphId, at);
      const { owner, name } = evidence.repository;
      const installationId = evidence.grant.installationId;
      const renamed = owner !== row.display_owner || name !== row.display_name;
      const moved = installationId !== row.installation_id;
      const healed = row.verification_health === 'degraded';
      if (renamed) changed.push(owner !== row.display_owner ? 'transferred' : 'renamed');
      if (moved) changed.push('installation');
      if (healed) changed.push('health');
      if (changed.length > 0) {
        this.metadata.transact((db) => {
          db.query(
            `update graph_registration set display_owner = ?, display_name = ?, installation_id = ?, verification_health = 'healthy',
               verification_reason = null, last_verified_at = ? where graph_id = ?`,
          ).run(owner, name, installationId, at, graphId);
          if (renamed || moved) {
            event(db, graphId, 'provider-identity', {
              owner,
              name,
              installationId,
              previous: { owner: row.display_owner, name: row.display_name, installationId: row.installation_id },
            });
            advanceGraphRecoveryNeeded(db, graphId);
          }
        });
      }
      // A suspended graph stays suspended: positive evidence never reopens it.
      return { graphId, evidence: 'granted', changed };
    }
    if (evidence.kind === 'not-granted' || evidence.kind === 'granted') {
      const reason = evidence.kind === 'granted' ? 'insufficient-access' : evidence.reason;
      if (row.access_state !== 'suspended' && (await this.suspend(graphId, 'access-removed', { provider: true }))) changed.push('suspended');
      return { graphId, evidence: 'not-granted', reason, changed };
    }
    if (row.verification_health !== 'degraded' || row.verification_reason !== evidence.reason) {
      this.metadata.transact((db) => {
        db.query("update graph_registration set verification_health = 'degraded', verification_reason = ? where graph_id = ?").run(evidence.reason, graphId);
      });
      changed.push('health');
    }
    return { graphId, evidence: 'degraded', reason: evidence.reason, changed };
  }
}
