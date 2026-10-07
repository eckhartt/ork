import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { canonicalJson } from '../remote/canonical.js';
import { DATA_BRANCH, OrkStore } from '../store.js';
import { SERVER_MANIFEST_FORMAT } from '../defaults.js';
import type { ServerAuthority } from '../format.js';
import type { GitResult } from '../git.js';
import { OrkError } from '../types.js';
import { newUlid } from '../ids.js';
import { parseOperationMarker, REVISION_RE as REVISION_ID, type OperationMarker } from '../operationMarker.js';
import { acquirePermanentLock, heldInThisProcess, type PermanentLock } from '../supervised/lock.js';
import {
  checkGitLinks,
  openManagedService,
  OrkHeldError,
  ORK_MANAGED_ROOT,
  ORK_SERVICE_HELD,
  type IntegrityHold,
  type ManagedGraph,
  type ManagedService,
  type ManagedServiceOptions,
  type StopReport,
} from '../supervised/managed.js';
import { describeHolders, scanHolders, type HolderScan } from '../supervised/procfs.js';
import {
  checkPrivateDir,
  checkPrivateFile,
  DurableWriteError,
  observationDrift,
  observe,
  present,
  readPrivate,
  replaceDurably,
  retain,
  type Observation,
  type Retained,
} from './durable.js';
import {
  ORK_ALREADY_INITIALIZED,
  ORK_RECOVERY_REQUIRED,
  ProtectedDatabase,
  protectedStateDigest,
  random256,
  readDatabaseState,
  readWitness,
  sameState,
  writeWitness,
  WITNESS_FORMAT,
  PROTOCOL_MIGRATION,
  migrationChecksum,
  type DatabaseState,
  type Migration,
  type TransactionFaults,
  type Witness,
  ORK_WITNESS_WRITE,
} from './protectedDb.js';
import { Database as SqliteDatabase } from 'bun:sqlite';

/**
 * Explicit bootstrap, ordinary start, restart diagnostics and controlled
 * maintenance for a managed service home (specification `01M44SZ5ZZ` §9).
 *
 * Two private roots, deliberately separate:
 *
 * - The **service home** — the managed tree: `service.lock`, the service
 *   metadata database `service.db`, `graphs/<graphId>/` (each with its
 *   `graph.lock` and managed `repo/`) and the Git scratch `git-env/`.
 * - The **host state** — independent protected state outside the replaceable
 *   managed tree: `host.lock`, the enrollment record `enrollment.json` and
 *   `witness/<kind>.witness.json` for each protected database. Copying or
 *   restoring an older home does not bring an older witness with it.
 *
 * **Bootstrap** (`initializeManagedService`) is the only way metadata comes
 * into existence. **Ordinary start** (`startManagedState`) never creates a
 * database, witness, enrollment or graph, never applies a migration, and
 * never adopts what it finds: it acquires ownership, validates the protected
 * roots and enrollment, opens the service database against its witness, then
 * checks every enrolled graph's lock, Git link state, format, accepted head
 * and clean worktree. Its diagnosis is one of:
 *
 * - `ready` — metadata matches its witness and every enrolled graph checks;
 * - `needs-recovery` — metadata is admitted, but at least one graph's
 *   history, store or worktree is missing or unexpected; those graphs are
 *   not admitted, the rest are;
 * - `maintenance` — the service root or a protected database's identity or
 *   state is uncertain; nothing is admitted;
 * - `held-by-survivors` — a lock is still held by another process (named
 *   from `/proc` where it can be, counted as uninspectable where not).
 *
 * **What stat values do not prove.** Enrollment records the home's and the
 * database file's device, inode, birth time and mount, and a difference after
 * restart refuses into maintenance. Equal values prove nothing: a same-stat
 * replacement is caught only when the *state* differs from the witness (an
 * older copy, a lost receipt, a resurrected credential), and an exact
 * coherent copy of the whole expected state is not detectable by these
 * values at all and is not promised to be. Deliberate copies, moves and
 * restores are stopped-service maintenance (`reenrollValidated`,
 * `restoreVerified`), never something a start adopts.
 *
 * **Maintenance never repairs by accepting what it found.** Re-enrollment
 * requires the database to be in a state the witness vouches for — its
 * current state, or the state just before an unacknowledged transaction —
 * and the operator to name that state. Anything else needs a verified
 * restore: a new database incarnation, fresh graph generations, and every
 * migration's restore step (no usable credential survives). The superseded
 * database is preserved beside it; nothing is deleted.
 */

export const HOST_LOCK = 'host.lock';
export const ENROLLMENT_FILE = 'enrollment.json';
export const WITNESS_DIR = 'witness';
export const SERVICE_DB = 'service.db';
export const SERVICE_KIND = 'service';
const ENROLLMENT_FORMAT = 'ork-enrollment-v1';

/** The service is not initialized, or its enrollment does not describe these roots. */
export const ORK_NOT_INITIALIZED = 'ORK_NOT_INITIALIZED';
/** The host-state lock is held by another process. */
export const ORK_HOST_STATE_HELD = 'ORK_HOST_STATE_HELD';

/** The service metadata's forward-only migrations, after the protocol's own. Never edit one; append. */
export const SERVICE_MIGRATIONS: readonly Migration[] = [
  {
    name: '0001-service-identity',
    sql: `
      create table service_identity (
        singleton integer primary key check (singleton = 1),
        service_id text not null,
        initialized_at text not null,
        initialized_by text not null
      ) strict;
      create table graph_enrollment (
        graph_id text primary key,
        store_id text not null unique,
        format integer not null,
        branch text not null,
        accepted_head text not null,
        generation text not null,
        root_observation text not null,
        enrolled_at text not null
      ) strict;
      create table maintenance_log (
        position integer primary key,
        at text not null,
        actor text not null,
        action text not null,
        detail text not null
      ) strict;
    `,
    // A restored graph is a new authority: fresh generation, and its store is
    // enrolled again (a new store ID) once it has been verified.
    onRestore(db: Database): void {
      const rows = db.query<{ graph_id: string }, []>('select graph_id from graph_enrollment').all();
      for (const row of rows) {
        db.query('update graph_enrollment set generation = ?, store_id = ? where graph_id = ?').run(
          random256(),
          newStoreId(),
          row.graph_id,
        );
      }
    },
  },
  {
    // Named keys, their principals, the minimal audit trail and the
    // recovery-needed sequences audit advances (specification `01M44SZ5ZZ`
    // §3 and §11). Only a SHA-256 of each high-entropy key is ever stored,
    // and a revoked key's hash is cleared. A principal's label is the key's
    // unique display name; rotation keeps the principal. At most one key per
    // principal is unrevoked.
    name: '0002-named-keys-audit',
    sql: `
      create table principal (
        actor_id text primary key,
        label text not null unique,
        created_at text not null
      ) strict;
      create table credential (
        credential_id text primary key,
        actor_id text not null references principal (actor_id),
        tier text not null check (tier in ('read', 'read-write')),
        secret_hash text unique check (secret_hash is null or length(secret_hash) = 64),
        issued_at text not null,
        revoked_at text,
        revoked_reason text,
        replaces text unique references credential (credential_id),
        check ((revoked_at is null) = (revoked_reason is null)),
        check (revoked_at is not null or secret_hash is not null)
      ) strict;
      create unique index credential_one_unrevoked_per_actor on credential (actor_id) where revoked_at is null;
      create table audit_event (
        position integer primary key,
        at text not null,
        action text not null,
        outcome text not null check (outcome in ('succeeded', 'refused')),
        administrator text,
        actor_id text,
        credential_id text,
        graph_id text,
        error_code text,
        detail text not null
      ) strict;
      create table recovery_sequence (
        scope text primary key,
        needed integer not null check (needed >= 0),
        covered integer not null check (covered >= 0 and covered <= needed)
      ) strict;
      insert into recovery_sequence (scope, needed, covered) values ('service', 0, 0);
    `,
    // A restore brings back no usable key: every one is revoked and its hash
    // cleared, so the administrator reissues access.
    onRestore(db: Database): void {
      db.query(
        "update credential set revoked_at = coalesce(revoked_at, ?), revoked_reason = coalesce(revoked_reason, 'restore'), secret_hash = null",
      ).run(now());
    },
  },
  {
    // GitHub repository registration and durable graph access (specification
    // `01M44SZ5ZZ` §2). One registration per stable provider repository ID —
    // unique across every lifecycle and access state, so a staged, verified,
    // active, suspended or renamed registration all refuse a duplicate. The
    // graph ID is server-minted and never the repository ID; owner and name
    // are display metadata only. `graph_access` holds every graph's access
    // state durably (registered or a development enrollment), so suspension
    // survives restart and is changed only by a protected transaction.
    // `registration_event` is the registration's retained history.
    name: '0003-graph-registration',
    sql: `
      create table graph_registration (
        graph_id text primary key,
        provider text not null check (provider = 'github'),
        repository_id text not null check (repository_id glob '[1-9]*' and repository_id not glob '*[^0-9]*' and length(repository_id) <= 20),
        display_owner text not null,
        display_name text not null,
        installation_id text not null check (installation_id glob '[1-9]*' and installation_id not glob '*[^0-9]*'),
        lifecycle text not null check (lifecycle in ('staging', 'verified', 'active', 'needs-recovery')),
        lifecycle_reason text,
        storage text not null check (storage in ('reserved', 'started', 'enrolled')),
        import_id text not null unique,
        import_mode text not null check (import_mode in ('new-graph')),
        verification_health text not null check (verification_health in ('healthy', 'degraded')),
        verification_reason text,
        last_verified_at text,
        fork_of text,
        publication_ref text,
        recovery_repository_id text,
        recovery_ref text,
        registered_at text not null,
        verified_at text,
        activated_at text,
        unique (provider, repository_id),
        check ((verification_health = 'degraded') = (verification_reason is not null)),
        check ((recovery_repository_id is null) = (recovery_ref is null))
      ) strict;
      create table graph_access (
        graph_id text primary key,
        access_state text not null check (access_state in ('connected', 'suspended')),
        reason text,
        changed_at text not null,
        check ((access_state = 'suspended') = (reason is not null))
      ) strict;
      create table registration_event (
        position integer primary key,
        graph_id text not null,
        at text not null,
        event text not null,
        detail text not null
      ) strict;
    `,
  },
  {
    // The durable operation journal and each graph's publication target
    // (specification `01M44SZ5ZZ` §6, §11). One row per (graph, operation
    // ID), kept for ever as the operation's tombstone: actor, the credential
    // that reserved it and the one checked at the committing transition, the
    // canonical request digest and generation, a create's reserved node ID
    // (unique across the service), the starting revision captured at the
    // committing transition, the phase and the terminal outcome. No request
    // body is stored — the result descriptor names identities and versions.
    // `graph_publication` holds the accepted revision publication must reach;
    // it is set in the very transaction that finalizes an outcome.
    name: '0004-operation-journal',
    sql: `
      create table operation_journal (
        graph_id text not null,
        operation_id text not null,
        operation text not null,
        actor_id text not null,
        credential_id text not null,
        committing_credential_id text,
        request_digest text not null,
        request_generation text not null,
        reserved_node_id text unique,
        starting_revision text,
        phase text not null check (phase in ('reserved', 'committing', 'committed', 'rejected', 'unknown')),
        changed integer check (changed in (0, 1)),
        affected_ids text not null,
        terminal_revision text,
        result text,
        error_code text,
        reserved_at text not null,
        committing_at text,
        finished_at text,
        primary key (graph_id, operation_id),
        check (phase <> 'reserved' or starting_revision is null),
        check (phase <> 'committing' or starting_revision is not null),
        check ((phase = 'committed') = (changed is not null and terminal_revision is not null)),
        check (phase <> 'committed' or error_code is null)
      ) strict;
      create table graph_publication (
        graph_id text primary key,
        target_revision text not null,
        published_revision text,
        changed_at text not null
      ) strict;
    `,
  },
  {
    // The publication worker's durable state beside each graph's target
    // (specification `01M44SZ5ZZ` §11): consecutive failed attempts, the
    // next retry time and a safe failure reason; an explicit divergence
    // pause with the remote head that caused it, kept until an administrator
    // resumes after manual reconciliation; and when the last attempt and the
    // last verified publication happened. Worker bookkeeping: none of it
    // advances a recovery-needed sequence.
    name: '0005-publication-worker',
    sql: `
      alter table graph_publication add column failures integer not null default 0 check (failures >= 0);
      alter table graph_publication add column retry_at text;
      alter table graph_publication add column failure_reason text;
      alter table graph_publication add column paused_reason text
        check (paused_reason is null or paused_reason in ('remote-ahead', 'remote-divergent', 'remote-unexpected'));
      alter table graph_publication add column paused_remote text;
      alter table graph_publication add column paused_at text;
      alter table graph_publication add column last_attempt_at text;
      alter table graph_publication add column last_published_at text;
    `,
  },
  {
    // The initial local-history import (specification `01M44SZ5ZZ` §2, §10).
    // `graph_registration` is rebuilt, rows and columns unchanged, so that a
    // registration's import mode may be `local-history`. `graph_import`
    // binds a local-history registration's import ID to exactly one captured
    // manifest (its canonical digest, source head and bundle hash): a resume
    // under the same import ID revalidates against that binding, and a
    // different capture is never imported under it. Its phase records how far
    // staging got; the imported head is the captured data-branch head and the
    // candidate head the one documented server-format conversion on top.
    name: '0006-history-import',
    sql: `
      create table graph_registration_0006 (
        graph_id text primary key,
        provider text not null check (provider = 'github'),
        repository_id text not null check (repository_id glob '[1-9]*' and repository_id not glob '*[^0-9]*' and length(repository_id) <= 20),
        display_owner text not null,
        display_name text not null,
        installation_id text not null check (installation_id glob '[1-9]*' and installation_id not glob '*[^0-9]*'),
        lifecycle text not null check (lifecycle in ('staging', 'verified', 'active', 'needs-recovery')),
        lifecycle_reason text,
        storage text not null check (storage in ('reserved', 'started', 'enrolled')),
        import_id text not null unique,
        import_mode text not null check (import_mode in ('new-graph', 'local-history')),
        verification_health text not null check (verification_health in ('healthy', 'degraded')),
        verification_reason text,
        last_verified_at text,
        fork_of text,
        publication_ref text,
        recovery_repository_id text,
        recovery_ref text,
        registered_at text not null,
        verified_at text,
        activated_at text,
        unique (provider, repository_id),
        check ((verification_health = 'degraded') = (verification_reason is not null)),
        check ((recovery_repository_id is null) = (recovery_ref is null))
      ) strict;
      insert into graph_registration_0006 select * from graph_registration;
      drop table graph_registration;
      alter table graph_registration_0006 rename to graph_registration;
      create table graph_import (
        graph_id text primary key,
        import_id text not null unique,
        manifest_digest text not null,
        source_head text not null,
        bundle_sha256 text not null,
        phase text not null check (phase in ('bound', 'copied', 'enrolled', 'verified')),
        imported_head text,
        candidate_head text,
        reason text,
        bound_at text not null,
        verified_at text,
        check (phase = 'bound' or imported_head is not null),
        check (phase not in ('enrolled', 'verified') or candidate_head is not null)
      ) strict;
    `,
  },
  {
    // Recovery checkpoints (specification `01M44SZ5ZZ` §11). One row per
    // checkpoint pass and one immutable part per graph it captured: the
    // captured recovery-needed sequence and pinned revision, the provenance
    // generation (never reused as live), the private recovery target, the
    // export file's hash and size and the previous manifest the new one
    // follows. Captured columns can never change and no checkpoint row is
    // ever deleted (triggers); a part moves only from `captured` to
    // `completed` (with the verified export and manifest commits) or to
    // `abandoned` (with its reason). `graph_checkpoint` is each graph's worker
    // state: its one in-flight checkpoint (ID, captured sequence, revision),
    // retry time and safe failure reason, and its last recoverable
    // checkpoint. Worker bookkeeping: none of it advances a recovery-needed
    // sequence; only the completion transaction advances `covered`.
    // `graph_registration.recovery_installation_id` is the App installation
    // the private recovery repository was resolved through at registration
    // (it may differ from the graph repository's); a registration made
    // before it existed is given the graph's installation, which is all it
    // could have been checked through, and the upload check verifies it.
    name: '0007-recovery-checkpoints',
    sql: `
      alter table graph_registration add column recovery_installation_id text
        check (recovery_installation_id is null or (recovery_installation_id glob '[1-9]*' and recovery_installation_id not glob '*[^0-9]*'));
      update graph_registration set recovery_installation_id = installation_id where recovery_repository_id is not null;
      create table recovery_checkpoint (
        checkpoint_id text primary key,
        service_id text not null,
        export_schema integer not null,
        created_at text not null,
        completed_at text
      ) strict;
      create table recovery_checkpoint_part (
        checkpoint_id text not null references recovery_checkpoint (checkpoint_id),
        graph_id text not null,
        captured_sequence integer not null check (captured_sequence >= 0),
        revision text not null,
        provenance_generation text not null,
        format integer not null,
        recovery_repository_id text not null,
        recovery_ref text not null,
        previous_manifest text,
        export_sha256 text not null check (length(export_sha256) = 64),
        export_bytes integer not null check (export_bytes > 0),
        phase text not null check (phase in ('captured', 'completed', 'abandoned')),
        reason text,
        export_commit text,
        manifest_commit text,
        finished_at text,
        primary key (checkpoint_id, graph_id),
        check ((phase = 'completed') = (manifest_commit is not null and export_commit is not null)),
        check ((phase = 'abandoned') = (reason is not null)),
        check ((phase = 'captured') = (finished_at is null))
      ) strict;
      create trigger recovery_checkpoint_part_immutable before update of
        checkpoint_id, graph_id, captured_sequence, revision, provenance_generation, format, recovery_repository_id,
        recovery_ref, previous_manifest, export_sha256, export_bytes
      on recovery_checkpoint_part
      begin
        select raise(abort, 'a captured checkpoint part is immutable');
      end;
      create trigger recovery_checkpoint_part_settled before update on recovery_checkpoint_part
      when old.phase <> 'captured'
      begin
        select raise(abort, 'a settled checkpoint part is immutable');
      end;
      create trigger recovery_checkpoint_part_kept before delete on recovery_checkpoint_part
      begin
        select raise(abort, 'checkpoint history is never deleted');
      end;
      create trigger recovery_checkpoint_immutable before update of checkpoint_id, service_id, export_schema, created_at
      on recovery_checkpoint
      begin
        select raise(abort, 'a checkpoint is immutable');
      end;
      create trigger recovery_checkpoint_kept before delete on recovery_checkpoint
      begin
        select raise(abort, 'checkpoint history is never deleted');
      end;
      create table graph_checkpoint (
        graph_id text primary key,
        inflight_checkpoint_id text,
        inflight_sequence integer,
        inflight_revision text,
        failures integer not null default 0 check (failures >= 0),
        retry_at text,
        failure_reason text,
        last_attempt_at text,
        last_checkpoint_id text,
        last_sequence integer,
        last_revision text,
        last_manifest_commit text,
        last_completed_at text,
        foreign key (inflight_checkpoint_id, graph_id) references recovery_checkpoint_part (checkpoint_id, graph_id),
        foreign key (last_checkpoint_id, graph_id) references recovery_checkpoint_part (checkpoint_id, graph_id),
        check ((inflight_checkpoint_id is null) = (inflight_sequence is null)),
        check ((inflight_checkpoint_id is null) = (inflight_revision is null)),
        check ((last_checkpoint_id is null) = (last_manifest_commit is null))
      ) strict;
    `,
    // A restored service is a new authority: a checkpoint the former one had
    // in flight is not resumed by it. Completed history is kept as it was.
    onRestore(db: Database): void {
      const at = now();
      db.query("update recovery_checkpoint_part set phase = 'abandoned', reason = 'restore', finished_at = ? where phase = 'captured'").run(at);
      db.run('update graph_checkpoint set inflight_checkpoint_id = null, inflight_sequence = null, inflight_revision = null');
    },
  },
  {
    // Another cutover attempt after an abandoned one (the owner's retry
    // decision, release acceptance §D). `graph_registration` is rebuilt, rows
    // and columns unchanged, with one new column, `released_at`: the
    // administrator's explicit release of an abandoned, never-activated
    // local-history import from its repository. One *unreleased*
    // registration per stable provider repository ID — still unique across
    // every lifecycle and access state, now as a partial unique index — so a
    // released abandoned registration stops holding the repository and a new
    // import may reserve it under a new graph and import ID. A released row
    // is only ever that abandoned import (the check): nothing can activate,
    // resume or otherwise move it, and the trigger keeps a release from being
    // undone. Its graph ID, history, files and capture binding are all kept.
    name: '0008-abandoned-import-release',
    sql: `
      create table graph_registration_0008 (
        graph_id text primary key,
        provider text not null check (provider = 'github'),
        repository_id text not null check (repository_id glob '[1-9]*' and repository_id not glob '*[^0-9]*' and length(repository_id) <= 20),
        display_owner text not null,
        display_name text not null,
        installation_id text not null check (installation_id glob '[1-9]*' and installation_id not glob '*[^0-9]*'),
        lifecycle text not null check (lifecycle in ('staging', 'verified', 'active', 'needs-recovery')),
        lifecycle_reason text,
        storage text not null check (storage in ('reserved', 'started', 'enrolled')),
        import_id text not null unique,
        import_mode text not null check (import_mode in ('new-graph', 'local-history')),
        verification_health text not null check (verification_health in ('healthy', 'degraded')),
        verification_reason text,
        last_verified_at text,
        fork_of text,
        publication_ref text,
        recovery_repository_id text,
        recovery_ref text,
        registered_at text not null,
        verified_at text,
        activated_at text,
        recovery_installation_id text
          check (recovery_installation_id is null or (recovery_installation_id glob '[1-9]*' and recovery_installation_id not glob '*[^0-9]*')),
        released_at text,
        check ((verification_health = 'degraded') = (verification_reason is not null)),
        check ((recovery_repository_id is null) = (recovery_ref is null)),
        check (
          released_at is null or (
            import_mode = 'local-history' and lifecycle = 'needs-recovery' and lifecycle_reason = 'handover-abandoned' and activated_at is null
          )
        )
      ) strict;
      insert into graph_registration_0008 (
        graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, lifecycle_reason, storage,
        import_id, import_mode, verification_health, verification_reason, last_verified_at, fork_of, publication_ref,
        recovery_repository_id, recovery_ref, registered_at, verified_at, activated_at, recovery_installation_id)
      select
        graph_id, provider, repository_id, display_owner, display_name, installation_id, lifecycle, lifecycle_reason, storage,
        import_id, import_mode, verification_health, verification_reason, last_verified_at, fork_of, publication_ref,
        recovery_repository_id, recovery_ref, registered_at, verified_at, activated_at, recovery_installation_id
      from graph_registration;
      drop table graph_registration;
      alter table graph_registration_0008 rename to graph_registration;
      create unique index graph_registration_one_unreleased on graph_registration (provider, repository_id) where released_at is null;
      create trigger graph_registration_release_kept before update of released_at on graph_registration
      when old.released_at is not null
      begin
        select raise(abort, 'a released registration stays released');
      end;
    `,
  },
];

