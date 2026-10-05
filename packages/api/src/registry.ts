import type { Database } from 'bun:sqlite';
import { newUlid } from '@ork/core';
import { SERVER_AUTHORITY_CAPABILITY, SERVER_MANIFEST_FORMAT } from '@ork/core';
import { canonicalJson } from '@ork/core/remote';
import { ORK_RECOVERY_REQUIRED, type ManagedStateService } from '@ork/core/managed-state';
import { OrkError } from '@ork/core/types';
import { recordAudit, type AdministratorIdentity, type KeyStore, type KeyTier } from './credentials.js';
import type { AuthorizationGate } from './gate.js';
import {
  describeSelector,
  parseRepositorySelector,
  type AccessEvidence,
  type GitHubConnector,
  type RepositorySelector,
} from './github.js';

/**
 * GitHub repository registration: the administrator lifecycle that turns an
 * explicitly selected repository into one stable graph (specification
 * `01M44SZ5ZZ` §2, §10, §11; rulings `01M439ZQ89`, `01M42P65JP`).
 *
 * **Identity.** A registration binds GitHub's stable numeric repository ID to
 * a server-minted graph ULID, unique per provider repository across every
 * lifecycle and access state. Owner and name are display metadata: a rename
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
  importMode: 'new-graph';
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

export interface ReconcileOutcome {
  graphId: string;
  evidence: AccessEvidence['kind'];
  reason?: string;
  /** What changed durably, if anything. */
  changed: string[];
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
  import_mode: 'new-graph';
  verification_health: VerificationHealth;
  verification_reason: string | null;
  last_verified_at: string | null;
  fork_of: string | null;
  publication_ref: string | null;
  recovery_repository_id: string | null;
  recovery_ref: string | null;
  registered_at: string;
  verified_at: string | null;
  activated_at: string | null;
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
    throw new OrkError('initial local-history import is the import/cutover operation, not served by this service yet', 'ORK_CAPABILITY_UNSUPPORTED');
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
  if ((args.recoveryRepository === undefined) !== (args.recoveryRef === undefined)) {
    throw new OrkError('a recovery target names both its private repository and its ref', 'ORK_VALIDATION');
  }
  return {
    selector: args.repository === undefined ? null : parseRepositorySelector(args.repository),
    importId: (args.importId as string | undefined) ?? null,
    publicationRef: args.publicationRef === undefined ? null : checkRef(args.publicationRef, 'publicationRef'),
    publishPublic: args.publishPublic === true,
    recovery:
      args.recoveryRepository === undefined
        ? null
        : { selector: parseRepositorySelector(args.recoveryRepository), ref: checkRef(args.recoveryRef, 'recoveryRef') },
  };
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
        hint: suspended ? 'reconnect' : existing.lifecycle === 'active' ? 'none' : `retry with importId ${existing.import_id}`,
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
      } else {
        // Fast duplicate refusal by what the administrator named — a stable ID,
        // or a current display name — before any provider call, so a suspended
        // registration whose access is gone still refuses as a duplicate.
        const selector = args.selector!;
        const existing = this.metadata.read((db) =>
          'repositoryId' in selector
            ? db.query<Row, [string]>(`${ROW_SELECT} where r.repository_id = ?`).get(selector.repositoryId)
            : db
                .query<Row, [string, string]>(`${ROW_SELECT} where lower(r.display_owner) = lower(?) and lower(r.display_name) = lower(?)`)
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
      let recovery: { repositoryId: string; ref: string } | null =
        reserved?.recovery_repository_id == null ? null : { repositoryId: reserved.recovery_repository_id, ref: reserved.recovery_ref! };
      if (args.recovery !== null) {
        const target = await connector.resolve(args.recovery.selector);
        if (target.kind !== 'granted') throw evidenceRefusal(target, 'the recovery target');
        if (!target.repository.private) throw new OrkError('a recovery target must be a private repository', 'ORK_VALIDATION');
        if (target.grant.contents !== 'write') throw new OrkError('the GitHub App needs contents write on the recovery target', 'ORK_SCOPE_DENIED');
        recovery = { repositoryId: target.repository.repositoryId, ref: args.recovery.ref };
      }

      // Reserve (or refresh the reservation) before any storage work.
      let graphId: string;
      if (reserved === null) {
        graphId = newUlid();
        const importId = newUlid();
        const found: { duplicate: Row | null } = { duplicate: null };
        this.metadata.transact((db) => {
          found.duplicate = db.query<Row, [string]>(`${ROW_SELECT} where r.provider = 'github' and r.repository_id = ?`).get(repository.repositoryId);
          if (found.duplicate !== null) return;
          const at = now();
          db.query(
            `insert into graph_registration (graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle,
               storage, import_id, import_mode, verification_health, last_verified_at, fork_of, publication_ref,
               recovery_repository_id, recovery_ref, registered_at)
             values (?, 'github', ?, ?, ?, ?, 'staging', 'reserved', ?, 'new-graph', 'healthy', ?, ?, ?, ?, ?, ?)`,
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
