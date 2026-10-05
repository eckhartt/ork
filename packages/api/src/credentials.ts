import type { Database } from 'bun:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { newUlid } from '@ork/core';
import { canonicalJson, NODE_ID_RE } from '@ork/core/remote';
import type { ProtectedDatabase } from '@ork/core/managed-state';
import { OrkError } from '@ork/core/types';

/**
 * Named keys: issue, list, revoke and rotate, authenticate, and the minimal
 * audit and recovery-needed obligations each administrative outcome leaves
 * (specification `01M44SZ5ZZ` §3, §11; rulings `01M42P674A`, `01M44FN1HT`).
 *
 * **A key.** `ork1.<credentialId>.<secret>`: the credential ID is a ULID and
 * not a secret; the secret is 256 random bits, base64url. Only the SHA-256 of
 * the whole token is stored (a high-entropy secret needs no slow hash), and it
 * is compared in constant time. The token is returned exactly once, by the
 * issue or rotate that minted it, and never again — not by list, not in
 * audit, not in a recovery export, not in a log.
 *
 * **A principal** is a stable actor ID with a label, the key's unique display
 * name. Rotation issues a replacement credential for the same principal and
 * revokes the old one in the same transaction; narrowing is a rotation to the
 * lower tier. A rotation may never broaden: a read key does not become a
 * read/write key. Keys have no expiry; a key is valid until revoked. A revoked
 * key's hash is cleared, so it can never authenticate again.
 *
 * **Tiers** are graph-data tiers over every current and future registered
 * graph: `read` or `read-write`. Neither is administration: these records are
 * administered only through the private local IPC, never by a data key.
 *
 * **Every administrative outcome is audited** in a protected metadata
 * transaction (`ProtectedDatabase.transact`), the success in the very
 * transaction that makes the change, so no key is issued or revoked without
 * its audit record and recovery obligation, and a failed witness or commit
 * reveals no secret. A refusal is audited in its own protected transaction.
 * Audit rows name the checked OS identity of the administrator, the subject
 * principal and credential, and an outcome — never a secret, hash or request
 * body.
 */

export type KeyTier = 'read' | 'read-write';
export const KEY_TIERS: readonly KeyTier[] = ['read', 'read-write'];

/** What a request needs of a key. There is no administrative need: no key ever has it. */
export type AccessNeed = 'read' | 'write';

/** Key names: the display name, a principal's label. */
export const KEY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TOKEN_PREFIX = 'ork1';
export const SECRET_BYTES = 32;
const TOKEN_RE = /^ork1\.([0-7][0-9A-HJKMNP-TV-Z]{25})\.([A-Za-z0-9_-]{43})$/;

/** Refusals this module raises. Contract codes where the HTTP or IPC answer carries them. */
export const ORK_UNAUTHENTICATED = 'ORK_UNAUTHENTICATED';
export const ORK_SCOPE_DENIED = 'ORK_SCOPE_DENIED';
export const ORK_KEY_NOT_FOUND = 'ORK_NOT_FOUND';
export const ORK_KEY_NAME_TAKEN = 'ORK_OBJECT_CONFLICT';
export const ORK_KEY_REVOKED = 'ORK_OBJECT_CONFLICT';

/** A key's listing: no secret, no hash. */
export interface KeyRecord {
  credentialId: string;
  actorId: string;
  name: string;
  tier: KeyTier;
  issuedAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  /** The credential this one replaced by rotation. */
  replaces: string | null;
  /** The credential that replaced this one by rotation. */
  replacedBy: string | null;
}

/** An issue or rotation's answer: the record, and the token shown this once. */
export interface IssuedKey extends KeyRecord {
  token: string;
}

/** An authenticated key, as a request carries it. */
export interface Principal {
  actorId: string;
  credentialId: string;
  name: string;
  tier: KeyTier;
}