/**
 * The OAuth connector's private state (specification `01M44SZ5ZZ` §3, §9):
 * the pinned OAuth provider's records (clients, consents, authorization
 * codes, opaque access and refresh tokens, its owner user and sessions) and
 * Ork's own records beside them — each registered client's stable actor, the
 * Ork grants (the provider-grant to actor/tier/revocation mapping) and the
 * OAuth audit. A separate protected database — its own file in the home, its
 * own witness beside the service's, its own incarnation, sequence and ledger
 * — so a failure of either stops only its own credential admission.
 *
 * The provider's records are kept as one canonical JSON document per row in
 * `provider_record`, keyed by model and ID, written only through the
 * protected transaction of the API's provider adapter; codes and tokens in
 * them are SHA-256 hashes, never the bearer values. Nothing here enters a
 * recovery export: a restore reissues connector authentication rather than
 * restoring it.
 *
 * `oauth_audit` is also an outbox: `oauth_identity.mirrored_position` is the
 * last audit row copied into the service audit trail, so an outcome whose
 * copy failed is copied later, exactly once.
 *
 * `oauth_identity` binds the state to the service ID and to the service
 * database incarnation it was created beside. A verified restore of the
 * service metadata gives that database a new incarnation, so every OAuth
 * grant stops admitting until the administrator replaces this state
 * (`replaceOAuthState`) — no grant survives a restore by accident.
 */
export const OAUTH_KIND = 'oauth';
export const OAUTH_DB = 'oauth.db';

/** The OAuth state's own forward-only migrations, after the protocol's own. Never edit one once shipped; append. */
export const OAUTH_MIGRATIONS: readonly Migration[] = [
  {
    name: '0001-oauth-state',
    sql: `
      create table oauth_identity (
        singleton integer primary key check (singleton = 1),
        service_id text not null,
        service_incarnation text not null,
        created_at text not null,
        created_by text not null,
        mirrored_position integer not null default 0 check (mirrored_position >= 0)
      ) strict;
      create table provider_record (
        model text not null,
        id text not null,
        doc text not null,
        primary key (model, id)
      ) strict;
      create table ork_client (
        client_id text primary key,
        actor_id text not null unique,
        label text not null unique,
        redirect_uris text not null,
        registered_at text not null,
        registered_by text not null,
        revoked_at text,
        revoked_by text
      ) strict;
      create table ork_grant (
        grant_id text primary key,
        client_id text not null references ork_client (client_id),
        actor_id text not null,
        tier text not null check (tier in ('read', 'read-write')),
        scopes text not null,
        issuer text not null,
        resource text not null,
        request_id text not null unique,
        session_id text not null unique,
        approved_by text not null,
        granted_at text not null,
        revoked_at text,
        revoked_reason text,
        check ((revoked_at is null) = (revoked_reason is null))
      ) strict;
      create table oauth_audit (
        position integer primary key,
        at text not null,
        action text not null,
        outcome text not null check (outcome in ('succeeded', 'refused')),
        administrator text,
        client_id text,
        grant_id text,
        actor_id text,
        error_code text,
        detail text not null
      ) strict;
    `,
  },
];

const newStoreId = (): string => `store-${randomBytes(16).toString('hex')}`;
const newServiceId = (): string => `svc-${randomBytes(16).toString('hex')}`;
const now = (): string => new Date().toISOString();

/** The checked OS identity a maintenance record names — never a caller-supplied string. */
export function osActor(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  let name = '?';
  try {
    name = userInfo().username;
  } catch {
    // Unnamed uid.
  }
  return `${name} (uid ${uid})`;
}

function logMaintenance(db: Database, action: string, detail: unknown): void {
  db.query('insert into maintenance_log (at, actor, action, detail) values (?, ?, ?, ?)').run(
    now(),
    osActor(),
    action,
    canonicalJson(detail),
  );
}

// ── enrollment ──────────────────────────────────────────────────────────

/** The host-state enrollment record. Non-secret. */
export interface Enrollment {
  format: typeof ENROLLMENT_FORMAT;
  serviceId: string;
  home: string;
  hostState: string;
  homeObservation: Observation;
  databases: Record<string, { file: string; incarnation: string; observation: Observation }>;
  enrolledAt: string;
}

function readEnrollment(hostState: Retained): Enrollment | null {
  const path = join(hostState.path, ENROLLMENT_FILE);
  if (!present(path)) return null;
  let value: Enrollment;
  try {
    value = JSON.parse(readPrivate(path, 'the enrollment record')) as Enrollment;
  } catch (err) {
    throw new OrkError(`${path} is not an enrollment record this service wrote: ${(err as Error).message}`, ORK_NOT_INITIALIZED);
  }
  if (value?.format !== ENROLLMENT_FORMAT || typeof value.serviceId !== 'string' || typeof value.databases !== 'object') {
    throw new OrkError(`${path} is not an enrollment record this service wrote`, ORK_NOT_INITIALIZED);
  }
  return value;
}

function writeEnrollment(hostState: Retained, enrollment: Enrollment): void {
  replaceDurably(hostState, ENROLLMENT_FILE, `${canonicalJson(enrollment)}\n`);
}

export interface ManagedStateLayout {
  /** The service home: the managed tree. */
  home: string;
  /** Protected host state, outside the home and not containing it. */
  hostState: string;
  /** This build's service migrations; defaults to `SERVICE_MIGRATIONS`. */
  migrations?: readonly Migration[];
}