/** The checked OS identity an administrative command runs as. Never caller-supplied. */
export interface AdministratorIdentity {
  uid: number;
  gid: number;
  pid: number;
  /** For the audit row: `uid 1000 (name)`. */
  label: string;
}

const now = (): string => new Date().toISOString();

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

/** Mint a token for a credential ID. 256 random bits. */
function mintToken(credentialId: string): string {
  return `${TOKEN_PREFIX}.${credentialId}.${randomBytes(SECRET_BYTES).toString('base64url')}`;
}

/** The credential ID a token names, or null if it is not shaped like one of ours. */
export function tokenCredentialId(token: string): string | null {
  const match = TOKEN_RE.exec(token);
  return match === null ? null : match[1]!;
}

/** Whether a key of `tier` satisfies `need`. Write includes read. */
export const tierSatisfies = (tier: KeyTier, need: AccessNeed): boolean => need === 'read' || tier === 'read-write';

const tierRank = (tier: KeyTier): number => KEY_TIERS.indexOf(tier);

function checkTier(value: unknown, field = 'tier'): KeyTier {
  if (!KEY_TIERS.includes(value as KeyTier)) {
    throw new OrkError(`${field} must be one of ${KEY_TIERS.join(', ')}`, 'ORK_VALIDATION');
  }
  return value as KeyTier;
}

function checkName(value: unknown): string {
  if (typeof value !== 'string' || !KEY_NAME_RE.test(value)) {
    throw new OrkError('a key name is 1–64 letters, digits, dots, hyphens or underscores, starting with a letter or digit', 'ORK_VALIDATION');
  }
  return value;
}

/** A key reference: its credential ID, or the name of the principal whose unrevoked key it is. */
function checkRef(value: unknown): string {
  if (typeof value !== 'string' || !(NODE_ID_RE.test(value) || KEY_NAME_RE.test(value))) {
    throw new OrkError('name a key by its credential ID or its name', 'ORK_VALIDATION');
  }
  return value;
}

/** A caller-supplied value fit to appear in an audit row: only if it has a key reference's shape. */
const auditable = (value: unknown): string | null =>
  typeof value === 'string' && (NODE_ID_RE.test(value) || KEY_NAME_RE.test(value)) ? value : null;

interface CredentialRow {
  credential_id: string;
  actor_id: string;
  label: string;
  tier: KeyTier;
  secret_hash: string | null;
  issued_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
  replaces: string | null;
  replaced_by: string | null;
}

const CREDENTIAL_SELECT = `
  select c.credential_id, c.actor_id, p.label, c.tier, c.secret_hash, c.issued_at, c.revoked_at, c.revoked_reason,
         c.replaces, (select r.credential_id from credential r where r.replaces = c.credential_id) as replaced_by
  from credential c join principal p on p.actor_id = c.actor_id`;

const toRecord = (row: CredentialRow): KeyRecord => ({
  credentialId: row.credential_id,
  actorId: row.actor_id,
  name: row.label,
  tier: row.tier,
  issuedAt: row.issued_at,
  revokedAt: row.revoked_at,
  revokedReason: row.revoked_reason,
  replaces: row.replaces,
  replacedBy: row.replaced_by,
});

/** Audit one outcome. Call inside the protected transaction it describes. */
export function recordAudit(
  db: Database,
  event: {
    action: string;
    outcome: 'succeeded' | 'refused';
    administrator?: string | null;
    actorId?: string | null;
    credentialId?: string | null;
    graphId?: string | null;
    errorCode?: string | null;
    detail?: Record<string, unknown>;
  },
): void {
  db.query(
    `insert into audit_event (at, action, outcome, administrator, actor_id, credential_id, graph_id, error_code, detail)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    now(),
    event.action,
    event.outcome,
    event.administrator ?? null,
    event.actorId ?? null,
    event.credentialId ?? null,
    event.graphId ?? null,
    event.errorCode ?? null,
    canonicalJson(event.detail ?? {}),
  );
}

/**
 * Advance the recovery-needed sequence for a service-wide non-secret change:
 * the service scope and every enrolled graph's scope (§11 — "a service-wide
 * non-secret change advances every affected registered graph"). Call inside
 * the protected transaction that made the change; the checkpoint worker that
 * later covers these sequences is publication work.
 */
export function advanceRecoveryNeeded(db: Database): void {
  db.run(
    `insert or ignore into recovery_sequence (scope, needed, covered)
     select 'graph:' || graph_id, 0, 0 from graph_enrollment union select 'graph:' || graph_id, 0, 0 from graph_registration`,
  );
  db.run("update recovery_sequence set needed = needed + 1 where scope = 'service' or scope like 'graph:%'");
}

function findByRef(db: Database, ref: string): CredentialRow | null {
  if (NODE_ID_RE.test(ref)) {
    const byId = db.query<CredentialRow, [string]>(`${CREDENTIAL_SELECT} where c.credential_id = ?`).get(ref);
    if (byId !== null) return byId;
  }
  // By name: the principal's unrevoked key, or else its latest.
  return db
    .query<CredentialRow, [string]>(
      `${CREDENTIAL_SELECT} where p.label = ? order by (c.revoked_at is null) desc, c.issued_at desc, c.credential_id desc limit 1`,
    )
    .get(ref);
}

/** The non-secret records a recovery export may carry. No hash, no token. */
export interface CredentialRecoveryRecords {
  principals: Array<{ actorId: string; label: string; createdAt: string }>;
  credentials: Array<Omit<KeyRecord, 'name' | 'replacedBy'>>;
  audit: Array<Record<string, unknown>>;
}

/**
 * The key store over the protected service metadata. Synchronous: each
 * method is one protected read or transaction. Revocation and rotation are
 * linearized against commit transitions by the caller running them inside the
 * authorization gate (`gate.ts`).
 */
export class KeyStore {
  constructor(private readonly metadata: ProtectedDatabase) {}

  /** Issue a new named key for a new principal. */
  issue(admin: AdministratorIdentity, input: { name: unknown; tier: unknown }): IssuedKey {
    const name = checkName(input.name);
    const tier = checkTier(input.tier);
    return this.metadata.transact((db) => {
      if (db.query('select 1 from principal where label = ?').get(name) !== null) {
        throw new OrkError(`a key named ${name} exists or existed; rotate it, or choose another name`, ORK_KEY_NAME_TAKEN);
      }
      const actorId = newUlid();
      const credentialId = newUlid();
      const token = mintToken(credentialId);
      const issuedAt = now();
      db.query('insert into principal (actor_id, label, created_at) values (?, ?, ?)').run(actorId, name, issuedAt);
      db.query('insert into credential (credential_id, actor_id, tier, secret_hash, issued_at) values (?, ?, ?, ?, ?)').run(
        credentialId,
        actorId,
        tier,
        sha256(token).toString('hex'),
        issuedAt,
      );
      recordAudit(db, {
        action: 'key.issue',
        outcome: 'succeeded',
        administrator: admin.label,
        actorId,
        credentialId,
        detail: { name, tier },
      });
      advanceRecoveryNeeded(db);
      return {
        credentialId,
        actorId,
        name,
        tier,
        issuedAt,
        revokedAt: null,
        revokedReason: null,
        replaces: null,
        replacedBy: null,
        token,
      };
    });
  }

  /** Every key, revoked ones included. No secret and no hash, ever. */
  list(): KeyRecord[] {
    return this.metadata.read((db) =>
      db.query<CredentialRow, []>(`${CREDENTIAL_SELECT} order by p.label, c.issued_at, c.credential_id`).all().map(toRecord),
    );
  }

  /** Revoke a key by credential ID or name. Revoking an already revoked key refuses. */
  revoke(admin: AdministratorIdentity, input: { key: unknown }): KeyRecord {
    const ref = checkRef(input.key);
    return this.metadata.transact((db) => {
      const row = findByRef(db, ref);
      if (row === null) throw new OrkError(`no key ${ref}`, ORK_KEY_NOT_FOUND);
      if (row.revoked_at !== null) throw new OrkError(`key ${row.credential_id} is already revoked`, ORK_KEY_REVOKED);
      const at = now();
      db.query("update credential set revoked_at = ?, revoked_reason = 'revoked', secret_hash = null where credential_id = ?").run(
        at,
        row.credential_id,
      );
      recordAudit(db, {
        action: 'key.revoke',
        outcome: 'succeeded',
        administrator: admin.label,
        actorId: row.actor_id,
        credentialId: row.credential_id,
        detail: { name: row.label, tier: row.tier },
      });
      advanceRecoveryNeeded(db);
      return toRecord({ ...row, revoked_at: at, revoked_reason: 'revoked', secret_hash: null });
    });
  }

  /**
   * Rotate a key: a replacement for the same principal, at the same tier or
   * narrower, and the old key revoked — one transaction, so there is never a
   * moment with both or neither. Broadening refuses.
   */
  rotate(admin: AdministratorIdentity, input: { key: unknown; tier?: unknown }): IssuedKey & { revoked: KeyRecord } {
    const ref = checkRef(input.key);
    const requested = input.tier === undefined ? undefined : checkTier(input.tier);
    return this.metadata.transact((db) => {
      const row = findByRef(db, ref);
      if (row === null) throw new OrkError(`no key ${ref}`, ORK_KEY_NOT_FOUND);
      if (row.revoked_at !== null) throw new OrkError(`key ${row.credential_id} is revoked; only an unrevoked key rotates`, ORK_KEY_REVOKED);
      const tier = requested ?? row.tier;
      if (tierRank(tier) > tierRank(row.tier)) {
        throw new OrkError(`rotation never broadens a key: ${row.tier} cannot become ${tier}`, ORK_SCOPE_DENIED);
      }
      const reason = tier === row.tier ? 'rotated' : 'narrowed';
      const at = now();
      const credentialId = newUlid();
      const token = mintToken(credentialId);
      db.query('update credential set revoked_at = ?, revoked_reason = ?, secret_hash = null where credential_id = ?').run(
        at,
        reason,
        row.credential_id,
      );
      db.query(
        'insert into credential (credential_id, actor_id, tier, secret_hash, issued_at, replaces) values (?, ?, ?, ?, ?, ?)',
      ).run(credentialId, row.actor_id, tier, sha256(token).toString('hex'), at, row.credential_id);
      recordAudit(db, {
        action: reason === 'rotated' ? 'key.rotate' : 'key.narrow',
        outcome: 'succeeded',
        administrator: admin.label,
        actorId: row.actor_id,
        credentialId,
        detail: { name: row.label, tier, replaces: row.credential_id, previousTier: row.tier },
      });
      advanceRecoveryNeeded(db);
      return {
        credentialId,
        actorId: row.actor_id,
        name: row.label,
        tier,
        issuedAt: at,
        revokedAt: null,
        revokedReason: null,
        replaces: row.credential_id,
        replacedBy: null,
        token,
        revoked: toRecord({ ...row, revoked_at: at, revoked_reason: reason, secret_hash: null, replaced_by: credentialId }),
      };
    });
  }

  /**
   * Audit a refused administrative command in its own protected transaction.
   * Only reference-shaped caller values are recorded; anything else is
   * recorded as absent rather than echoed.
   */
  recordRefusal(admin: AdministratorIdentity, action: string, code: string, input: Record<string, unknown>): void {
    this.metadata.transact((db) => {
      recordAudit(db, {
        action,
        outcome: 'refused',
        administrator: admin.label,
        errorCode: code,
        detail: {
          key: auditable(input.key),
          name: auditable(input.name),
          tier: KEY_TIERS.includes(input.tier as KeyTier) ? (input.tier as string) : null,
        },
      });
      advanceRecoveryNeeded(db);
    });
  }

  /**
   * Authenticate a presented token: shaped like ours, naming an unrevoked
   * credential whose stored hash equals the token's, compared in constant
   * time. Every failure is the same refusal, so the answer is no oracle for
   * which part was wrong.
   */
  authenticate(token: unknown): Principal {
    const refuse = (): never => {
      throw new OrkError('the request is not authenticated', ORK_UNAUTHENTICATED);
    };
    if (typeof token !== 'string') return refuse();
    const credentialId = tokenCredentialId(token);
    if (credentialId === null) return refuse();
    const presented = sha256(token);
    const row = this.metadata.read((db) =>
      db.query<CredentialRow, [string]>(`${CREDENTIAL_SELECT} where c.credential_id = ?`).get(credentialId),
    );
    if (row === null || row.revoked_at !== null || row.secret_hash === null) return refuse();
    const stored = Buffer.from(row.secret_hash, 'hex');
    if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) return refuse();
    return { actorId: row.actor_id, credentialId: row.credential_id, name: row.label, tier: row.tier };
  }

  /** The principal's credential as it stands now: still unrevoked, at the same tier. */
  recheck(principal: Principal): Principal {
    const row = this.metadata.read((db) =>
      db
        .query<{ revoked_at: string | null; tier: KeyTier; actor_id: string }, [string]>(
          'select revoked_at, tier, actor_id from credential where credential_id = ?',
        )
        .get(principal.credentialId),
    );
    if (row === null || row.revoked_at !== null || row.actor_id !== principal.actorId || row.tier !== principal.tier) {
      throw new OrkError('the request is not authenticated', ORK_UNAUTHENTICATED);
    }
    return principal;
  }

  /** Audit rows, oldest first. Non-secret by construction. */
  audit(): Array<Record<string, unknown>> {
    return this.metadata.read((db) =>
      db
        .query<Record<string, unknown>, []>(
          'select position, at, action, outcome, administrator, actor_id, credential_id, graph_id, error_code, detail from audit_event order by position',
        )
        .all()
        .map((row) => ({ ...row, position: Number(row.position) })),
    );
  }

  /** Recovery-needed and covered sequences by scope. */
  recoverySequences(): Record<string, { needed: number; covered: number }> {
    return this.metadata.read((db) =>
      Object.fromEntries(
        db
          .query<{ scope: string; needed: bigint | number; covered: bigint | number }, []>(
            'select scope, needed, covered from recovery_sequence order by scope',
          )
          .all()
          .map((r) => [r.scope, { needed: Number(r.needed), covered: Number(r.covered) }]),
      ),
    );
  }

  /**
   * What a recovery export may carry about access: principals, credential
   * records without any hash, and audit outcomes. A restored service gets no
   * usable key from these — they name credentials, they cannot authenticate.
   */
  recoveryRecords(): CredentialRecoveryRecords {
    return this.metadata.read((db) => ({
      principals: db
        .query<{ actor_id: string; label: string; created_at: string }, []>(
          'select actor_id, label, created_at from principal order by actor_id',
        )
        .all()
        .map((r) => ({ actorId: r.actor_id, label: r.label, createdAt: r.created_at })),
      credentials: db
        .query<CredentialRow, []>(`${CREDENTIAL_SELECT} order by c.credential_id`)
        .all()
        .map((row) => {
          const { name: _name, replacedBy: _replacedBy, ...rest } = toRecord(row);
          return rest;
        }),
      audit: db
        .query<Record<string, unknown>, []>(
          'select position, at, action, outcome, administrator, actor_id, credential_id, graph_id, error_code, detail from audit_event order by position',
        )
        .all()
        .map((row) => ({ ...row, position: Number(row.position) })),
    }));
  }
}