function checkLayout(layout: ManagedStateLayout): void {
  const home = resolve(layout.home);
  const host = resolve(layout.hostState);
  checkPrivateDir(home, 'the service home');
  checkPrivateDir(host, 'the host state');
  const inside = (a: string, b: string): boolean => {
    const rel = relative(b, a);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  if (home === host || inside(home, host) || inside(host, home)) {
    throw new OrkError(
      `the host state ${host} and the service home ${home} must be separate roots, neither inside the other`,
      ORK_MANAGED_ROOT,
    );
  }
}

/** The locks and held directories a maintenance or bootstrap operation works under. */
interface Owned {
  hostLock: PermanentLock;
  homeLock: PermanentLock;
  hostDir: Retained;
  homeDir: Retained;
  witnessDir: Retained | null;
  release(): void;
}

function heldBy(path: string, code: string, what: string): OrkHeldError {
  const here = heldInThisProcess(path);
  const scan = scanHolders(statIds(path), { exclude: [process.pid] });
  return new OrkHeldError(
    `${what} is held: ${path} is ${here !== null ? 'held by this process already' : describeHolders(scan)}. ` +
      'no timeout breaks this — it frees when the last holder exits',
    code,
    path,
    scan,
  );
}

function statIds(path: string): { dev: bigint; ino: bigint } {
  const stats = retain(path, 'file', 'the lock file');
  try {
    return { dev: stats.dev, ino: stats.ino };
  } finally {
    stats.close();
  }
}

/**
 * Take the host-state lock, then the home lock, and hold both roots open.
 * Offline operations only. A fenced service (`fenceService`) is refused
 * here unless the caller only reads (`allowFenced`): nothing brings a fenced
 * home back into authority.
 */
function own(layout: ManagedStateLayout, allowFenced = false): Owned {
  checkLayout(layout);
  const hostLock = acquirePermanentLock(join(layout.hostState, HOST_LOCK), (p) =>
    heldBy(p, ORK_HOST_STATE_HELD, `the host state ${layout.hostState}`),
  );
  const held: Array<{ release?: () => void; close?: () => void }> = [hostLock];
  try {
    const homeLock = acquirePermanentLock(join(layout.home, 'service.lock'), (p) =>
      heldBy(p, ORK_SERVICE_HELD, `the service home ${layout.home}`),
    );
    held.push(homeLock);
    const hostDir = retain(layout.hostState, 'dir', 'the host state');
    held.push(hostDir);
    const homeDir = retain(layout.home, 'dir', 'the service home');
    held.push(homeDir);
    const witnessPath = join(layout.hostState, WITNESS_DIR);
    let witnessDir: Retained | null = null;
    if (present(witnessPath)) {
      checkPrivateDir(witnessPath, 'the witness directory');
      witnessDir = retain(witnessPath, 'dir', 'the witness directory');
      held.push(witnessDir);
    }
    if (!allowFenced) {
      const fence = readFence(hostDir);
      if (fence !== null) throw fencedError(fence);
    }
    return {
      hostLock,
      homeLock,
      hostDir,
      homeDir,
      witnessDir,
      release(): void {
        for (const h of held.reverse()) (h.close ?? h.release)!.call(h);
      },
    };
  } catch (err) {
    for (const h of held.reverse()) (h.close ?? h.release)!.call(h);
    throw err;
  }
}

// ── bootstrap ───────────────────────────────────────────────────────────

export interface InitializeReport {
  serviceId: string;
  incarnation: string;
  sequence: number;
  digest: string;
  witness: string;
  enrollment: string;
}

/**
 * Explicit administrator initialization. Both roots must already exist as
 * private directories, and both must be empty: initialization never adopts
 * an existing directory, database, witness or enrollment.
 *
 * Creates, in order: the witness directory; the service database with the
 * full migration ledger, service identity, a fresh database incarnation at
 * sequence 1 and its witness (witness first, then commit, as always); then
 * the enrollment record. An interruption leaves what it made in place, and
 * the next start reports maintenance — never a second automatic attempt.
 */
export function initializeManagedService(layout: ManagedStateLayout & { faults?: TransactionFaults }): InitializeReport {
  return initializeHome(layout, newServiceId(), (db, serviceId) => logMaintenance(db, 'initialize', { serviceId }));
}

/** A service ID as initialization mints it. */
export const SERVICE_ID_RE = /^svc-[0-9a-f]{32}$/;

/**
 * Explicit administrator initialization of a **restored** service
 * (specification `01M44SZ5ZZ` §11: "Preserve the original stable service and
 * graph IDs only for this deliberate replacement"). Exactly as
 * `initializeManagedService` — two empty private roots, nothing adopted,
 * witness first and then commit — except that the service keeps the
 * original `serviceId` its checkpoint names, and `populate` loads the
 * restored metadata in the very transaction that creates the database. The
 * database gets a new random incarnation, as every created database does;
 * no graph is enrolled (stores are enrolled afterwards, each with a fresh
 * generation) and no OAuth state exists, so no grant can be restored.
 * `provenance` is recorded in the maintenance log; it must not carry a
 * secret.
 */
export function initializeRestoredService(
  layout: ManagedStateLayout & { faults?: TransactionFaults },
  input: { serviceId: string; provenance: Record<string, unknown>; populate: (db: Database) => void },
): InitializeReport {
  if (!SERVICE_ID_RE.test(input.serviceId)) throw new OrkError(`${input.serviceId} is not a service ID`, 'ORK_VALIDATION');
  return initializeHome(layout, input.serviceId, (db, serviceId) => {
    logMaintenance(db, 'restore-initialize', { serviceId, ...input.provenance });
    input.populate(db);
  });
}

function initializeHome(
  layout: ManagedStateLayout & { faults?: TransactionFaults },
  serviceId: string,
  init: (db: Database, serviceId: string) => void,
): InitializeReport {
  checkLayout(layout);
  for (const [root, what] of [
    [layout.home, 'service home'],
    [layout.hostState, 'host state'],
  ] as const) {
    const found = readdirSync(root).filter((e) => e !== 'service.lock' && e !== HOST_LOCK);
    if (found.length > 0) {
      throw new OrkError(
        `the ${what} ${root} is not empty (${found.slice(0, 5).join(', ')}); initialization never adopts an existing directory`,
        ORK_ALREADY_INITIALIZED,
      );
    }
  }
  const owned = own(layout);
  try {
    // Re-check under the locks: nothing appeared while they were taken.
    const extra = [
      ...readdirSync(layout.home).filter((e) => e !== 'service.lock'),
      ...readdirSync(layout.hostState).filter((e) => e !== HOST_LOCK),
    ];
    if (extra.length > 0) throw new OrkError(`${extra.join(', ')} appeared during initialization`, ORK_ALREADY_INITIALIZED);
    const witnessPath = join(layout.hostState, WITNESS_DIR);
    mkdirSync(witnessPath, { mode: 0o700 });
    owned.hostDir.sync();
    const witnessDir = retain(witnessPath, 'dir', 'the witness directory');
    try {
      mkdirSync(join(layout.home, 'graphs'), { mode: 0o700 });
      owned.homeDir.sync();
      const path = join(layout.home, SERVICE_DB);
      const database = ProtectedDatabase.create(
        {
          kind: SERVICE_KIND,
          path,
          witnessDir,
          migrations: layout.migrations ?? SERVICE_MIGRATIONS,
          faults: layout.faults,
        },
        (db) => {
          db.query('insert into service_identity (singleton, service_id, initialized_at, initialized_by) values (1, ?, ?, ?)').run(
            serviceId,
            now(),
            osActor(),
          );
          init(db, serviceId);
        },
      );
      const expected = database.expected;
      const fileObservation = observe(path);
      database.close();
      owned.homeDir.sync();
      writeEnrollment(owned.hostDir, {
        format: ENROLLMENT_FORMAT,
        serviceId,
        home: resolve(layout.home),
        hostState: resolve(layout.hostState),
        homeObservation: observe(layout.home),
        databases: { [SERVICE_KIND]: { file: SERVICE_DB, incarnation: expected.incarnation, observation: fileObservation } },
        enrolledAt: now(),
      });
      return {
        serviceId,
        incarnation: expected.incarnation,
        sequence: expected.sequence,
        digest: expected.digest,
        witness: join(witnessPath, `${SERVICE_KIND}.witness.json`),
        enrollment: join(layout.hostState, ENROLLMENT_FILE),
      };
    } finally {
      witnessDir.close();
    }
  } finally {
    owned.release();
  }
}

// ── ordinary start and diagnostics ──────────────────────────────────────

export type RuntimeState = 'starting' | 'ready' | 'maintenance' | 'needs-recovery' | 'held-by-survivors';

export interface Reason {
  code: string;
  message: string;
}

export interface GraphDiagnosis {
  state: 'ready' | 'needs-recovery' | 'held-by-survivors';
  reasons: Reason[];
  /** Who holds the graph lock, when held. */
  holders: HolderScan | null;
  generation: string;
  acceptedHead: string;
}

export interface Diagnosis {
  state: Exclude<RuntimeState, 'starting'>;
  reasons: Reason[];
  /** Who holds the home or host-state lock, when held. */
  holders: HolderScan | null;
  graphs: Record<string, GraphDiagnosis>;
  /** Directories under `graphs/` that are not enrolled: preserved, never opened or removed. */
  orphans: string[];
  /** Database state against witness, when read. */
  metadata: { witness: Witness | null; database: DatabaseState | null } | null;
  /**
   * The OAuth state, separately: `absent` when it was never initialized,
   * `maintenance` when it does not open against its witness or no longer
   * belongs to this service database. Neither stops the service; only OAuth
   * credential admission depends on it.
   */
  oauth?: OAuthStateDiagnosis;
}

/** How the protected OAuth state stands. */
export interface OAuthStateDiagnosis {
  state: 'ready' | 'maintenance' | 'absent';
  reasons: Reason[];
  witness: Witness | null;
  database: DatabaseState | null;
}

export interface StartOptions extends ManagedServiceOptions {
  hostState: string;
  migrations?: readonly Migration[];
  faults?: TransactionFaults;
  /** Test control inside the OAuth state's transactions. Production passes none. */
  oauthFaults?: TransactionFaults;
}

export interface ManagedStateService {
  readonly serviceId: string;
  readonly home: string;
  readonly hostState: string;
  /** The protected service metadata. */
  readonly metadata: ProtectedDatabase;
  /**
   * The protected OAuth state, when it was initialized and opened against
   * its witness; null otherwise (see `diagnosis().oauth`). Its admission
   * closes on its own — a closed OAuth state stops OAuth credentials only.
   */
  readonly oauth: ProtectedDatabase | null;
  readonly managed: ManagedService;
  /** The current runtime state: a closed metadata admission is maintenance. */
  readonly state: Exclude<RuntimeState, 'starting'>;
  /**
   * The diagnosis at start, with graph states kept current since. An
   * admitted graph whose admission closed on an integrity hold
   * (`ManagedGraph.hold`) reads as `needs-recovery`, with the hold as its
   * reason, until it is reopened and validated again.
   */
  diagnosis(): Diagnosis;
  /**
   * Hear each graph that an integrity hold takes out of service while
   * running (once per hold, synchronously at detection). Returns the
   * unsubscribe.
   */
  onGraphHeld(listener: (graphId: string) => void): () => void;
  /** An admitted graph, or a refusal naming its state. */
  graph(graphId: string): ManagedGraph;
  /** The graph's current authority generation (opaque, 256-bit). */
  generation(graphId: string): string;
  /**
   * Create a disposable graph store and enroll it, with a fresh generation
   * and its seeded head as the accepted head. Registration and import are
   * later work; this is the enrollment primitive they will call.
   */
  enrollNewGraph(options?: EnrollNewGraphOptions): Promise<{ graphId: string; generation: string; acceptedHead: string; store: OrkStore }>;
  /**
   * Stage and enroll a graph whose history comes from an initial import
   * (specification `01M44SZ5ZZ` §10). Under the reserved graph ID's root and
   * permanent lock, `populate` fills the graph's managed repository — created
   * empty, or exactly as an interrupted attempt left it (validated, never
   * deleted or replaced) — through that graph's own supervised seams, and
   * returns the head to enroll. The data branch must then be at that head as
   * this service's format-4 server-authority graph with a clean, attached
   * worktree (every start-time check), and it is enrolled with a fresh
   * generation in one protected transaction with `alongside`. Anything else
   * throws, records nothing, and leaves every file for inspection.
   */
  enrollImportedGraph(options: EnrollImportedGraphOptions): Promise<{ graphId: string; generation: string; acceptedHead: string }>;
  /**
   * Open a disposable graph root that is never enrolled — an import's smoke
   * derivative — under its own permanent lock, created fresh (refused if the
   * root exists). The caller drains it with `close()`; whatever is left on
   * disk afterwards is the caller's to discard, and a crash leaves it as an
   * orphan, preserved like any other.
   */
  openDisposableGraph(graphId: string): Promise<ManagedGraph>;
  /**
   * Run every start-time check on an admitted graph now — root, Git links,
   * data branch at the accepted head, format and identity, clean worktree —
   * and return the reasons it fails (empty: it checks).
   */
  checkGraphNow(graphId: string): Promise<Reason[]>;
  /**
   * Allocate a fresh opaque authority generation for an admitted, ready
   * graph, durably, in one protected transaction with `alongside`. Only
   * under this service's held ownership of the graph; never a counter, never
   * a reused value. Ordinary restart never calls this.
   */
  renewGeneration(graphId: string, alongside?: (db: Database, generation: string) => void): string;
  /**
   * `renewGeneration` for several admitted, ready graphs at once: one fresh
   * opaque generation each, all in one protected transaction with
   * `alongside` — a restore's activation is all of its graphs or none.
   */
  renewGenerations(graphIds: readonly string[], alongside?: (db: Database, generations: ReadonlyMap<string, string>) => void): Map<string, string>;
  /**
   * Advance a graph's accepted head, compare-and-set from the head it
   * replaces, in one protected transaction with `alongside` — so whatever
   * the caller finalizes with the head (a receipt, its audit, publication
   * and recovery obligations) commits with it or not at all.
   */
  recordAcceptedHead(graphId: string, from: string, to: string, alongside?: (db: Database) => void): void;
  /**
   * Per-graph maintenance for a graph that is not admitted: re-enroll its
   * store after validating that it carries exactly the enrolled accepted head
   * with a clean worktree (`validated`), or — for a deliberately restored
   * store whose head was verified out of band — enroll that head with a
   * fresh generation (`verified-restore`).
   */
  reenrollGraph(
    graphId: string,
    how: { mode: 'validated' } | { mode: 'verified-restore'; verifiedHead: string },
  ): Promise<GraphDiagnosis>;
  /**
   * Operation reconciliation for one enrolled graph, before anything admits
   * its writes (specification `01M44SZ5ZZ` §6, §9). `reconcile` gets a
   * read-only view of the graph's history and worktree through the graph's
   * own supervised Git seam — admitted or not, so a graph held
   * needs-recovery because its branch moved can still be inspected — and
   * the one way to move its accepted head: `adopt`, which re-runs every
   * start-time check against the head it adopts and then records it in one
   * protected transaction with the caller's finalization. A graph that was
   * not admitted is admitted only by a successful `adopt`; otherwise it is
   * closed again and stays as it was, with every file preserved. Nothing
   * here writes to the graph.
   */
  reconcileGraph<T>(graphId: string, reconcile: (view: GraphRecoveryView) => Promise<T>): Promise<{ result: T; diagnosis: GraphDiagnosis }>;
  /** Close admission, drain every graph and runner, close the database and every held descriptor. */
  stop(): Promise<StopReport>;
}

/** One commit as a reconciler reads it: its parents, the files it touched, its subject line and the operation marker it carries, if any. */
export interface RecoveryCommit {
  revision: string;
  parents: string[];
  files: string[];
  /** The message's first line — the sanitized subject a server mutation wrote beside its marker. */
  subject: string;
  marker: OperationMarker | null;
}

/** What `GraphRecoveryView.inspect` found. */
export interface GraphInspection {
  /** The data branch's head, or null when the branch is missing. */
  branchHead: string | null;
  /**
   * Every start-time check run against the branch head as found — root,
   * Git links, format and identity, the worktree attached to the branch and
   * clean — except whether that head is the accepted one. Empty: the graph
   * is clean at `branchHead`.
   */
  reasons: Reason[];
}

/** A reconciler's view of one graph. Reads only, plus `adopt`. */
export interface GraphRecoveryView {
  readonly graphId: string;
  readonly branch: string;
  /** The accepted head the metadata records now. */
  readonly acceptedHead: string;
  readonly generation: string;
  /** Whether the graph was admitted when reconciliation began. */
  readonly admitted: boolean;
  inspect(): Promise<GraphInspection>;
  /**
   * The commits after `base` up to `head`, oldest first, when they form one
   * strictly linear single-parent chain from `base` (`[]` when equal); null
   * when `base` is not on `head`'s first-parent line, either is missing, the
   * chain merges, or it is longer than `limit` commits. A reconciler treats
   * null as missing or ambiguous history.
   */
  chain(base: string, head: string, limit?: number): Promise<RecoveryCommit[] | null>;
  /**
   * The bytes of `path` as committed at `revision`, but only when the
   * worktree is clean at the branch head and holds exactly that blob for the
   * path (so `revision`'s content is what the worktree has); otherwise null.
   */
  committedFile(revision: string, path: string): Promise<string | null>;
  /**
   * Move the accepted head from the one recorded now to `to` — refused unless
   * every start-time check passes against `to` (branch exactly there, clean,
   * attached) — in one protected transaction with `alongside`, then admit
   * the graph ready. Throws, recording nothing, if any check or the
   * transaction fails.
   */
  adopt(to: string, alongside: (db: Database) => void): Promise<void>;
}

/** How `enrollNewGraph` makes its store. */
export interface EnrollNewGraphOptions {
  /** A graph ID reserved beforehand (registration); default: a new ULID. */
  graphId?: string;
  /** Create this service's format-4 server-authority graph instead of a format-3 store. */
  serverAuthority?: boolean;
  /**
   * The reservation's storage work was started before and interrupted: what
   * is under the graph's root is not refused as unexpected but validated —
   * a server-authority seed naming this service and graph, exactly one
   * commit, a clean worktree — and enrolled only if it checks. Nothing found
   * there is ever deleted; a failure leaves it for inspection.
   */
  resume?: boolean;
  /** Changes made in the very protected transaction that enrolls the graph. */
  alongside?: (db: Database, enrolled: { graphId: string; generation: string; acceptedHead: string }) => void;
}

/** How `enrollImportedGraph` stages its store. */
export interface EnrollImportedGraphOptions {
  /** The graph ID the registration reserved. */
  graphId: string;
  /** Fill the managed repository and return the head to enroll. */
  populate: (graph: ManagedGraph, authority: ServerAuthority) => Promise<string>;
  /** Changes made in the very protected transaction that enrolls the graph. */
  alongside?: (db: Database, enrolled: { graphId: string; generation: string; acceptedHead: string }) => void;
}

interface GraphRow {
  graph_id: string;
  store_id: string;
  format: bigint | number;
  branch: string;
  accepted_head: string;
  generation: string;
  root_observation: string;
}

const graphRows = (db: Database): GraphRow[] =>
  db.query<GraphRow, []>('select * from graph_enrollment order by graph_id').all();

/** One `git` call through the graph's supervised spawner. */
async function git(graph: ManagedGraph, cwd: string, ...args: string[]): Promise<GitResult> {
  // The managed spawner builds the child's whole environment itself.
  return graph.spawn({ cwd, args, env: {} });
}

/** The checks one enrolled graph must pass at start or re-enrollment. Returns the reasons it fails. */
async function checkGraph(
  graph: ManagedGraph,
  row: { branch: string; accepted_head: string; format: number; root_observation: Observation | null },
  root: string,
  authority: ServerAuthority | undefined,
): Promise<Reason[]> {
  const reasons: Reason[] = [];
  const add = (code: string, message: string): Reason[] => {
    reasons.push({ code, message });
    return reasons;
  };
  if (row.root_observation !== null) {
    const drift = observationDrift(row.root_observation, observe(root));
    if (drift.length > 0) {
      add(ORK_RECOVERY_REQUIRED, `the graph root is not the enrolled one (${drift.join('; ')}); re-enroll it in maintenance`);
    }
  }
  try {
    checkGitLinks(graph.repository, graph.worktree);
  } catch (err) {
    return add((err as OrkError).code ?? ORK_RECOVERY_REQUIRED, (err as Error).message);
  }
  const head = await git(graph, graph.repository, 'rev-parse', '--verify', '--quiet', `refs/heads/${row.branch}`);
  if (head.code !== 0) return add(ORK_RECOVERY_REQUIRED, `the data branch ${row.branch} is missing`);
  if (head.stdout.trim() !== row.accepted_head) {
    add(
      ORK_RECOVERY_REQUIRED,
      `the data branch is at ${head.stdout.trim().slice(0, 12)}, not the accepted head ${row.accepted_head.slice(0, 12)}`,
    );
  }
  let store: OrkStore;
  try {
    store = await graph.store(authority === undefined ? {} : { serverAuthority: authority });
  } catch (err) {
    return add((err as OrkError).code ?? ORK_RECOVERY_REQUIRED, `the graph store does not open: ${(err as Error).message}`);
  }
  if (store.format !== row.format) add(ORK_RECOVERY_REQUIRED, `the graph is format ${store.format}, enrolled as ${row.format}`);
  const status = await git(graph, graph.worktree, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching');
  if (status.code !== 0) add(ORK_RECOVERY_REQUIRED, `the worktree status could not be read: ${status.stderr.trim()}`);
  else if (status.stdout !== '') {
    add(ORK_RECOVERY_REQUIRED, `the worktree has uncommitted or unknown files, preserved for inspection`);
  }
  return reasons;
}

/**
 * Ordinary start. Never initializes, migrates or adopts. Returns the
 * diagnosis, and the running service when its metadata was admitted
 * (`ready` or `needs-recovery`); otherwise everything it took is released
 * and `service` is null.
 */
export async function startManagedState(
  options: StartOptions,
): Promise<{ diagnosis: Diagnosis; service: ManagedStateService | null }> {
  const migrations = options.migrations ?? SERVICE_MIGRATIONS;
  const diagnosis: Diagnosis = { state: 'maintenance', reasons: [], holders: null, graphs: {}, orphans: [], metadata: null };
  const cleanup: Array<() => void | Promise<unknown>> = [];
  const releaseAll = async (): Promise<void> => {
    for (const step of cleanup.reverse()) await step();
    cleanup.length = 0;
  };
  const stopWith = async (state: Diagnosis['state'], code: string, message: string, holders?: HolderScan) => {
    diagnosis.state = state;
    diagnosis.reasons.push({ code, message });
    if (holders !== undefined) diagnosis.holders = holders;
    await releaseAll();
    return { diagnosis, service: null };
  };

  try {
    checkLayout({ home: options.home, hostState: options.hostState });
  } catch (err) {
    return stopWith('maintenance', (err as OrkError).code ?? ORK_MANAGED_ROOT, (err as Error).message);
  }

  let hostLock: PermanentLock;
  try {
    hostLock = acquirePermanentLock(join(options.hostState, HOST_LOCK), (p) =>
      heldBy(p, ORK_HOST_STATE_HELD, `the host state ${options.hostState}`),
    );
  } catch (err) {
    if (err instanceof OrkHeldError) return stopWith('held-by-survivors', err.code!, err.message, err.holders);
    return stopWith('maintenance', (err as OrkError).code ?? ORK_MANAGED_ROOT, (err as Error).message);
  }
  cleanup.push(() => hostLock.release());

  let hostDir: Retained;
  let enrollment: Enrollment | null;
  try {
    hostDir = retain(options.hostState, 'dir', 'the host state');
    cleanup.push(() => hostDir.close());
    enrollment = readEnrollment(hostDir);
  } catch (err) {
    return stopWith('maintenance', (err as OrkError).code ?? ORK_NOT_INITIALIZED, (err as Error).message);
  }
  if (enrollment === null) {
    return stopWith(
      'maintenance',
      ORK_NOT_INITIALIZED,
      `no enrollment in ${options.hostState}: the service is not initialized, and ordinary start never initializes it`,
    );
  }
  // A fenced service was replaced by a restore: it never serves again.
  try {
    const fence = readFence(hostDir);
    if (fence !== null) return stopWith('maintenance', ORK_SERVICE_FENCED, fencedError(fence).message);
  } catch (err) {
    return stopWith('maintenance', (err as OrkError).code ?? ORK_SERVICE_FENCED, (err as Error).message);
  }
  if (enrollment.home !== resolve(options.home) || enrollment.hostState !== resolve(options.hostState)) {
    return stopWith(
      'maintenance',
      ORK_NOT_INITIALIZED,
      `the enrollment describes home ${enrollment.home} and host state ${enrollment.hostState}, not these roots`,
    );
  }
  const homeDrift = observationDrift(enrollment.homeObservation, observe(options.home));
  if (homeDrift.length > 0) {
    return stopWith(
      'maintenance',
      ORK_RECOVERY_REQUIRED,
      `the service home is not the enrolled directory (${homeDrift.join('; ')}); a moved or replaced home is re-enrolled only in maintenance`,
    );
  }

  const heldListeners = new Set<(graphId: string) => void>();
  const graphHeld = (graphId: string, hold: IntegrityHold): void => {
    for (const listener of [...heldListeners]) {
      try {
        listener(graphId);
      } catch {
        // A listener never changes what was detected.
      }
    }
    options.onGraphHeld?.(graphId, hold);
  };
  let managed: ManagedService;
  try {
    managed = await openManagedService({ ...options, onGraphHeld: graphHeld });
  } catch (err) {
    if (err instanceof OrkHeldError) return stopWith('held-by-survivors', err.code!, err.message, err.holders);
    return stopWith('maintenance', (err as OrkError).code ?? ORK_RECOVERY_REQUIRED, (err as Error).message);
  }
  let stopped: StopReport | null = null;
  cleanup.push(async () => {
    stopped ??= await managed.stop();
  });

  let homeDir: Retained;
  let graphsDir: Retained;
  let witnessDir: Retained;
  try {
    homeDir = retain(options.home, 'dir', 'the service home');
    cleanup.push(() => homeDir.close());
    checkPrivateDir(join(options.home, 'graphs'), 'the graphs root');
    graphsDir = retain(join(options.home, 'graphs'), 'dir', 'the graphs root');
    cleanup.push(() => graphsDir.close());
    checkPrivateDir(join(options.hostState, WITNESS_DIR), 'the witness directory');
    witnessDir = retain(join(options.hostState, WITNESS_DIR), 'dir', 'the witness directory');
    cleanup.push(() => witnessDir.close());
  } catch (err) {
    return stopWith('maintenance', (err as OrkError).code ?? ORK_MANAGED_ROOT, (err as Error).message);
  }

  const roots = [hostDir, homeDir, graphsDir, witnessDir];
  const rootBoundary = (): void => {
    for (const root of roots) root.verify();
  };
  const servicePath = join(options.home, SERVICE_DB);
  const graphState = new Map<string, GraphDiagnosis>();
  const admitted = new Map<string, ManagedGraph>();
  let closedReason: string | null = null;
  const closeAllAdmission = (reason: string): void => {
    closedReason ??= reason;
    for (const graph of admitted.values()) graph.closeAdmission(`service metadata is in maintenance: ${reason}`);
  };

  const enrolledDb = enrollment.databases[SERVICE_KIND];
  const opened = ProtectedDatabase.open({
    kind: SERVICE_KIND,
    path: servicePath,
    witnessDir,
    migrations,
    boundary: rootBoundary,
    onClosed: closeAllAdmission,
    faults: options.faults,
  });
  diagnosis.metadata = { witness: opened.verdict.witness, database: opened.verdict.database };
  if (opened.database === null) {
    diagnosis.reasons.push(...opened.verdict.reasons);
    diagnosis.state = 'maintenance';
    await releaseAll();
    return { diagnosis, service: null };
  }
  const metadata = opened.database;
  cleanup.push(() => metadata.close());
  if (enrolledDb === undefined || enrolledDb.incarnation !== metadata.expected.incarnation) {
    return stopWith(
      'maintenance',
      ORK_RECOVERY_REQUIRED,
      'the service database incarnation is not the enrolled one; a replaced database is adopted only by verified restore',
    );
  }
  const fileDrift = observationDrift(enrolledDb.observation, observe(servicePath));
  if (fileDrift.length > 0) {
    return stopWith(
      'maintenance',
      ORK_RECOVERY_REQUIRED,
      `the service database file is not the enrolled file (${fileDrift.join('; ')}), although its state matches the witness; re-enroll it in maintenance`,
    );
  }
  const serviceId = metadata.read(
    (db) => db.query<{ service_id: string }, []>('select service_id from service_identity where singleton = 1').get()?.service_id,
  );
  if (serviceId !== enrollment.serviceId) {
    return stopWith('maintenance', ORK_RECOVERY_REQUIRED, `the database's service ID is not the enrolled service ${enrollment.serviceId}`);
  }

  // The OAuth state, if it was initialized: opened against its own witness,
  // bound to this service and this service database's incarnation. Any
  // failure leaves it out of admission and the service running.
  const oauthDiagnosis: OAuthStateDiagnosis = { state: 'absent', reasons: [], witness: null, database: null };
  let oauth: ProtectedDatabase | null = null;
  const enrolledOAuth = enrollment.databases[OAUTH_KIND];
  if (enrolledOAuth !== undefined) {
    const oauthPath = join(options.home, OAUTH_DB);
    const openedOAuth = ProtectedDatabase.open({
      kind: OAUTH_KIND,
      path: oauthPath,
      witnessDir,
      migrations: OAUTH_MIGRATIONS,
      boundary: rootBoundary,
      faults: options.oauthFaults,
    });
    oauthDiagnosis.witness = openedOAuth.verdict.witness;
    oauthDiagnosis.database = openedOAuth.verdict.database;
    const refuseOAuth = (message: string): void => {
      oauthDiagnosis.state = 'maintenance';
      oauthDiagnosis.reasons.push({ code: ORK_RECOVERY_REQUIRED, message });
    };
    if (openedOAuth.database === null) {
      oauthDiagnosis.state = 'maintenance';
      oauthDiagnosis.reasons.push(...openedOAuth.verdict.reasons);
    } else {
      const candidate = openedOAuth.database;
      const identity = candidate.read((db) =>
        db
          .query<{ service_id: string; service_incarnation: string }, []>(
            'select service_id, service_incarnation from oauth_identity where singleton = 1',
          )
          .get(),
      );
      const drift = observationDrift(enrolledOAuth.observation, observe(oauthPath));
      if (enrolledOAuth.incarnation !== candidate.expected.incarnation) {
        refuseOAuth('the OAuth database incarnation is not the enrolled one; replace the OAuth state in maintenance');
      } else if (drift.length > 0) {
        refuseOAuth(`the OAuth database file is not the enrolled file (${drift.join('; ')}); replace the OAuth state in maintenance`);
      } else if (identity?.service_id !== serviceId || identity.service_incarnation !== metadata.expected.incarnation) {
        refuseOAuth(
          'the OAuth state belongs to another service database incarnation (a restore or replacement); no grant survives it — replace the OAuth state in maintenance',
        );
      }
      if (oauthDiagnosis.reasons.length > 0) candidate.close();
      else {
        oauth = candidate;
        oauthDiagnosis.state = 'ready';
        cleanup.push(() => candidate.close());
      }
    }
  }
  diagnosis.oauth = oauthDiagnosis;

  // A format-4 graph is opened as this service's server authority; any other
  // enrolled format through the ordinary gate.
  const authorityOf = (row: { graph_id: string; format: bigint | number }): ServerAuthority | undefined =>
    Number(row.format) === SERVER_MANIFEST_FORMAT ? { serviceId, graphId: row.graph_id } : undefined;

  // Graphs: every enrolled graph is opened and checked; anything else under graphs/ is an orphan, left alone.
  const rows = metadata.read(graphRows);
  const enrolledIds = new Set(rows.map((r) => r.graph_id));
  diagnosis.orphans = readdirSync(join(options.home, 'graphs')).filter((e) => !enrolledIds.has(e)).sort();
  const graphBoundary = (graphId: string): (() => void) => {
    const root = join(options.home, 'graphs', graphId);
    const held = retain(root, 'dir', `graph ${graphId}'s root`);
    cleanup.push(() => held.close());
    return () => {
      if (closedReason !== null) throw new OrkError(`service metadata is in maintenance: ${closedReason}`, ORK_RECOVERY_REQUIRED);
      rootBoundary();
      held.verify();
    };
  };
  const openChecked = async (row: GraphRow): Promise<GraphDiagnosis> => {
    const base = { generation: row.generation, acceptedHead: row.accepted_head };
    const root = join(options.home, 'graphs', row.graph_id);
    let graph: ManagedGraph;
    try {
      checkPrivateDir(root, `graph ${row.graph_id}'s root`);
      graph = await managed.openGraph(row.graph_id, { boundary: graphBoundary(row.graph_id) });
    } catch (err) {
      if (err instanceof OrkHeldError) {
        return { ...base, state: 'held-by-survivors', reasons: [{ code: err.code!, message: err.message }], holders: err.holders };
      }
      return {
        ...base,
        state: 'needs-recovery',
        reasons: [{ code: (err as OrkError).code ?? ORK_RECOVERY_REQUIRED, message: (err as Error).message }],
        holders: null,
      };
    }
    let reasons: Reason[];
    try {
      reasons = await checkGraph(
        graph,
        { ...row, format: Number(row.format), root_observation: JSON.parse(row.root_observation) as Observation },
        root,
        authorityOf(row),
      );
    } catch (err) {
      reasons = [{ code: (err as OrkError).code ?? ORK_RECOVERY_REQUIRED, message: (err as Error).message }];
    }
    if (reasons.length > 0) {
      graph.closeAdmission(`graph ${row.graph_id} needs recovery: ${reasons[0]!.message}`);
      await graph.close();
      return { ...base, state: 'needs-recovery', reasons, holders: null };
    }
    admitted.set(row.graph_id, graph);
    return { ...base, state: 'ready', reasons: [], holders: null };
  };
  for (const row of rows) graphState.set(row.graph_id, await openChecked(row));

  /** A graph's state now: a ready graph whose admission closed on an integrity hold needs recovery. */
  const liveState = (graphId: string, g: GraphDiagnosis): GraphDiagnosis => {
    const hold = g.state === 'ready' ? (admitted.get(graphId)?.hold ?? null) : null;
    return hold === null
      ? { ...g, reasons: [...g.reasons] }
      : { ...g, state: 'needs-recovery', reasons: [{ code: hold.code, message: hold.reason }], holders: null };
  };
  const overall = (): Diagnosis['state'] => {
    if (closedReason !== null || !metadata.admission.open) return 'maintenance';
    const states = [...graphState].map(([id, g]) => liveState(id, g).state);
    if (states.includes('held-by-survivors')) return 'held-by-survivors';
    if (states.includes('needs-recovery')) return 'needs-recovery';
    return 'ready';
  };
  const oauthNow = (): OAuthStateDiagnosis =>
    oauth !== null && !oauth.admission.open
      ? {
          ...oauthDiagnosis,
          state: 'maintenance',
          reasons: [{ code: ORK_RECOVERY_REQUIRED, message: oauth.admission.reason ?? 'the OAuth state closed its admission' }],
        }
      : { ...oauthDiagnosis, reasons: [...oauthDiagnosis.reasons] };
  const snapshot = (): Diagnosis => ({
    ...diagnosis,
    oauth: oauthNow(),
    state: overall(),
    reasons: closedReason !== null ? [{ code: ORK_RECOVERY_REQUIRED, message: closedReason }] : [...diagnosis.reasons],
    graphs: Object.fromEntries([...graphState].map(([id, g]) => [id, liveState(id, g)])),
  });

  const requireRow = (graphId: string): GraphRow => {
    const row = metadata.read((db) => db.query<GraphRow, [string]>('select * from graph_enrollment where graph_id = ?').get(graphId));
    if (row === null) throw new OrkError(`graph ${graphId} is not enrolled`, 'ORK_GRAPH_NOT_FOUND');
    return row;
  };

  const service: ManagedStateService = {
    serviceId,
    home: options.home,
    hostState: options.hostState,
    metadata,
    oauth,
    managed,
    get state() {
      return overall();
    },
    diagnosis: snapshot,
    onGraphHeld(listener) {
      heldListeners.add(listener);
      return () => heldListeners.delete(listener);
    },
    graph(graphId) {
      if (closedReason !== null || !metadata.admission.open) {
        throw new OrkError(`service metadata is in maintenance: ${closedReason ?? metadata.admission.reason}`, ORK_RECOVERY_REQUIRED);
      }
      const graph = admitted.get(graphId);
      const held = graphState.get(graphId);
      // A graph held for a detected integrity failure is not ready, whatever it was at open.
      const state = held === undefined ? undefined : liveState(graphId, held);
      if (graph === undefined || state?.state !== 'ready') {
        throw new OrkError(
          `graph ${graphId} is ${state?.state ?? 'not enrolled'}${state?.reasons[0] ? `: ${state.reasons[0].message}` : ''}`,
          state === undefined ? 'ORK_GRAPH_NOT_FOUND' : ORK_RECOVERY_REQUIRED,
        );
      }
      return graph;
    },
    generation(graphId) {
      return requireRow(graphId).generation;
    },
    async enrollNewGraph(enroll = {}) {
      if (closedReason !== null || !metadata.admission.open) {
        throw new OrkError(`service metadata is in maintenance: ${closedReason ?? metadata.admission.reason}`, ORK_RECOVERY_REQUIRED);
      }
      const graphId = enroll.graphId ?? newUlid();
      if (enroll.graphId !== undefined && !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(graphId)) {
        throw new OrkError(`${graphId} is not a graph ID`, 'ORK_VALIDATION');
      }
      if (metadata.read((db) => db.query('select 1 from graph_enrollment where graph_id = ?').get(graphId)) !== null) {
        throw new OrkError(`graph ${graphId} is already enrolled`, 'ORK_OBJECT_CONFLICT');
      }
      const root = join(options.home, 'graphs', graphId);
      const resuming = enroll.resume === true && present(root);
      if (!resuming) {
        if (present(root)) throw new OrkError(`${root} already exists; never adopted`, ORK_MANAGED_ROOT);
        mkdirSync(root, { mode: 0o700 });
        graphsDir.sync();
      } else {
        checkPrivateDir(root, `graph ${graphId}'s root`);
      }
      const authority: ServerAuthority | undefined = enroll.serverAuthority === true ? { serviceId, graphId } : undefined;
      const graph = await managed.openGraph(graphId, { create: true, boundary: graphBoundary(graphId) });
      try {
        const store = await graph.store({ create: true, ...(authority === undefined ? {} : { serverAuthority: authority }) });
        const head = await git(graph, graph.repository, 'rev-parse', '--verify', `refs/heads/${DATA_BRANCH}`);
        if (head.code !== 0) throw new OrkError(`the new graph has no ${DATA_BRANCH} branch`, ORK_RECOVERY_REQUIRED);
        const acceptedHead = head.stdout.trim();
        if (resuming) {
          // What an interrupted creation left is enrolled only if it is exactly
          // a fresh seed: one parentless commit, a clean worktree.
          const parents = await git(graph, graph.repository, 'rev-list', '--parents', '-n1', acceptedHead);
          const status = await git(graph, graph.worktree, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching');
          if (parents.code !== 0 || parents.stdout.trim() !== acceptedHead || status.code !== 0 || status.stdout !== '') {
            throw new OrkError(
              `graph ${graphId}'s interrupted store is not a clean fresh seed; preserved for inspection`,
              ORK_RECOVERY_REQUIRED,
            );
          }
        }
        const generation = random256();
        metadata.transact((db) => {
          db.query(
            'insert into graph_enrollment (graph_id, store_id, format, branch, accepted_head, generation, root_observation, enrolled_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
          ).run(graphId, newStoreId(), store.format, DATA_BRANCH, acceptedHead, generation, canonicalJson(observe(root)), now());
          enroll.alongside?.(db, { graphId, generation, acceptedHead });
        });
        admitted.set(graphId, graph);
        graphState.set(graphId, { state: 'ready', reasons: [], holders: null, generation, acceptedHead });
        return { graphId, generation, acceptedHead, store };
      } catch (err) {
        // The directory and whatever Git made stay, as an orphan for inspection.
        await graph.close();
        throw err;
      }
    },
    async enrollImportedGraph(enroll) {
      if (closedReason !== null || !metadata.admission.open) {
        throw new OrkError(`service metadata is in maintenance: ${closedReason ?? metadata.admission.reason}`, ORK_RECOVERY_REQUIRED);
      }
      const graphId = enroll.graphId;
      if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(graphId)) throw new OrkError(`${graphId} is not a graph ID`, 'ORK_VALIDATION');
      if (metadata.read((db) => db.query('select 1 from graph_enrollment where graph_id = ?').get(graphId)) !== null) {
        throw new OrkError(`graph ${graphId} is already enrolled`, 'ORK_OBJECT_CONFLICT');
      }
      const root = join(options.home, 'graphs', graphId);
      if (!present(root)) {
        mkdirSync(root, { mode: 0o700 });
        graphsDir.sync();
      } else {
        checkPrivateDir(root, `graph ${graphId}'s root`);
      }
      const authority: ServerAuthority = { serviceId, graphId };
      const graph = await managed.openGraph(graphId, { create: true, boundary: graphBoundary(graphId) });
      try {
        const acceptedHead = await enroll.populate(graph, authority);
        if (!REVISION_ID.test(acceptedHead)) throw new OrkError(`the import did not name a head to enroll`, ORK_RECOVERY_REQUIRED);
        const reasons = await checkGraph(
          graph,
          { branch: DATA_BRANCH, accepted_head: acceptedHead, format: SERVER_MANIFEST_FORMAT, root_observation: null },
          root,
          authority,
        );
        if (reasons.length > 0) {
          throw new OrkError(`graph ${graphId}'s staged import does not check: ${reasons.map((r) => r.message).join('; ')}`, ORK_RECOVERY_REQUIRED);
        }
        const generation = random256();
        metadata.transact((db) => {
          db.query(
            'insert into graph_enrollment (graph_id, store_id, format, branch, accepted_head, generation, root_observation, enrolled_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
          ).run(graphId, newStoreId(), SERVER_MANIFEST_FORMAT, DATA_BRANCH, acceptedHead, generation, canonicalJson(observe(root)), now());
          enroll.alongside?.(db, { graphId, generation, acceptedHead });
        });
        admitted.set(graphId, graph);
        graphState.set(graphId, { state: 'ready', reasons: [], holders: null, generation, acceptedHead });
        return { graphId, generation, acceptedHead };
      } catch (err) {
        // Everything the attempt made stays, for inspection and an explicit resume.
        await graph.close();
        throw err;
      }
    },
    async openDisposableGraph(graphId) {
      if (closedReason !== null || !metadata.admission.open) {
        throw new OrkError(`service metadata is in maintenance: ${closedReason ?? metadata.admission.reason}`, ORK_RECOVERY_REQUIRED);
      }
      if (metadata.read((db) => db.query('select 1 from graph_enrollment where graph_id = ?').get(graphId)) !== null) {
        throw new OrkError(`graph ${graphId} is enrolled; a disposable graph never is`, 'ORK_OBJECT_CONFLICT');
      }
      const root = join(options.home, 'graphs', graphId);
      if (present(root)) throw new OrkError(`${root} already exists; never adopted`, ORK_MANAGED_ROOT);
      mkdirSync(root, { mode: 0o700 });
      graphsDir.sync();
      return managed.openGraph(graphId, { create: true, boundary: rootBoundary });
    },
    async checkGraphNow(graphId) {
      const graph = service.graph(graphId);
      const row = requireRow(graphId);
      return checkGraph(
        graph,
        { ...row, format: Number(row.format), root_observation: JSON.parse(row.root_observation) as Observation },
        join(options.home, 'graphs', graphId),
        authorityOf(row),
      );
    },
    renewGeneration(graphId, alongside) {
      service.graph(graphId); // admitted and ready, under this service's held lock
      const generation = random256();
      metadata.transact((db) => {
        const changed = db.query('update graph_enrollment set generation = ? where graph_id = ?').run(generation, graphId).changes;
        if (changed !== 1) throw new OrkError(`graph ${graphId} is not enrolled`, 'ORK_GRAPH_NOT_FOUND');
        alongside?.(db, generation);
      });
      const state = graphState.get(graphId);
      if (state !== undefined) state.generation = generation;
      return generation;
    },
    renewGenerations(graphIds, alongside) {
      if (graphIds.length === 0 || new Set(graphIds).size !== graphIds.length) throw new OrkError('name each graph once', 'ORK_VALIDATION');
      for (const graphId of graphIds) service.graph(graphId); // each admitted and ready, under this service's held lock
      const generations = new Map(graphIds.map((graphId) => [graphId, random256()] as const));
      metadata.transact((db) => {
        for (const [graphId, generation] of generations) {
          const changed = db.query('update graph_enrollment set generation = ? where graph_id = ?').run(generation, graphId).changes;
          if (changed !== 1) throw new OrkError(`graph ${graphId} is not enrolled`, 'ORK_GRAPH_NOT_FOUND');
        }
        alongside?.(db, generations);
      });
      for (const [graphId, generation] of generations) {
        const state = graphState.get(graphId);
        if (state !== undefined) state.generation = generation;
      }
      return generations;
    },
    recordAcceptedHead(graphId, from, to, alongside) {
      metadata.transact((db) => {
        const changed = db
          .query('update graph_enrollment set accepted_head = ? where graph_id = ? and accepted_head = ?')
          .run(to, graphId, from).changes;
        if (changed !== 1) {
          throw new OrkError(`graph ${graphId}'s accepted head is not ${from.slice(0, 12)}; nothing recorded`, 'ORK_OBJECT_CONFLICT');
        }
        alongside?.(db);
      });
      const state = graphState.get(graphId);
      if (state !== undefined) state.acceptedHead = to;
    },
    async reenrollGraph(graphId, how) {
      const row = requireRow(graphId);
      if (admitted.has(graphId)) throw new OrkError(`graph ${graphId} is admitted; only a graph out of admission is re-enrolled`, ORK_RECOVERY_REQUIRED);
      const root = join(options.home, 'graphs', graphId);
      checkPrivateDir(root, `graph ${graphId}'s root`);
      const graph = await managed.openGraph(graphId, { boundary: graphBoundary(graphId) });
      try {
        const expectedHead = how.mode === 'validated' ? row.accepted_head : how.verifiedHead;
        const reasons = await checkGraph(
          graph,
          { branch: row.branch, accepted_head: expectedHead, format: Number(row.format), root_observation: null },
          root,
          authorityOf(row),
        );
        if (reasons.length > 0) {
          throw new OrkError(
            `graph ${graphId} does not carry the ${how.mode === 'validated' ? 'enrolled' : 'verified'} state: ${reasons.map((r) => r.message).join('; ')}`,
            ORK_RECOVERY_REQUIRED,
          );
        }
        const generation = how.mode === 'validated' ? row.generation : random256();
        metadata.transact((db) => {
          db.query(
            'update graph_enrollment set store_id = ?, accepted_head = ?, generation = ?, root_observation = ? where graph_id = ?',
          ).run(newStoreId(), expectedHead, generation, canonicalJson(observe(root)), graphId);
          logMaintenance(db, `reenroll-graph:${how.mode}`, {
            graphId,
            previousHead: row.accepted_head,
            acceptedHead: expectedHead,
            freshGeneration: how.mode !== 'validated',
          });
        });
        const state: GraphDiagnosis = { state: 'ready', reasons: [], holders: null, generation, acceptedHead: expectedHead };
        admitted.set(graphId, graph);
        graphState.set(graphId, state);
        return { ...state };
      } catch (err) {
        await graph.close();
        throw err;
      }
    },
    async reconcileGraph(graphId, reconcile) {
      if (closedReason !== null || !metadata.admission.open) {
        throw new OrkError(`service metadata is in maintenance: ${closedReason ?? metadata.admission.reason}`, ORK_RECOVERY_REQUIRED);
      }
      const start = requireRow(graphId);
      const before = graphState.get(graphId);
      if (before?.state === 'held-by-survivors') {
        throw new OrkError(`graph ${graphId} is held by survivors; nothing is reconciled while another process owns it`, ORK_RECOVERY_REQUIRED);
      }
      const wasAdmitted = admitted.get(graphId);
      const root = join(options.home, 'graphs', graphId);
      let graph: ManagedGraph;
      if (wasAdmitted !== undefined) graph = wasAdmitted;
      else {
        checkPrivateDir(root, `graph ${graphId}'s root`);
        graph = await managed.openGraph(graphId, { boundary: graphBoundary(graphId) });
      }
      let adopted = false;
      const rowNow = (): GraphRow => requireRow(graphId);
      const checksAt = (head: string): Promise<Reason[]> => {
        const row = rowNow();
        return checkGraph(
          graph,
          { ...row, accepted_head: head, format: Number(row.format), root_observation: JSON.parse(row.root_observation) as Observation },
          root,
          authorityOf(row),
        );
      };
      const branchHead = async (): Promise<string | null> => {
        const head = await git(graph, graph.repository, 'rev-parse', '--verify', '--quiet', `refs/heads/${start.branch}`);
        return head.code === 0 ? head.stdout.trim() : null;
      };
      const attached = async (): Promise<Reason[]> => {
        const ref = await git(graph, graph.worktree, 'symbolic-ref', '-q', 'HEAD');
        return ref.code === 0 && ref.stdout.trim() === `refs/heads/${start.branch}`
          ? []
          : [{ code: ORK_RECOVERY_REQUIRED, message: `the data worktree is not attached to refs/heads/${start.branch}` }];
      };
      const commit = async (revision: string): Promise<RecoveryCommit | null> => {
        const parents = await git(graph, graph.repository, 'rev-list', '--parents', '-n1', revision);
        const message = await git(graph, graph.repository, 'log', '-1', '--format=%B', revision);
        const files = await git(graph, graph.repository, 'diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', revision);
        if (parents.code !== 0 || message.code !== 0 || files.code !== 0) return null;
        const [self, ...rest] = parents.stdout.trim().split(' ');
        if (self !== revision) return null;
        return {
          revision,
          parents: rest,
          files: files.stdout.split('\0').filter(Boolean),
          subject: message.stdout.split('\n', 1)[0] ?? '',
          marker: parseOperationMarker(message.stdout),
        };
      };
      const view: GraphRecoveryView = {
        graphId,
        branch: start.branch,
        get acceptedHead() {
          return rowNow().accepted_head;
        },
        get generation() {
          return rowNow().generation;
        },
        admitted: wasAdmitted !== undefined,
        async inspect() {
          const head = await branchHead();
          if (head === null) return { branchHead: null, reasons: [{ code: ORK_RECOVERY_REQUIRED, message: `the data branch ${start.branch} is missing` }] };
          return { branchHead: head, reasons: [...(await checksAt(head)), ...(await attached())] };
        },
        async chain(base, head, limit = 10_000) {
          if (!REVISION_ID.test(base) || !REVISION_ID.test(head)) return null;
          if (base === head) return [];
          const listed = await git(graph, graph.repository, 'log', '-n', String(limit + 1), '--format=%H %P', `${base}..${head}`);
          if (listed.code !== 0) return null;
          const lines = listed.stdout.split('\n').filter(Boolean);
          if (lines.length === 0 || lines.length > limit) return null;
          // Newest first: each commit's one parent is the next line's commit, the last one's is `base`.
          const pairs = lines.map((l) => l.split(' '));
          if (pairs[0]![0] !== head) return null;
          for (let i = 0; i < pairs.length; i += 1) {
            const [, ...parents] = pairs[i]!;
            const expected = i + 1 < pairs.length ? pairs[i + 1]![0] : base;
            if (parents.length !== 1 || parents[0] !== expected) return null;
          }
          const out: RecoveryCommit[] = [];
          for (const [revision] of pairs.reverse()) {
            const read = await commit(revision!);
            if (read === null) return null;
            out.push(read);
          }
          return out;
        },
        async committedFile(revision, path) {
          if (!REVISION_ID.test(revision) || isAbsolute(path) || path.split('/').some((p) => p === '..' || p === '' || p === '.')) return null;
          const found = await view.inspect();
          if (found.reasons.length > 0 || found.branchHead === null) return null;
          const blob = await git(graph, graph.repository, 'rev-parse', '--verify', '--quiet', `${revision}:${path}`);
          if (blob.code !== 0) return null;
          let bytes: Buffer;
          try {
            const fd = openSync(join(graph.worktree, path), constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
              bytes = readFileSync(fd);
            } finally {
              closeSync(fd);
            }
          } catch {
            return null;
          }
          const id = blob.stdout.trim();
          const computed = createHash(id.length === 64 ? 'sha256' : 'sha1')
            .update(`blob ${bytes.length}\0`)
            .update(bytes)
            .digest('hex');
          return computed === id ? bytes.toString('utf8') : null;
        },
        async adopt(to, alongside) {
          if (adopted) throw new OrkError('a reconciliation adopts at most once', ORK_RECOVERY_REQUIRED);
          const from = rowNow().accepted_head;
          const reasons = [...(await checksAt(to)), ...(await attached())];
          if (reasons.length > 0) {
            throw new OrkError(`graph ${graphId} cannot adopt ${to.slice(0, 12)}: ${reasons.map((r) => r.message).join('; ')}`, ORK_RECOVERY_REQUIRED);
          }
          metadata.transact((db) => {
            const changed = db
              .query('update graph_enrollment set accepted_head = ? where graph_id = ? and accepted_head = ?')
              .run(to, graphId, from).changes;
            if (changed !== 1) throw new OrkError(`graph ${graphId}'s accepted head is not ${from.slice(0, 12)}; nothing recorded`, 'ORK_OBJECT_CONFLICT');
            alongside(db);
          });
          adopted = true;
          admitted.set(graphId, graph);
          graphState.set(graphId, { state: 'ready', reasons: [], holders: null, generation: rowNow().generation, acceptedHead: to });
        },
      };
      try {
        const result = await reconcile(view);
        return { result, diagnosis: { ...graphState.get(graphId)! } };
      } finally {
        if (wasAdmitted === undefined && !adopted) {
          graph.closeAdmission(`graph ${graphId} still needs recovery after reconciliation`);
          await graph.close();
        }
      }
    },
    async stop() {
      closeAllAdmission('the service is stopping');
      admitted.clear();
      stopped = await managed.stop();
      const report = stopped;
      await releaseAll();
      return report;
    },
  };
  return { diagnosis: snapshot(), service };
}

// ── stopped-service maintenance ─────────────────────────────────────────

export type MetadataClassification =
  | 'consistent'
  | 'witness-leads'
  | 'mismatch'
  | 'missing-database'
  | 'missing-witness'
  | 'schema-newer'
  | 'schema-behind'
  | 'foreign';

export interface MaintenanceReport {
  enrollment: Enrollment | null;
  homeDrift: string[];
  databaseFileDrift: string[];
  classification: MetadataClassification;
  witness: Witness | null;
  database: DatabaseState | null;
  /** What the classification permits: re-enrollment of a validated state, or only a verified restore. */
  permits: 'reenroll' | 'verified-restore' | 'migrate-or-restore';
  /** The fence a restore left on this replaced service, if any: it then never starts or is maintained again. */
  fence: ServiceFence | null;
}

/** Open a database file read-write without creating it, for maintenance reads and repairs. */
function openExisting(path: string): SqliteDatabase {
  return new SqliteDatabase(path, { readwrite: true, create: false, safeIntegers: true, strict: true });
}

function classify(witness: Witness | null, state: DatabaseState | null): MetadataClassification {
  if (state === null) return 'missing-database';
  if (state.ledger.verdict === 'newer') return 'schema-newer';
  if (state.ledger.verdict === 'foreign') return 'foreign';
  if (witness === null) return 'missing-witness';
  if (state.ledger.verdict === 'behind') return 'schema-behind';
  if (sameState(witness, state)) return 'consistent';
  if (
    !witness.committed &&
    witness.previous !== null &&
    state.incarnation === witness.incarnation &&
    state.sequence === witness.previous.sequence &&
    state.digest === witness.previous.digest
  ) {
    return 'witness-leads';
  }
  return 'mismatch';
}

/**
 * Inspect a stopped service: enrollment, observations, and how the service
 * database stands against its witness. Takes both locks (refusing, with the
 * holders named, if either is held) and changes nothing.
 */
export function inspectManagedState(layout: ManagedStateLayout): MaintenanceReport {
  const owned = own(layout, true);
  try {
    return inspectOwned(layout, owned);
  } finally {
    owned.release();
  }
}

function inspectOwned(layout: ManagedStateLayout, owned: Owned): MaintenanceReport {
  const enrollment = readEnrollment(owned.hostDir);
  const homeDrift = enrollment === null ? [] : observationDrift(enrollment.homeObservation, observe(layout.home));
  const witness = owned.witnessDir === null ? null : readWitness(owned.witnessDir, SERVICE_KIND);
  const path = join(layout.home, SERVICE_DB);
  let database: DatabaseState | null = null;
  let databaseFileDrift: string[] = [];
  if (present(path)) {
    const db = openExisting(path);
    try {
      database = readDatabaseState(db, SERVICE_KIND, layout.migrations ?? SERVICE_MIGRATIONS);
    } catch {
      database = null;
    } finally {
      db.close();
    }
    const enrolled = enrollment?.databases[SERVICE_KIND];
    if (enrolled !== undefined) databaseFileDrift = observationDrift(enrolled.observation, observe(path));
  }
  let classification = classify(witness, database);
  if (present(path) && database === null) classification = 'foreign';
  const permits =
    classification === 'consistent' || classification === 'witness-leads'
      ? 'reenroll'
      : classification === 'schema-behind'
        ? 'migrate-or-restore'
        : 'verified-restore';
  return { enrollment, homeDrift, databaseFileDrift, classification, witness, database, permits, fence: readFence(owned.hostDir) };
}

/**
 * Re-enroll a service whose metadata is in a state its witness vouches for:
 * exactly the witness's current state (after a deliberate move, a replaced
 * home inode, or a file observation that drifted), or exactly the state
 * before the witness's last transaction while that witness is still
 * unconfirmed (a crash or failed commit after the witness advanced — that
 * transaction was never acknowledged). A confirmed witness one transaction
 * ahead is an acknowledged transaction the database has lost: mismatch.
 *
 * The operator names the state they validated (`expect`, as inspection
 * reported it); if the database is not in that state now, or the witness
 * does not vouch for it, this refuses and only a verified restore remains.
 * Then a maintenance transaction runs through the ordinary witness protocol,
 * recording what was re-enrolled and advancing the sequence past every
 * sequence the witness has named — never back to a found state — and the
 * enrollment's observations are refreshed. Graph generations are unchanged:
 * the validated state is the same authority.
 */
export function reenrollValidated(
  layout: ManagedStateLayout,
  expect: { incarnation: string; sequence: number; digest: string },
): MaintenanceReport {
  const owned = own(layout);
  try {
    const report = inspectOwned(layout, owned);
    if (report.enrollment === null || owned.witnessDir === null || report.witness === null || report.database === null) {
      throw new OrkError('there is no enrollment, witness and database to re-enroll; initialize or restore instead', ORK_RECOVERY_REQUIRED);
    }
    if (report.permits !== 'reenroll') {
      throw new OrkError(
        `the service database is ${report.classification}: its state is not one the witness vouches for, so it cannot be re-enrolled; a verified restore is required`,
        ORK_RECOVERY_REQUIRED,
      );
    }
    if (!sameState(report.database, expect)) {
      throw new OrkError(
        'the service database is not in the state named for re-enrollment; inspect again and validate what is actually there',
        ORK_RECOVERY_REQUIRED,
      );
    }
    const witness = report.witness;
    const path = join(layout.home, SERVICE_DB);
    const mainFile = retain(path, 'file', 'the service database');
    const db = openExisting(path);
    try {
      db.run('pragma foreign_keys = on');
      db.run('pragma synchronous = full');
      db.run('begin immediate');
      try {
        const now = readDatabaseState(db, SERVICE_KIND, layout.migrations ?? SERVICE_MIGRATIONS);
        if (!sameState(now, expect)) throw new OrkError('the service database changed during re-enrollment', ORK_RECOVERY_REQUIRED);
        logMaintenance(db, `reenroll:${report.classification}`, {
          witnessSequence: witness.sequence,
          databaseSequence: now.sequence,
          homeDrift: report.homeDrift,
          databaseFileDrift: report.databaseFileDrift,
        });
        const sequence = Math.max(witness.sequence, now.sequence) + 1;
        db.query('update ork_database set sequence = ? where singleton = 1').run(sequence);
        const next: Witness = {
          format: WITNESS_FORMAT,
          kind: SERVICE_KIND,
          incarnation: now.incarnation,
          sequence,
          digest: protectedStateDigest(db, SERVICE_KIND),
          schema: now.schema,
          previous: { sequence: witness.sequence, digest: witness.digest },
          committed: false,
        };
        writeWitness(owned.witnessDir, next);
        mainFile.verify();
        db.run('commit');
        writeWitness(owned.witnessDir, { ...next, committed: true });
      } catch (err) {
        if (db.inTransaction) db.run('rollback');
        throw err;
      }
    } finally {
      db.close();
      mainFile.close();
    }
    writeEnrollment(owned.hostDir, {
      ...report.enrollment,
      homeObservation: observe(layout.home),
      databases: {
        ...report.enrollment.databases,
        [SERVICE_KIND]: { file: SERVICE_DB, incarnation: report.database.incarnation, observation: observe(path) },
      },
    });
    return inspectOwned(layout, owned);
  } finally {
    owned.release();
  }
}

export interface RestoreReport extends MaintenanceReport {
  /** Where the superseded database (and its -wal/-shm) was preserved, if there was one. */
  superseded: string | null;
}

/**
 * Replace the service database with a verified restore, in maintenance.
 *
 * `source` is a database file produced by the restore procedure; `expectDigest`
 * is the logical-state digest the operator verified it against (for example a
 * checkpoint manifest). The source's ledger must be complete and known, and
 * its digest must equal `expectDigest`. The restored copy then receives a new
 * database incarnation, fresh graph generations and new store IDs, and every
 * migration's restore step runs — so no credential or grant restored with it
 * remains usable, and every client must reauthenticate and refresh. The
 * previous database is renamed aside, never deleted; the witness and
 * enrollment name the new incarnation. Graph stores are verified and
 * re-enrolled separately (`reenrollGraph`).
 */
export function restoreVerified(layout: ManagedStateLayout, input: { source: string; expectDigest: string }): RestoreReport {
  const migrations = layout.migrations ?? SERVICE_MIGRATIONS;
  const owned = own(layout);
  try {
    const before = inspectOwned(layout, owned);
    if (before.enrollment === null) throw new OrkError('there is no enrollment to restore into; initialize instead', ORK_NOT_INITIALIZED);
    const witnessPath = join(layout.hostState, WITNESS_DIR);
    if (owned.witnessDir === null) {
      mkdirSync(witnessPath, { mode: 0o700 });
      owned.hostDir.sync();
      owned.witnessDir = retain(witnessPath, 'dir', 'the witness directory');
      const dir = owned.witnessDir;
      const release = owned.release;
      owned.release = () => {
        dir.close();
        release();
      };
    }
    const witnessDir = owned.witnessDir;
    const path = join(layout.home, SERVICE_DB);
    const staged = join(layout.home, `${SERVICE_DB}.restore-${randomBytes(6).toString('hex')}`);
    copyFileSync(input.source, staged, constants.COPYFILE_EXCL);
    chmodSync(staged, 0o600);
    const db = openExisting(staged);
    let next: Witness;
    try {
      const mode = db.query<{ journal_mode: string }, []>('pragma journal_mode = wal').get();
      if (mode?.journal_mode !== 'wal') throw new OrkError('the restored database cannot use WAL', ORK_RECOVERY_REQUIRED);
      db.run('pragma foreign_keys = on');
      db.run('pragma synchronous = full');
      const found = readDatabaseState(db, SERVICE_KIND, migrations);
      if (found.ledger.verdict !== 'current') {
        throw new OrkError(`the restored database's schema is ${found.ledger.verdict}; restore requires this build's complete ledger`, ORK_RECOVERY_REQUIRED);
      }
      if (found.digest !== input.expectDigest) {
        throw new OrkError('the restored database does not have the verified logical state; nothing was replaced', ORK_RECOVERY_REQUIRED);
      }
      const serviceId = db.query<{ service_id: string }, []>('select service_id from service_identity').get()?.service_id;
      if (serviceId !== before.enrollment.serviceId) {
        throw new OrkError(`the restored database belongs to service ${serviceId}, not ${before.enrollment.serviceId}`, ORK_RECOVERY_REQUIRED);
      }
      db.run('begin immediate');
      try {
        const incarnation = random256();
        db.query('update ork_database set incarnation = ?, sequence = 1 where singleton = 1').run(incarnation);
        for (const m of [PROTOCOL_MIGRATION, ...migrations]) m.onRestore?.(db);
        logMaintenance(db, 'restore-verified', {
          verifiedDigest: input.expectDigest,
          previousIncarnation: found.incarnation,
          superseded: before.database?.incarnation ?? null,
        });
        next = {
          format: WITNESS_FORMAT,
          kind: SERVICE_KIND,
          incarnation,
          sequence: 1,
          digest: protectedStateDigest(db, SERVICE_KIND),
          schema: found.schema,
          previous: null,
          // Committed in the staged file already; a new incarnation is never
          // mistaken for a lead, so there is nothing to confirm later.
          committed: true,
        };
        db.run('commit');
      } catch (err) {
        if (db.inTransaction) db.run('rollback');
        throw err;
      }
      db.run('pragma wal_checkpoint(truncate)');
    } finally {
      db.close();
    }
    // Witness for the new incarnation first: a crash from here on leaves the
    // old database (or none) against a witness that does not match it —
    // maintenance, never adoption.
    writeWitness(witnessDir, next);
    let superseded: string | null = null;
    if (present(path)) {
      superseded = join(layout.home, `${SERVICE_DB}.superseded-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      for (const suffix of ['-wal', '-shm', '']) {
        if (present(`${path}${suffix}`)) renameSync(`${path}${suffix}`, `${superseded}${suffix}`);
      }
    }
    for (const suffix of ['-wal', '-shm']) {
      if (present(`${staged}${suffix}`)) renameSync(`${staged}${suffix}`, `${path}${suffix}`);
    }
    renameSync(staged, path);
    owned.homeDir.sync();
    writeEnrollment(owned.hostDir, {
      ...before.enrollment,
      homeObservation: observe(layout.home),
      databases: {
        ...before.enrollment.databases,
        [SERVICE_KIND]: { file: SERVICE_DB, incarnation: next.incarnation, observation: observe(path) },
      },
    });
    return { ...inspectOwned(layout, owned), superseded };
  } finally {
    owned.release();
  }
}

// ── fencing a replaced service ──────────────────────────────────────────

/**
 * The fence a checkpoint restore leaves on the service it replaces
 * (specification `01M44SZ5ZZ` §11: "ensure the former service is
 * stopped/fenced before publishing the endpoint"). A file in the protected
 * host state, outside the replaceable home and outside the database, so it
 * outlives the process that wrote it and needs no metadata transaction of
 * the service it fences: ordinary start refuses it (`maintenance`,
 * `ORK_SERVICE_FENCED`), and so does every maintenance command but
 * inspection. Nothing removes it; a home is never brought back into
 * authority. A same-user program deliberately deleting it is outside the
 * exclusion boundary, like any other bypass of these controls (§9).
 *
 * Fencing requires both ownership locks, so the service and every survivor
 * have exited. It records, read from the stopped service's own metadata,
 * how much of each graph's accepted history its last recoverable checkpoint
 * covers — the evidence a planned restore needs.
 */
export const FENCE_FILE = 'fence.json';
const FENCE_FORMAT = 'ork-fence-v1';
/** The service was fenced by a restore that replaced it. */
export const ORK_SERVICE_FENCED = 'ORK_SERVICE_FENCED';

/** One graph's coverage at the moment its service was fenced. */
export interface FencedGraph {
  graphId: string;
  acceptedHead: string;
  recoveryNeededSequence: number;
  recoveryCoveredSequence: number;
  inFlightCheckpoint: string | null;
  /** Operations still reserved, committing or held unknown. */
  unresolvedOperations: number;
  lastCheckpoint: { checkpointId: string; sequence: number; revision: string; manifestCommit: string } | null;
  /** Every accepted change of this graph — history and included metadata — is in its last recoverable checkpoint. */
  covered: boolean;
}

export interface ServiceFence {
  format: typeof FENCE_FORMAT;
  serviceId: string;
  /** `planned`: every accepted change was checkpointed first. `catastrophic`: the loss boundary is the last checkpoint. */
  mode: 'planned' | 'catastrophic';
  reason: string;
  fencedAt: string;
  /** The checked OS identity, never a caller-supplied string. */
  fencedBy: string;
  metadata: { classification: MetadataClassification; incarnation: string | null; sequence: number | null; digest: string | null };
  /** Each enrolled graph's coverage; null when the metadata could not be read as a state its witness vouches for. */
  graphs: FencedGraph[] | null;
}

const fencedError = (fence: ServiceFence): OrkError =>
  new OrkError(
    `service ${fence.serviceId} was fenced at ${fence.fencedAt} by ${fence.fencedBy} (${fence.mode}: ${fence.reason}) because a restore replaces it; ` +
      'a fenced service never starts or is maintained again',
    ORK_SERVICE_FENCED,
  );

/** The fence on this host state, if any. One that cannot be read still fences. */
function readFence(hostState: Retained): ServiceFence | null {
  const path = join(hostState.path, FENCE_FILE);
  if (!present(path)) return null;
  let value: ServiceFence;
  try {
    value = JSON.parse(readPrivate(path, 'the fence record')) as ServiceFence;
  } catch (err) {
    throw new OrkError(`${path} fences this service but cannot be read (${(err as Error).message}); it still fences`, ORK_SERVICE_FENCED);
  }
  if (value?.format !== FENCE_FORMAT || typeof value.serviceId !== 'string' || (value.mode !== 'planned' && value.mode !== 'catastrophic')) {
    throw new OrkError(`${path} fences this service but is not a fence record this build reads; it still fences`, ORK_SERVICE_FENCED);
  }
  return value;
}

/** Each enrolled graph's checkpoint coverage, read from a database its witness vouches for. Reads only. */
function fenceCoverage(path: string): FencedGraph[] {
  const db = openExisting(path);
  try {
    db.run('begin');
    try {
      const n = (v: unknown): number => Number(v ?? 0);
      return db
        .query<{ graph_id: string; accepted_head: string }, []>('select graph_id, accepted_head from graph_enrollment order by graph_id')
        .all()
        .map((g) => {
          const seq = db.query<{ needed: unknown; covered: unknown }, [string]>('select needed, covered from recovery_sequence where scope = ?').get(`graph:${g.graph_id}`);
          const cp = db
            .query<Record<string, unknown>, [string]>(
              'select inflight_checkpoint_id, last_checkpoint_id, last_sequence, last_revision, last_manifest_commit from graph_checkpoint where graph_id = ?',
            )
            .get(g.graph_id);
          const unresolved = n(
            db
              .query<{ n: unknown }, [string]>("select count(*) as n from operation_journal where graph_id = ? and phase in ('reserved', 'committing', 'unknown')")
              .get(g.graph_id)?.n,
          );
          const last =
            cp?.last_checkpoint_id == null
              ? null
              : {
                  checkpointId: cp.last_checkpoint_id as string,
                  sequence: n(cp.last_sequence),
                  revision: cp.last_revision as string,
                  manifestCommit: cp.last_manifest_commit as string,
                };
          const needed = n(seq?.needed);
          const covered = n(seq?.covered);
          const inFlight = (cp?.inflight_checkpoint_id as string | null | undefined) ?? null;
          return {
            graphId: g.graph_id,
            acceptedHead: g.accepted_head,
            recoveryNeededSequence: needed,
            recoveryCoveredSequence: covered,
            inFlightCheckpoint: inFlight,
            unresolvedOperations: unresolved,
            lastCheckpoint: last,
            covered: last !== null && covered >= needed && inFlight === null && unresolved === 0 && last.revision === g.accepted_head,
          };
        });
    } finally {
      db.run('rollback');
    }
  } finally {
    db.close();
  }
}

/**
 * Fence a stopped service that a restore replaces. Takes both ownership
 * locks (refusing, with the holders named, while the service or a survivor
 * still runs), reads each graph's checkpoint coverage from the metadata when
 * its witness vouches for it, and writes the fence record durably into the
 * host state. Changes nothing else: the database, witness, enrollment and
 * every graph are kept exactly as they are, for inspection.
 *
 * `planned` refuses — writing nothing — unless the metadata is consistent
 * and every graph's accepted history and included metadata are covered by
 * its last recoverable checkpoint: start the service, request `sync`, let the
 * checkpoint pass complete, stop it and fence again. `catastrophic` fences
 * whatever is there and records what is known; the restore reports the loss
 * boundary. A service already fenced answers its existing fence.
 */
export function fenceService(layout: ManagedStateLayout, input: { mode: 'planned' | 'catastrophic'; reason: string }): ServiceFence & { alreadyFenced: boolean } {
  if (input.mode !== 'planned' && input.mode !== 'catastrophic') throw new OrkError('a fence is planned or catastrophic', 'ORK_VALIDATION');
  if (typeof input.reason !== 'string' || !/^[^\0-\x1f\x7f]{1,500}$/.test(input.reason)) throw new OrkError('a fence names its reason in plain text', 'ORK_VALIDATION');
  const owned = own(layout, true);
  try {
    const existing = readFence(owned.hostDir);
    if (existing !== null) return { ...existing, alreadyFenced: true };
    const report = inspectOwned(layout, owned);
    if (report.enrollment === null) throw new OrkError('there is no enrolled service here to fence', ORK_NOT_INITIALIZED);
    const vouched = report.classification === 'consistent' || report.classification === 'witness-leads';
    const graphs = vouched && report.database !== null ? fenceCoverage(join(layout.home, SERVICE_DB)) : null;
    if (input.mode === 'planned') {
      if (report.classification !== 'consistent' || graphs === null) {
        throw new OrkError(
          `a planned recovery needs the service metadata consistent with its witness, and it is ${report.classification}; nothing was fenced`,
          ORK_RECOVERY_REQUIRED,
        );
      }
      const open = graphs.filter((g) => !g.covered);
      if (open.length > 0) {
        throw new OrkError(
          `a planned recovery would lose accepted history: ${open
            .map((g) => `graph ${g.graphId} (needed ${g.recoveryNeededSequence}, covered ${g.recoveryCoveredSequence}, ${g.unresolvedOperations} unresolved, last checkpoint ${g.lastCheckpoint?.checkpointId ?? 'none'})`)
            .join('; ')}. Start the service, request sync, let its checkpoint complete, stop it and fence again; nothing was fenced`,
          ORK_RECOVERY_REQUIRED,
        );
      }
    }
    const fence: ServiceFence = {
      format: FENCE_FORMAT,
      serviceId: report.enrollment.serviceId,
      mode: input.mode,
      reason: input.reason,
      fencedAt: now(),
      fencedBy: osActor(),
      metadata: {
        classification: report.classification,
        incarnation: report.database?.incarnation ?? null,
        sequence: report.database?.sequence ?? null,
        digest: report.database?.digest ?? null,
      },
      graphs,
    };
    replaceDurably(owned.hostDir, FENCE_FILE, `${canonicalJson(fence)}\n`);
    return { ...fence, alreadyFenced: false };
  } finally {
    owned.release();
  }
}

/** Read a private file's bytes without following a symlink. */
function readPrivateBytes(path: string): Buffer {
  checkPrivateFile(path, 'the backup');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface MigrationReport extends MaintenanceReport {
  /** The migrations applied, in ledger order. */
  applied: string[];
  /** The consistent backup taken first, and the state it was verified to hold. */
  backup: { path: string; incarnation: string; sequence: number; digest: string; schema: string };
}

/** Test-only interruption points: the transaction protocol's, plus one after the backup. */
export type MigrationFaults = TransactionFaults & { afterBackup?: () => void };

/**
 * Apply this build's missing service-metadata migrations, in stopped-service
 * maintenance, after a consistent backup (specification `01M44SZ5ZZ` §9:
 * "Apply known schema migrations in maintenance after a consistent backup;
 * never downgrade or reset to get ready").
 *
 * Ordinary start never migrates: a database whose ledger is behind this
 * build's reports maintenance. This is the explicit step that moves it
 * forward, and it refuses unless every one of these holds:
 *
 * - both ownership locks are taken (the service is stopped, no survivor holds them);
 * - the enrollment names this database's incarnation, and neither the home nor
 *   the database file has drifted from its enrolled observation (re-enroll first);
 * - the ledger is a known prefix of this build's migrations — behind, never
 *   newer or foreign;
 * - the witness vouches for the database's state: exactly its state, or the
 *   state just before an unconfirmed, never-acknowledged transaction (an
 *   earlier migration attempt that died between its witness and its commit);
 * - the operator named that state (`expect`, as inspection reported it).
 *
 * Then, in order: a consistent backup (one serialized read snapshot written
 * to an exclusively created owner-only file, fsynced and read back)
 * whose logical state is verified equal to the named state; one SQLite
 * transaction applying every missing migration with its ledger rows and a
 * maintenance record, under the ordinary witness protocol — witness first,
 * then commit, then confirmation. The database incarnation, every graph
 * generation and every credential are preserved: a migration is not a
 * restore. The sequence advances past every sequence the witness has named.
 *
 * A failure before the witness changes nothing but the backup. A crash or
 * failure after it leaves an unconfirmed witness one migration ahead of an
 * unmigrated database — start refuses, and this command may run again — or a
 * committed migration whose witness matches it. Never a reset, never an
 * adopted found state.
 */
export function migrateInMaintenance(
  layout: ManagedStateLayout & { faults?: MigrationFaults },
  input: {
    expect: { incarnation: string; sequence: number; digest: string };
    /** A private directory for a timestamped backup; default the service home. */
    backupDir?: string;
    /** Or the backup's exact path, in a private directory. It must not exist. */
    backupFile?: string;
  },
): MigrationReport {
  const migrations = layout.migrations ?? SERVICE_MIGRATIONS;
  const faults = layout.faults ?? {};
  const refuse = (message: string): never => {
    throw new OrkError(message, ORK_RECOVERY_REQUIRED);
  };
  const owned = own(layout);
  try {
    const report = inspectOwned(layout, owned);
    const { enrollment, witness, database } = report;
    if (enrollment === null || owned.witnessDir === null || witness === null || database === null) {
      return refuse('there is no enrollment, witness and database to migrate; initialize or restore instead');
    }
    if (database.ledger.verdict !== 'behind') {
      return refuse(
        database.ledger.verdict === 'current'
          ? 'the service database already carries every migration this build knows; nothing to migrate'
          : `the service database's ledger is ${database.ledger.verdict}; this build never downgrades or adopts it`,
      );
    }
    if (report.homeDrift.length > 0 || report.databaseFileDrift.length > 0) {
      return refuse(
        `the service home or database file is not the enrolled one (${[...report.homeDrift, ...report.databaseFileDrift].join('; ')}); re-enroll it before migrating`,
      );
    }
    if (enrollment.databases[SERVICE_KIND]?.incarnation !== database.incarnation) {
      return refuse('the service database incarnation is not the enrolled one; only a verified restore adopts it');
    }
    const vouched =
      (sameState(witness, database) && witness.schema === database.schema) ||
      (!witness.committed &&
        witness.previous !== null &&
        witness.incarnation === database.incarnation &&
        witness.previous.sequence === database.sequence &&
        witness.previous.digest === database.digest);
    if (!vouched) {
      return refuse('the witness does not vouch for the service database\'s state; a verified restore is required, never a migration');
    }
    if (!sameState(database, input.expect)) {
      return refuse('the service database is not in the state named for migration; inspect again and validate what is actually there');
    }
    const missing = database.ledger.missing;
    const path = join(layout.home, SERVICE_DB);

    // The consistent backup, verified before anything changes.
    if (input.backupDir !== undefined && input.backupFile !== undefined) {
      return refuse('name a backup directory or a backup file, not both');
    }
    const backupDir = input.backupFile !== undefined ? dirname(resolve(input.backupFile)) : resolve(input.backupDir ?? layout.home);
    checkPrivateDir(backupDir, 'the backup directory');
    const backupPath =
      input.backupFile !== undefined
        ? resolve(input.backupFile)
        : join(backupDir, `${SERVICE_DB}.backup-${database.schema}-seq${database.sequence}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    // The image: one read snapshot of the database, WAL included, through
    // SQLite's own serializer — portable across SQLite versions, unlike
    // `VACUUM INTO`, whose treatment of an existing output file differs. The
    // snapshot is checked to be the named state before a byte is written.
    const source = new SqliteDatabase(path, { readonly: true, safeIntegers: true, strict: true });
    let image: Buffer;
    try {
      source.run('begin');
      try {
        const snapshot = readDatabaseState(source, SERVICE_KIND, migrations);
        if (!sameState(snapshot, database) || snapshot.schema !== database.schema) {
          return refuse('the service database changed while it was being backed up; nothing was written');
        }
        image = Buffer.from(source.serialize());
      } finally {
        source.run('rollback');
      }
    } finally {
      source.close();
    }
    // A standalone rollback-journal file (header bytes 18–19, the file
    // format versions): opening the backup never needs a -wal or -shm
    // beside it. The logical state is unchanged.
    if (image.length < 100 || (image[18] !== 1 && image[18] !== 2) || (image[19] !== 1 && image[19] !== 2)) {
      return refuse('the service database image is not one SQLite wrote; nothing was written');
    }
    image[18] = 1;
    image[19] = 1;
    // Created exclusively and owner-only: never an existing file, never a
    // symlink, never readable by anyone else at any moment.
    let out: number;
    try {
      out = openSync(backupPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (err) {
      return refuse(`the backup ${backupPath} could not be created; a backup is never overwritten: ${(err as Error).message}`);
    }
    try {
      let written = 0;
      while (written < image.length) written += writeSync(out, image, written, image.length - written);
      fsyncSync(out);
    } catch (err) {
      return refuse(`the backup ${backupPath} could not be written durably and is incomplete; nothing was migrated: ${(err as Error).message}`);
    } finally {
      closeSync(out);
    }
    const held = retain(backupDir, 'dir', 'the backup directory');
    try {
      held.sync();
    } finally {
      held.close();
    }
    if (!readPrivateBytes(backupPath).equals(image)) {
      return refuse(`the backup ${backupPath} does not read back as written; nothing was migrated`);
    }
    const copy = new SqliteDatabase(backupPath, { readonly: true, safeIntegers: true, strict: true });
    let copied: DatabaseState;
    try {
      copied = readDatabaseState(copy, SERVICE_KIND, migrations);
    } finally {
      copy.close();
    }
    if (!sameState(copied, database) || copied.schema !== database.schema) {
      return refuse(`the backup ${backupPath} does not hold the database's state; nothing was migrated`);
    }
    faults.afterBackup?.();

    const all = [PROTOCOL_MIGRATION, ...migrations];
    const mainFile = retain(path, 'file', 'the service database');
    const db = openExisting(path);
    let next: Witness;
    try {
      db.run('pragma foreign_keys = on');
      db.run('pragma synchronous = full');
      db.run('pragma trusted_schema = off');
      db.run('begin immediate');
      try {
        const now = readDatabaseState(db, SERVICE_KIND, migrations);
        if (!sameState(now, input.expect) || now.ledger.verdict !== 'behind') {
          throw new OrkError('the service database changed during migration', ORK_RECOVERY_REQUIRED);
        }
        for (const name of missing) {
          const position = all.findIndex((m) => m.name === name);
          const m = all[position]!;
          db.run(m.sql);
          db.query('insert into ork_migration_ledger (position, name, checksum, applied_at) values (?, ?, ?, ?)').run(
            position,
            m.name,
            migrationChecksum(m),
            new Date().toISOString(),
          );
        }
        logMaintenance(db, 'migrate', {
          from: now.schema,
          applied: missing,
          backup: basename(backupPath),
          backupDigest: copied.digest,
          witnessSequence: witness.sequence,
          databaseSequence: now.sequence,
        });
        const sequence = Math.max(witness.sequence, now.sequence) + 1;
        db.query('update ork_database set sequence = ? where singleton = 1').run(sequence);
        next = {
          format: WITNESS_FORMAT,
          kind: SERVICE_KIND,
          incarnation: now.incarnation,
          sequence,
          digest: protectedStateDigest(db, SERVICE_KIND),
          schema: all.at(-1)!.name,
          // The state this transaction was applied to, which the witness vouched for.
          previous: { sequence: now.sequence, digest: now.digest },
          committed: false,
        };
        faults.beforeWitness?.();
      } catch (err) {
        if (db.inTransaction) db.run('rollback');
        throw err;
      }
      try {
        writeWitness(owned.witnessDir, next, faults.witness);
      } catch (err) {
        if (db.inTransaction) db.run('rollback');
        const advanced = !(err instanceof DurableWriteError) || err.stage === 'after-rename';
        throw new OrkError(
          `the witness could not be written, so the migration did not commit${advanced ? ' (the witness may lead by it; inspect, then migrate again)' : ''}: ${(err as Error).message}`,
          advanced ? ORK_RECOVERY_REQUIRED : ORK_WITNESS_WRITE,
        );
      }
      try {
        faults.beforeCommit?.();
        faults.commit?.();
        mainFile.verify();
        db.run('commit');
      } catch (err) {
        try {
          if (db.inTransaction) db.run('rollback');
        } catch {
          // Uncertain either way: inspection decides.
        }
        throw new OrkError(
          `the migration's commit failed or is uncertain after its witness was written; inspect before anything else: ${(err as Error).message}`,
          ORK_RECOVERY_REQUIRED,
        );
      }
      faults.afterCommit?.();
      writeWitness(owned.witnessDir, { ...next, committed: true }, faults.confirm);
    } finally {
      db.close();
      mainFile.close();
    }
    return {
      ...inspectOwned(layout, owned),
      applied: missing,
      backup: { path: backupPath, incarnation: copied.incarnation, sequence: copied.sequence, digest: copied.digest, schema: copied.schema },
    };
  } finally {
    owned.release();
  }
}

/** The migration a database's ledger must carry, in order — exported for inspection tooling. */
export const ledgerOf = (migrations: readonly Migration[] = SERVICE_MIGRATIONS): Array<{ name: string; checksum: string }> =>
  [PROTOCOL_MIGRATION, ...migrations].map((m) => ({ name: m.name, checksum: migrationChecksum(m) }));

// ── the OAuth state: explicit initialization, inspection, replacement ───

export interface OAuthStateReport {
  serviceId: string;
  incarnation: string;
  sequence: number;
  digest: string;
  witness: string;
  /** The files a replacement renamed aside, preserved for inspection. */
  superseded: string[];
}

export interface OAuthInspection {
  enrolled: boolean;
  classification: MetadataClassification | 'absent';
  witness: Witness | null;
  database: DatabaseState | null;
  databaseFileDrift: string[];
  /** Whether the OAuth state belongs to the service database as it is now. */
  boundToService: boolean | null;
  /**
   * What recovery it permits: `reenroll` (its witness vouches for it and it
   * belongs to this service database — `reenrollOAuthValidated`), `replace`
   * (anything else — `replaceOAuthState`, reissuing authentication), or
   * `none` when it is absent.
   */
  permits: 'reenroll' | 'replace' | 'none';
}

/** The service database as it stands now, which an OAuth state is bound to; it must be consistent with its witness. */
function consistentService(layout: ManagedStateLayout, owned: Owned): { enrollment: Enrollment; incarnation: string } {
  const report = inspectOwned(layout, owned);
  if (report.enrollment === null) {
    throw new OrkError('the service is not initialized; the OAuth state is created beside an initialized service', ORK_NOT_INITIALIZED);
  }
  if (report.classification !== 'consistent' || report.database === null || report.homeDrift.length > 0) {
    throw new OrkError(
      `the service metadata is ${report.classification}${report.homeDrift.length > 0 ? ' with a drifted home' : ''}; bring it to a consistent enrolled state first`,
      ORK_RECOVERY_REQUIRED,
    );
  }
  return { enrollment: report.enrollment, incarnation: report.database.incarnation };
}

function createOAuthState(
  layout: ManagedStateLayout,
  owned: Owned,
  enrollment: Enrollment,
  serviceIncarnation: string,
  action: string,
  detail: Record<string, unknown>,
  faults?: TransactionFaults,
): Omit<OAuthStateReport, 'superseded'> {
  if (owned.witnessDir === null) throw new OrkError('the witness directory is missing', ORK_RECOVERY_REQUIRED);
  const path = join(layout.home, OAUTH_DB);
  const database = ProtectedDatabase.create(
    { kind: OAUTH_KIND, path, witnessDir: owned.witnessDir, migrations: OAUTH_MIGRATIONS, faults },
    (db) => {
      const at = now();
      db.query(
        'insert into oauth_identity (singleton, service_id, service_incarnation, created_at, created_by) values (1, ?, ?, ?, ?)',
      ).run(enrollment.serviceId, serviceIncarnation, at, osActor());
      db.query(
        'insert into oauth_audit (at, action, outcome, administrator, detail) values (?, ?, ?, ?, ?)',
      ).run(at, action, 'succeeded', osActor(), canonicalJson(detail));
    },
  );
  const expected = database.expected;
  const observation = observe(path);
  database.close();
  owned.homeDir.sync();
  writeEnrollment(owned.hostDir, {
    ...enrollment,
    databases: { ...enrollment.databases, [OAUTH_KIND]: { file: OAUTH_DB, incarnation: expected.incarnation, observation } },
  });
  return {
    serviceId: enrollment.serviceId,
    incarnation: expected.incarnation,
    sequence: expected.sequence,
    digest: expected.digest,
    witness: join(owned.witnessDir.path, `${OAUTH_KIND}.witness.json`),
  };
}

/**
 * Explicit initialization of the OAuth state beside an initialized,
 * stopped service whose metadata is consistent with its witness. Never
 * adopts: an existing OAuth database, witness or enrollment entry refuses.
 */
export function initializeOAuthState(layout: ManagedStateLayout & { faults?: TransactionFaults }): OAuthStateReport {
  const owned = own(layout);
  try {
    const { enrollment, incarnation } = consistentService(layout, owned);
    if (enrollment.databases[OAUTH_KIND] !== undefined) {
      throw new OrkError('the OAuth state is already initialized; it is replaced only by replaceOAuthState', ORK_ALREADY_INITIALIZED);
    }
    return { ...createOAuthState(layout, owned, enrollment, incarnation, 'oauth.initialize', {}, layout.faults), superseded: [] };
  } finally {
    owned.release();
  }
}

/** Inspect the OAuth state of a stopped service. Takes both locks; changes nothing. */
export function inspectOAuthState(layout: ManagedStateLayout): OAuthInspection {
  const owned = own(layout, true);
  try {
    const enrollment = readEnrollment(owned.hostDir);
    const enrolled = enrollment?.databases[OAUTH_KIND];
    const witness = owned.witnessDir === null ? null : readWitness(owned.witnessDir, OAUTH_KIND);
    const path = join(layout.home, OAUTH_DB);
    if (enrolled === undefined && !present(path) && witness === null) {
      return { enrolled: false, classification: 'absent', witness: null, database: null, databaseFileDrift: [], boundToService: null, permits: 'none' };
    }
    let database: DatabaseState | null = null;
    let boundToService: boolean | null = null;
    if (present(path)) {
      const db = openExisting(path);
      try {
        database = readDatabaseState(db, OAUTH_KIND, OAUTH_MIGRATIONS);
        const identity = db
          .query<{ service_id: string; service_incarnation: string }, []>('select service_id, service_incarnation from oauth_identity')
          .get();
        const service = inspectOwned(layout, owned);
        boundToService =
          identity !== null && identity.service_id === enrollment?.serviceId && identity.service_incarnation === service.database?.incarnation;
      } catch {
        database = null;
      } finally {
        db.close();
      }
    }
    let classification: MetadataClassification = classify(witness, database);
    if (present(path) && database === null) classification = 'foreign';
    if ((classification === 'consistent' || classification === 'witness-leads') && enrolled !== undefined && enrolled.incarnation !== database?.incarnation) {
      classification = 'mismatch';
    }
    const vouched = classification === 'consistent' || classification === 'witness-leads';
    return {
      enrolled: enrolled !== undefined,
      classification,
      witness,
      database,
      databaseFileDrift: enrolled !== undefined && present(path) ? observationDrift(enrolled.observation, observe(path)) : [],
      boundToService,
      permits: vouched && enrolled !== undefined && boundToService === true ? 'reenroll' : 'replace',
    };
  } finally {
    owned.release();
  }
}

/**
 * Re-establish the OAuth state's witness over a state that witness vouches
 * for — the controlled recovery the specification asks for before any
 * replacement (§9: "until the controlled recovery procedure
 * validates/reconstructs its state"). Exactly as `reenrollValidated` does
 * for the service metadata, and only in the same two cases: the database is
 * exactly the witness's current state (its file observation drifted, or
 * its enrollment entry must be refreshed), or exactly the state before an
 * unconfirmed, never-acknowledged transaction (a crash or failed commit
 * after the witness advanced — `witness-leads`). The operator names the
 * state they validated, as `inspectOAuthState` reported it. A confirmed
 * witness ahead, a foreign or missing database, or an OAuth state bound to
 * another service database incarnation cannot be re-enrolled: those need
 * `replaceOAuthState`, which reissues authentication. Clients and grants of
 * a re-enrolled state keep working: it is the same state.
 */
export function reenrollOAuthValidated(
  layout: ManagedStateLayout,
  expect: { incarnation: string; sequence: number; digest: string },
): OAuthInspection {
  const owned = own(layout);
  try {
    consistentService(layout, owned);
    const enrollment = readEnrollment(owned.hostDir)!;
    const enrolled = enrollment.databases[OAUTH_KIND];
    const witness = owned.witnessDir === null ? null : readWitness(owned.witnessDir, OAUTH_KIND);
    const path = join(layout.home, OAUTH_DB);
    if (enrolled === undefined || witness === null || owned.witnessDir === null || !present(path)) {
      throw new OrkError('there is no enrolled OAuth state, witness and database to re-enroll; initialize or replace it instead', ORK_RECOVERY_REQUIRED);
    }
    const serviceIncarnation = inspectOwned(layout, owned).database!.incarnation;
    const mainFile = retain(path, 'file', 'the OAuth database');
    const db = openExisting(path);
    let found: DatabaseState;
    try {
      db.run('pragma foreign_keys = on');
      db.run('pragma synchronous = full');
      db.run('begin immediate');
      try {
        found = readDatabaseState(db, OAUTH_KIND, OAUTH_MIGRATIONS);
        const classification = classify(witness, found);
        if (classification !== 'consistent' && classification !== 'witness-leads') {
          throw new OrkError(
            `the OAuth database is ${classification}: its state is not one the witness vouches for, so it cannot be re-enrolled; replace the OAuth state`,
            ORK_RECOVERY_REQUIRED,
          );
        }
        if (enrolled.incarnation !== found.incarnation) {
          throw new OrkError('the OAuth database incarnation is not the enrolled one; replace the OAuth state', ORK_RECOVERY_REQUIRED);
        }
        const identity = db
          .query<{ service_id: string; service_incarnation: string }, []>('select service_id, service_incarnation from oauth_identity')
          .get();
        if (identity === null || identity.service_id !== enrollment.serviceId || identity.service_incarnation !== serviceIncarnation) {
          throw new OrkError('the OAuth state belongs to another service database incarnation; no grant survives that — replace it', ORK_RECOVERY_REQUIRED);
        }
        if (!sameState(found, expect)) {
          throw new OrkError('the OAuth database is not in the state named for re-enrollment; inspect again and validate what is actually there', ORK_RECOVERY_REQUIRED);
        }
        db.query('insert into oauth_audit (at, action, outcome, administrator, detail) values (?, ?, ?, ?, ?)').run(
          now(),
          `oauth.reenroll:${classification}`,
          'succeeded',
          osActor(),
          canonicalJson({ witnessSequence: witness.sequence, databaseSequence: found.sequence }),
        );
        const sequence = Math.max(witness.sequence, found.sequence) + 1;
        db.query('update ork_database set sequence = ? where singleton = 1').run(sequence);
        const next: Witness = {
          format: WITNESS_FORMAT,
          kind: OAUTH_KIND,
          incarnation: found.incarnation,
          sequence,
          digest: protectedStateDigest(db, OAUTH_KIND),
          schema: found.schema,
          previous: { sequence: witness.sequence, digest: witness.digest },
          committed: false,
        };
        writeWitness(owned.witnessDir, next);
        mainFile.verify();
        db.run('commit');
        writeWitness(owned.witnessDir, { ...next, committed: true });
      } catch (err) {
        if (db.inTransaction) db.run('rollback');
        throw err;
      }
    } finally {
      db.close();
      mainFile.close();
    }
    writeEnrollment(owned.hostDir, {
      ...enrollment,
      databases: { ...enrollment.databases, [OAUTH_KIND]: { file: OAUTH_DB, incarnation: found.incarnation, observation: observe(path) } },
    });
  } finally {
    owned.release();
  }
  return inspectOAuthState(layout);
}

/**
 * Replace the OAuth state with a fresh, empty one, in stopped-service
 * maintenance — the recovery for an OAuth database whose state its witness
 * does not vouch for (a mismatch `reenrollOAuthValidated` refuses), a
 * missing or foreign one, or one that no longer belongs to the service
 * database (a verified restore). Nothing is repaired by
 * accepting what was found and nothing is deleted: the old database files
 * and witness are renamed aside. The new state has a new incarnation and no
 * clients, grants, codes or tokens, so every connector is registered and
 * approved again (specification `01M44SZ5ZZ` §9: "restore with fresh graph
 * generations and reissued authentication").
 */
export function replaceOAuthState(layout: ManagedStateLayout & { reason: string; faults?: TransactionFaults }): OAuthStateReport {
  if (typeof layout.reason !== 'string' || layout.reason.trim() === '') {
    throw new OrkError('name why the OAuth state is replaced', 'ORK_VALIDATION');
  }
  const owned = own(layout);
  try {
    const { enrollment, incarnation } = consistentService(layout, owned);
    if (owned.witnessDir === null) throw new OrkError('the witness directory is missing', ORK_RECOVERY_REQUIRED);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const superseded: string[] = [];
    const previous = enrollment.databases[OAUTH_KIND]?.incarnation ?? null;
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const from = join(layout.home, `${OAUTH_DB}${suffix}`);
      if (!present(from)) continue;
      const to = join(layout.home, `${OAUTH_DB}.superseded-${stamp}${suffix}`);
      if (present(to)) throw new OrkError(`${to} already exists; nothing is overwritten`, ORK_RECOVERY_REQUIRED);
      renameSync(from, to);
      superseded.push(to);
    }
    owned.homeDir.sync();
    const witnessFrom = join(owned.witnessDir.path, `${OAUTH_KIND}.witness.json`);
    if (present(witnessFrom)) {
      const witnessTo = join(owned.witnessDir.path, `${OAUTH_KIND}.witness.superseded-${stamp}.json`);
      if (present(witnessTo)) throw new OrkError(`${witnessTo} already exists; nothing is overwritten`, ORK_RECOVERY_REQUIRED);
      renameSync(witnessFrom, witnessTo);
      owned.witnessDir.sync();
      superseded.push(witnessTo);
    }
    const { [OAUTH_KIND]: _old, ...others } = enrollment.databases;
    const created = createOAuthState(
      layout,
      owned,
      { ...enrollment, databases: others },
      incarnation,
      'oauth.replace',
      { reason: layout.reason.slice(0, 200), previousIncarnation: previous },
      layout.faults,
    );
    return { ...created, superseded };
  } finally {
    owned.release();
  }
}
