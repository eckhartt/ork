import type { Database } from 'bun:sqlite';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { newUlid } from '@ork/core';
import { canonicalJson, NODE_ID_RE } from '@ork/core/remote';
import type { ProtectedDatabase } from '@ork/core/managed-state';
import { OrkError } from '@ork/core/types';
import {
  ORK_UNAUTHENTICATED,
  advanceRecoveryNeeded,
  recordAudit,
  type AdministratorIdentity,
  type KeyTier,
  type Principal,
} from './credentials.js';
import type { AuthorizationGate } from './gate.js';

/**
 * Ork's own OAuth connector state and rules (specification `01M44SZ5ZZ` §3;
 * ticket `01M44WQYCK`): manually registered public clients, request-bound
 * owner approval, Ork grants, single-use authorization codes and opaque
 * access/refresh tokens — over the protected OAuth database, which has its
 * own incarnation, sequence and witness (`@ork/core/managed-state`,
 * `OAUTH_KIND`). Nothing here is shared with ATC or with GitHub: no client,
 * token, database, scope or secret of theirs is read or reused.
 *
 * **Clients** are registered only by the service administrator over the
 * private IPC, with an exact list of redirect URIs. There is no dynamic
 * registration. A client is public (PKCE, no secret) and has a stable actor:
 * every grant it is ever given acts as that actor, as a rotated key keeps
 * its principal.
 *
 * **Authorization is request-bound owner approval.** A browser authorization
 * request that validates (client, exact redirect, S256 challenge, this
 * resource, `ork:read` with optional `ork:write`) becomes a *pending
 * request*, held in memory only — a restart invalidates every one — and
 * bound by an HMAC under a per-process key over request ID, client,
 * redirect, challenge, resource, scopes and expiry. The owner lists pending
 * requests and approves one exact request over the private IPC; the approval
 * code is returned only there, stored only as a hash, valid once and for
 * at most the request's remaining ten minutes. Entering it on that request's
 * login page creates an owner session bound to that request alone; the
 * consent choice (read, read/write when requested, or deny) is made under
 * that session. A wrong code, a code for another request, a replayed code,
 * a denial or an expiry refuses; five wrong codes cancel the request.
 *
 * **A grant is durable before anything can use it.** Consent writes the Ork
 * grant (client, actor, tier, scopes, issuer, resource) and the
 * authorization code in one protected transaction; tokens only ever name an
 * existing grant. Every request and every write's final committing
 * transition checks both the carrier (the access token: present, unrevoked,
 * unexpired, issued for this issuer and resource) and the grant (unrevoked,
 * client unrevoked, same tier and actor). Revoking a grant is one protected
 * transaction inside the authorization gate, so it is linearized against
 * every commit transition; its tokens are cleaned up afterwards, and that
 * cleanup is never what cuts access off.
 *
 * **Lifetimes.** Access tokens one hour; codes and pending approvals ten
 * minutes; refresh tokens thirty days from their issue, renewed by each
 * rotation. A refresh token is used once: presenting a rotated one is a
 * replay, refused, and revokes its whole token family at once — zero grace.
 * A code presented twice likewise revokes everything issued from it.
 *
 * **Secrets.** Tokens are `orkat1.<id>.<256 bits>` (access) and
 * `orkrt1.<id>.<256 bits>` (refresh), codes `orkac1.<256 bits>`; only their
 * SHA-256 is stored and compared in constant time. None is logged, listed,
 * audited or exported. Audit rows (`oauth_audit`, in the same transaction
 * as the change) name the administrator's checked OS identity, the client,
 * grant and actor — never a secret or request body. Administrative outcomes
 * are also mirrored into the service audit trail, which advances recovery
 * work, after the OAuth transaction commits.
 */

export const OAUTH_SCOPES = ['ork:read', 'ork:write'] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const APPROVAL_TTL_MS = 10 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Wrong approval codes a pending request tolerates before it is cancelled. */
export const APPROVAL_ATTEMPTS = 5;
/** Live pending requests held at once; more refuse until some expire or finish (no unbounded memory from unauthenticated requests). */
export const MAX_PENDING = 32;

const ACCESS_RE = /^orkat1\.([0-7][0-9A-HJKMNP-TV-Z]{25})\.([A-Za-z0-9_-]{43})$/;
const REFRESH_RE = /^orkrt1\.([0-7][0-9A-HJKMNP-TV-Z]{25})\.([A-Za-z0-9_-]{43})$/;
const CODE_RE = /^orkac1\.[A-Za-z0-9_-]{43}$/;
export const CLIENT_ID_RE = /^orkc-[0-9a-f]{32}$/;
export const REQUEST_ID_RE = /^req-[0-9a-f]{16}$/;
export const CLIENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;
const CHALLENGE_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const APPROVAL_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Refusal codes the administrator interface answers with. */
export const ORK_OAUTH_UNAVAILABLE = 'ORK_UNAVAILABLE';

const sha256hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const sameHash = (a: string, b: string): boolean => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

// ── configuration ────────────────────────────────────────────────────

/** The connector's validated issuer and resource. */
export interface OAuthConfig {
  /** The authorization server's issuer: an origin, no path. */
  readonly issuer: string;
  /** The protected MCP resource (the token audience): the issuer origin plus `/mcp`. */
  readonly resource: string;
  /**
   * True when the issuer is an external HTTPS origin — the only
   * configuration under which a hosted connector may be served. Derived
   * from the configuration, never declared.
   */
  readonly hosted: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Validate the issuer and resource. The issuer is an HTTPS origin (or, for
 * loopback development only, an `http://` loopback origin with a port) with
 * no path, query, fragment or credentials; the resource is that origin plus
 * `/mcp`, exactly.
 */
export function oauthConfig(input: { issuer: unknown; resource?: unknown }): OAuthConfig {
  const bad = (why: string): never => {
    throw new OrkError(`OAuth configuration: ${why}`, 'ORK_VALIDATION');
  };
  if (typeof input.issuer !== 'string') return bad('the issuer is required');
  let issuer: URL;
  try {
    issuer = new URL(input.issuer);
  } catch {
    return bad('the issuer is not a URL');
  }
  if (issuer.username !== '' || issuer.password !== '' || issuer.search !== '' || issuer.hash !== '') {
    bad('the issuer carries credentials, a query or a fragment');
  }
  if (issuer.pathname !== '/' || input.issuer.endsWith('/')) bad('the issuer is an origin without a path or trailing slash');
  const loopback = LOOPBACK_HOSTS.has(issuer.hostname);
  if (issuer.protocol !== 'https:' && !(issuer.protocol === 'http:' && loopback && issuer.port !== '')) {
    bad('the issuer must be https (http only for a loopback origin with a port)');
  }
  const origin = issuer.origin;
  const resource = input.resource === undefined ? `${origin}/mcp` : input.resource;
  if (resource !== `${origin}/mcp`) bad(`the resource must be exactly ${origin}/mcp`);
  return Object.freeze({ issuer: origin, resource: resource as string, hosted: issuer.protocol === 'https:' && !loopback });
}

// ── records ──────────────────────────────────────────────────────────

export interface OAuthClientRecord {
  clientId: string;
  actorId: string;
  name: string;
  redirectUris: string[];
  registeredAt: string;
  registeredBy: string;
  revokedAt: string | null;
}

export interface OAuthGrantRecord {
  grantId: string;
  clientId: string;
  clientName: string;
  actorId: string;
  tier: KeyTier;
  scopes: OAuthScope[];
  issuer: string;
  resource: string;
  requestId: string;
  approvedBy: string;
  grantedAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

/** What the owner sees of a pending request. No code, no challenge secret. */
export interface PendingView {
  requestId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scopes: OAuthScope[];
  createdAt: string;
  expiresAt: string;
  state: 'awaiting-approval' | 'approved' | 'signed-in';
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** An OAuth protocol error (RFC 6749 §5.2), with its HTTP status. */
export class OAuthProtocolError extends Error {
  constructor(
    readonly error: 'invalid_request' | 'invalid_client' | 'invalid_grant' | 'unauthorized_client' | 'unsupported_grant_type' | 'invalid_scope' | 'invalid_target' | 'access_denied' | 'server_error' | 'temporarily_unavailable',
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

interface PendingRequest {
  requestId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scopes: OAuthScope[];
  /** The client's opaque `state`, returned untouched; never logged. */
  state: string | null;
  createdAt: number;
  expiresAt: number;
  approval: { hash: string; expiresAt: number; approvedBy: string } | null;
  failures: number;
  session: { hash: string; csrf: string } | null;
  finished: boolean;
}

interface ClientRow {
  client_id: string;
  actor_id: string;
  label: string;
  redirect_uris: string;
  registered_at: string;
  registered_by: string;
  revoked_at: string | null;
}

interface GrantRow {
  grant_id: string;
  client_id: string;
  actor_id: string;
  tier: KeyTier;
  scopes: string;
  issuer: string;
  resource: string;
  request_id: string;
  approved_by: string;
  granted_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
  label: string;
  client_revoked_at: string | null;
}

interface TokenRow {
  token_id: string;
  kind: 'access' | 'refresh';
  token_hash: string;
  grant_id: string;
  family_id: string;
  issued_at: string;
  expires_at: string;
  rotated_at: string | null;
  revoked_at: string | null;
}

const GRANT_SELECT = `
  select g.grant_id, g.client_id, g.actor_id, g.tier, g.scopes, g.issuer, g.resource, g.request_id, g.approved_by,
         g.granted_at, g.revoked_at, g.revoked_reason, c.label, c.revoked_at as client_revoked_at
  from oauth_grant g join oauth_client c on c.client_id = g.client_id`;

const toClient = (row: ClientRow): OAuthClientRecord => ({
  clientId: row.client_id,
  actorId: row.actor_id,
  name: row.label,
  redirectUris: JSON.parse(row.redirect_uris) as string[],
  registeredAt: row.registered_at,
  registeredBy: row.registered_by,
  revokedAt: row.revoked_at,
});

const toGrant = (row: GrantRow): OAuthGrantRecord => ({
  grantId: row.grant_id,
  clientId: row.client_id,
  clientName: row.label,
  actorId: row.actor_id,
  tier: row.tier,
  scopes: JSON.parse(row.scopes) as OAuthScope[],
  issuer: row.issuer,
  resource: row.resource,
  requestId: row.request_id,
  approvedBy: row.approved_by,
  grantedAt: row.granted_at,
  revokedAt: row.revoked_at,
  revokedReason: row.revoked_reason,
});

/** Validate one registered redirect URI: absolute, https (or http on loopback), no fragment, no credentials. */
export function checkRedirectUri(value: unknown): string {
  const bad = (why: string): never => {
    throw new OrkError(`redirect URI ${why}`, 'ORK_VALIDATION');
  };
  if (typeof value !== 'string' || value.length > 2048) return bad('must be a URL of at most 2048 characters');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return bad('is not a URL');
  }
  if (url.hash !== '' || value.includes('#')) bad('must not carry a fragment');
  if (url.username !== '' || url.password !== '') bad('must not carry credentials');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    bad('must be https, or http on a loopback host');
  }
  return value;
}

/** Parse a requested scope string: `ork:read`, optionally with `ork:write`. Write requires read. */
export function parseScopes(value: string | null): OAuthScope[] | null {
  if (value === null) return null;
  const parts = value.split(' ');
  if (parts.some((p) => p === '')) return null;
  const set = new Set(parts);
  if (set.size !== parts.length) return null;
  if ([...set].some((p) => !(OAUTH_SCOPES as readonly string[]).includes(p))) return null;
  if (!set.has('ork:read')) return null;
  return OAUTH_SCOPES.filter((s) => set.has(s));
}

export const tierOfScopes = (scopes: readonly OAuthScope[]): KeyTier => (scopes.includes('ork:write') ? 'read-write' : 'read');
export const scopesOfTier = (tier: KeyTier): OAuthScope[] => (tier === 'read-write' ? ['ork:read', 'ork:write'] : ['ork:read']);

function approvalCode(): string {
  const bytes = randomBytes(20);
  let out = '';
  for (let i = 0; i < 20; i += 1) {
    out += APPROVAL_ALPHABET[bytes[i]! & 31];
    if (i % 5 === 4 && i < 19) out += '-';
  }
  return out;
}

/** An approval code as typed: case, spaces and hyphens do not matter. */
const normalizeApproval = (value: string): string => value.toUpperCase().replace(/[\s-]/g, '');

export interface OAuthStoreOptions {
  /** The protected OAuth database, or null when the OAuth state is absent or out of admission. */
  database: ProtectedDatabase | null;
  /** The service metadata, for the mirrored audit trail and its recovery obligation. */
  metadata: ProtectedDatabase;
  config: OAuthConfig;
  gate: AuthorizationGate;
  /** Milliseconds since the epoch; tests drive expiry with it, never with sleeps. */
  now?: () => number;
  /**
   * Test control: skip the token cleanup that follows a grant revocation,
   * standing in for a provider whose cleanup is delayed or lost. The cutoff
   * must not depend on it.
   */
  skipTokenCleanup?: boolean;
}

/** An OAuth carrier's principal: a client acting under one grant, through one access token. */
export interface OAuthPrincipal extends Principal {
  carrier: { kind: 'oauth'; tokenId: string };
}

export const isOAuthPrincipal = (p: Principal): p is OAuthPrincipal =>
  (p as Partial<OAuthPrincipal>).carrier?.kind === 'oauth';

/**
 * The OAuth connector's state and rules. Synchronous over the protected
 * database except where the authorization gate is entered (revocations).
 */
export class OAuthStore {
  private readonly pending = new Map<string, PendingRequest>();
  /** A per-process key: every pending request's binding dies with the process. */
  private readonly bindingKey = randomBytes(32);
  private readonly now: () => number;

  constructor(private readonly options: OAuthStoreOptions) {
    this.now = options.now ?? Date.now;
  }

  get config(): OAuthConfig {
    return this.options.config;
  }

  /** Whether the OAuth state admits credentials now. */
  get available(): boolean {
    return this.options.database !== null && this.options.database.admission.open;
  }

  private db(): ProtectedDatabase {
    const database = this.options.database;
    if (database === null) throw new OrkError('the OAuth state is not initialized or not admitted', ORK_OAUTH_UNAVAILABLE);
    if (!database.admission.open) throw new OrkError(`the OAuth state is in maintenance: ${database.admission.reason}`, ORK_OAUTH_UNAVAILABLE);
    return database;
  }

  private iso(ms: number = this.now()): string {
    return new Date(ms).toISOString();
  }

  private audit(
    db: Database,
    event: {
      action: string;
      outcome?: 'succeeded' | 'refused';
      administrator?: string | null;
      clientId?: string | null;
      grantId?: string | null;
      actorId?: string | null;
      errorCode?: string | null;
      detail?: Record<string, unknown>;
    },
  ): void {
    db.query(
      `insert into oauth_audit (at, action, outcome, administrator, client_id, grant_id, actor_id, error_code, detail)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      this.iso(),
      event.action,
      event.outcome ?? 'succeeded',
      event.administrator ?? null,
      event.clientId ?? null,
      event.grantId ?? null,
      event.actorId ?? null,
      event.errorCode ?? null,
      canonicalJson(event.detail ?? {}),
    );
  }

  /**
   * Mirror a non-secret administrative outcome into the service audit trail
   * and advance its recovery obligation (§11). The OAuth transaction has
   * already committed with its own audit row; a failure here is reported,
   * never hidden, and never undoes the OAuth change.
   */
  private mirror(event: Parameters<typeof recordAudit>[1]): boolean {
    try {
      this.options.metadata.transact((db) => {
        recordAudit(db, event);
        advanceRecoveryNeeded(db);
      });
      return true;
    } catch {
      return false;
    }
  }

  // ── administration (private IPC only) ──────────────────────────────

  registerClient(admin: AdministratorIdentity, input: { name: unknown; redirectUris: unknown }): OAuthClientRecord & { auditMirrored: boolean } {
    if (typeof input.name !== 'string' || !CLIENT_NAME_RE.test(input.name)) {
      throw new OrkError('a client name is 1–64 letters, digits, spaces, dots, hyphens or underscores', 'ORK_VALIDATION');
    }
    const name = input.name;
    if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0 || input.redirectUris.length > 8) {
      throw new OrkError('name 1–8 exact redirect URIs', 'ORK_VALIDATION');
    }
    const redirectUris = [...new Set(input.redirectUris.map(checkRedirectUri))];
    const record = this.db().transact((db) => {
      if (db.query('select 1 from oauth_client where label = ?').get(name) !== null) {
        throw new OrkError(`a client named ${name} exists or existed; choose another name`, 'ORK_OBJECT_CONFLICT');
      }
      const row: ClientRow = {
        client_id: `orkc-${randomBytes(16).toString('hex')}`,
        actor_id: newUlid(),
        label: name,
        redirect_uris: JSON.stringify(redirectUris),
        registered_at: this.iso(),
        registered_by: admin.label,
        revoked_at: null,
      };
      db.query(
        'insert into oauth_client (client_id, actor_id, label, redirect_uris, registered_at, registered_by) values (?, ?, ?, ?, ?, ?)',
      ).run(row.client_id, row.actor_id, row.label, row.redirect_uris, row.registered_at, row.registered_by);
      this.audit(db, {
        action: 'oauth.client.register',
        administrator: admin.label,
        clientId: row.client_id,
        actorId: row.actor_id,
        detail: { name, redirectUris: redirectUris.length },
      });
      return toClient(row);
    });
    const auditMirrored = this.mirror({
      action: 'oauth.client.register',
      outcome: 'succeeded',
      administrator: admin.label,
      actorId: record.actorId,
      detail: { clientId: record.clientId, name },
    });
    return { ...record, auditMirrored };
  }

  listClients(): OAuthClientRecord[] {
    return this.db().read((db) => db.query<ClientRow, []>('select * from oauth_client order by label').all().map(toClient));
  }

  private findClient(db: Database, ref: unknown): ClientRow {
    if (typeof ref !== 'string' || !(CLIENT_ID_RE.test(ref) || CLIENT_NAME_RE.test(ref))) {
      throw new OrkError('name a client by its client ID or name', 'ORK_VALIDATION');
    }
    const row = db.query<ClientRow, [string, string]>('select * from oauth_client where client_id = ? or label = ?').get(ref, ref);
    if (row === null) throw new OrkError(`no client ${ref}`, 'ORK_NOT_FOUND');
    return row;
  }

  /**
   * Revoke a client and every grant it holds, in the authorization gate: no
   * commit transition can pass its recheck after this. Pending requests for
   * the client are cancelled.
   */
  async revokeClient(admin: AdministratorIdentity, input: { client: unknown }): Promise<{ client: OAuthClientRecord; revokedGrants: string[]; auditMirrored: boolean }> {
    const result = await this.options.gate.revoke(
      'oauth-client-revoke',
      () =>
        this.db().transact((db) => {
          const row = this.findClient(db, input.client);
          if (row.revoked_at !== null) throw new OrkError(`client ${row.client_id} is already revoked`, 'ORK_OBJECT_CONFLICT');
          const at = this.iso();
          db.query('update oauth_client set revoked_at = ?, revoked_by = ? where client_id = ?').run(at, admin.label, row.client_id);
          const grants = db
            .query<{ grant_id: string }, [string]>('select grant_id from oauth_grant where client_id = ? and revoked_at is null')
            .all(row.client_id)
            .map((g) => g.grant_id);
          db.query("update oauth_grant set revoked_at = ?, revoked_reason = 'client-revoked' where client_id = ? and revoked_at is null").run(
            at,
            row.client_id,
          );
          this.audit(db, {
            action: 'oauth.client.revoke',
            administrator: admin.label,
            clientId: row.client_id,
            actorId: row.actor_id,
            detail: { grants: grants.length },
          });
          return { client: toClient({ ...row, revoked_at: at }), revokedGrants: grants };
        }),
      (r) => r.revokedGrants,
    );
    for (const p of [...this.pending.values()]) if (p.clientId === result.client.clientId) this.pending.delete(p.requestId);
    this.cleanupTokens(result.revokedGrants, 'client-revoked');
    const auditMirrored = this.mirror({
      action: 'oauth.client.revoke',
      outcome: 'succeeded',
      administrator: admin.label,
      actorId: result.client.actorId,
      detail: { clientId: result.client.clientId, grants: result.revokedGrants.length },
    });
    return { ...result, auditMirrored };
  }

  listGrants(): OAuthGrantRecord[] {
    return this.db().read((db) => db.query<GrantRow, []>(`${GRANT_SELECT} order by g.granted_at, g.grant_id`).all().map(toGrant));
  }

  /**
   * Revoke one Ork grant, in the authorization gate. This transaction is the
   * cutoff: from the moment it commits every token of the grant fails its
   * check at admission, at delivery and at the final committing transition,
   * whether or not the tokens themselves have been cleaned up yet. A write
   * that crossed its committing transition before it may finish, audited.
   */
  async revokeGrant(admin: AdministratorIdentity, input: { grant: unknown }): Promise<{ grant: OAuthGrantRecord; auditMirrored: boolean }> {
    if (typeof input.grant !== 'string' || !NODE_ID_RE.test(input.grant)) throw new OrkError('name a grant by its grant ID', 'ORK_VALIDATION');
    const grantId = input.grant;
    const grant = await this.options.gate.revoke(
      'oauth-grant-revoke',
      () =>
        this.db().transact((db) => {
          const row = db.query<GrantRow, [string]>(`${GRANT_SELECT} where g.grant_id = ?`).get(grantId);
          if (row === null) throw new OrkError(`no grant ${grantId}`, 'ORK_NOT_FOUND');
          if (row.revoked_at !== null) throw new OrkError(`grant ${grantId} is already revoked`, 'ORK_OBJECT_CONFLICT');
          const at = this.iso();
          db.query("update oauth_grant set revoked_at = ?, revoked_reason = 'revoked' where grant_id = ?").run(at, grantId);
          this.audit(db, {
            action: 'oauth.grant.revoke',
            administrator: admin.label,
            clientId: row.client_id,
            grantId,
            actorId: row.actor_id,
            detail: { tier: row.tier },
          });
          return toGrant({ ...row, revoked_at: at, revoked_reason: 'revoked' });
        }),
      (g) => [g.grantId],
    );
    this.cleanupTokens([grant.grantId], 'grant-revoked');
    const auditMirrored = this.mirror({
      action: 'oauth.grant.revoke',
      outcome: 'succeeded',
      administrator: admin.label,
      actorId: grant.actorId,
      credentialId: grant.grantId,
      detail: { clientId: grant.clientId, tier: grant.tier },
    });
    return { grant, auditMirrored };
  }

  /** Provider-side cleanup after a grant is revoked: its tokens marked revoked. Best effort; never the cutoff. */
  private cleanupTokens(grantIds: string[], reason: string): void {
    if (this.options.skipTokenCleanup === true || grantIds.length === 0) return;
    try {
      this.db().transact((db) => {
        const at = this.iso();
        for (const id of grantIds) {
          db.query('update oauth_token set revoked_at = ?, revoked_reason = ? where grant_id = ? and revoked_at is null').run(at, reason, id);
        }
      });
    } catch {
      // The grant is already revoked; its tokens fail every check regardless.
    }
  }

  /** Record a refused administrative command in the OAuth audit. Only reference-shaped values are recorded. */
  recordRefusal(admin: AdministratorIdentity, action: string, code: string, args: Record<string, unknown>): void {
    const ref = (v: unknown): string | null =>
      typeof v === 'string' && (CLIENT_ID_RE.test(v) || REQUEST_ID_RE.test(v) || NODE_ID_RE.test(v)) ? v : null;
    this.db().transact((db) =>
      this.audit(db, {
        action,
        outcome: 'refused',
        administrator: admin.label,
        errorCode: code,
        detail: { client: ref(args.client), grant: ref(args.grant), request: ref(args.request) },
      }),
    );
  }

  /** The OAuth audit, oldest first. Non-secret by construction. */
  auditTrail(): Array<Record<string, unknown>> {
    return this.db().read((db) =>
      db
        .query<Record<string, unknown>, []>('select * from oauth_audit order by position')
        .all()
        .map((row) => ({ ...row, position: Number(row.position) })),
    );
  }

  // ── pending requests and owner approval ─────────────────────────────

  private sweep(): void {
    const now = this.now();
    for (const [id, p] of this.pending) if (p.expiresAt <= now || p.finished) this.pending.delete(id);
  }

  private binding(p: PendingRequest): string {
    return createHmac('sha256', this.bindingKey)
      .update(canonicalJson([p.requestId, p.clientId, p.redirectUri, p.codeChallenge, p.resource, p.scopes, p.expiresAt]))
      .digest('base64url');
  }

  /** The handle a browser form carries: request ID and its binding. */
  handleOf(requestId: string): string {
    const p = this.pending.get(requestId);
    if (p === undefined) throw new OAuthProtocolError('invalid_request', 'no such pending request');
    return `${p.requestId}.${this.binding(p)}`;
  }

  /** Resolve a browser handle to its live pending request; any mismatch, expiry or restart refuses. */
  private fromHandle(handle: unknown): PendingRequest {
    const refuse = (): never => {
      throw new OAuthProtocolError('invalid_request', 'the authorization request is not pending (expired, finished, or from before a restart)');
    };
    if (typeof handle !== 'string') return refuse();
    const dot = handle.indexOf('.');
    const requestId = dot < 0 ? '' : handle.slice(0, dot);
    if (!REQUEST_ID_RE.test(requestId)) return refuse();
    const p = this.pending.get(requestId);
    if (p === undefined || p.finished || p.expiresAt <= this.now()) return refuse();
    const expected = Buffer.from(this.binding(p));
    const given = Buffer.from(handle.slice(dot + 1));
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return refuse();
    return p;
  }

  /**
   * Validate a browser authorization request (RFC 6749 §4.1.1, RFC 7636,
   * RFC 8707) and hold it pending. Errors that make the redirect untrusted
   * are `redirect: false` (shown, never redirected); the rest go back to the
   * validated redirect URI.
   */
  authorize(params: URLSearchParams):
    | { ok: true; pending: PendingView; handle: string }
    | { ok: false; redirect: false; error: string; description: string }
    | { ok: false; redirect: true; redirectUri: string; state: string | null; error: string; description: string } {
    this.sweep();
    for (const key of new Set(params.keys())) {
      if (params.getAll(key).length > 1) return { ok: false, redirect: false, error: 'invalid_request', description: `${key} is repeated` };
    }
    const clientId = params.get('client_id');
    const redirectUri = params.get('redirect_uri');
    if (clientId === null || !CLIENT_ID_RE.test(clientId)) return { ok: false, redirect: false, error: 'invalid_request', description: 'unknown client' };
    const client = this.db().read((db) => db.query<ClientRow, [string]>('select * from oauth_client where client_id = ?').get(clientId));
    if (client === null || client.revoked_at !== null) return { ok: false, redirect: false, error: 'invalid_request', description: 'unknown client' };
    const registered = JSON.parse(client.redirect_uris) as string[];
    if (redirectUri === null || !registered.includes(redirectUri)) {
      return { ok: false, redirect: false, error: 'invalid_request', description: 'the redirect URI is not registered for this client' };
    }
    const state = params.get('state');
    const back = (error: string, description: string) => ({ ok: false as const, redirect: true as const, redirectUri, state, error, description });
    if (params.get('response_type') !== 'code') return back('unsupported_response_type', 'only the authorization code flow is supported');
    if (params.get('code_challenge_method') !== 'S256') return back('invalid_request', 'PKCE with S256 is required');
    const challenge = params.get('code_challenge');
    if (challenge === null || !CHALLENGE_RE.test(challenge)) return back('invalid_request', 'PKCE with S256 is required');
    if (params.get('resource') !== this.config.resource) return back('invalid_target', 'the resource must be this connector\'s MCP resource');
    const scopes = parseScopes(params.get('scope'));
    if (scopes === null) return back('invalid_scope', 'request ork:read, optionally with ork:write');
    if (state !== null && state.length > 1024) return back('invalid_request', 'state is too long');
    if (this.pending.size >= MAX_PENDING) return back('temporarily_unavailable', 'too many authorization requests are pending');
    const now = this.now();
    const p: PendingRequest = {
      requestId: `req-${randomBytes(8).toString('hex')}`,
      clientId,
      clientName: client.label,
      redirectUri,
      codeChallenge: challenge,
      resource: this.config.resource,
      scopes,
      state,
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      approval: null,
      failures: 0,
      session: null,
      finished: false,
    };
    this.pending.set(p.requestId, p);
    return { ok: true, pending: this.view(p), handle: this.handleOf(p.requestId) };
  }

  private view(p: PendingRequest): PendingView {
    return {
      requestId: p.requestId,
      clientId: p.clientId,
      clientName: p.clientName,
      redirectUri: p.redirectUri,
      resource: p.resource,
      scopes: [...p.scopes],
      createdAt: this.iso(p.createdAt),
      expiresAt: this.iso(p.expiresAt),
      state: p.session !== null ? 'signed-in' : p.approval !== null ? 'approved' : 'awaiting-approval',
    };
  }

  /** The owner's list: every live pending request, with its client, full redirect, resource, scopes and expiry. */
  listPending(): PendingView[] {
    this.sweep();
    return [...this.pending.values()].sort((a, b) => a.createdAt - b.createdAt).map((p) => this.view(p));
  }

  private requirePending(request: unknown): PendingRequest {
    this.sweep();
    if (typeof request !== 'string' || !REQUEST_ID_RE.test(request)) throw new OrkError('name a pending request by its request ID', 'ORK_VALIDATION');
    const p = this.pending.get(request);
    if (p === undefined) throw new OrkError(`no pending request ${request} (expired, finished, or from before a restart)`, 'ORK_NOT_FOUND');
    return p;
  }

  /**
   * Approve one exact pending request: a single-use approval code for that
   * request alone, valid until the request expires (at most ten minutes).
   * Returned only here — to the private administrator output — and stored
   * only as a hash, in memory. Approving again replaces the earlier code.
   */
  approve(admin: AdministratorIdentity, input: { request: unknown }): { request: PendingView; approvalCode: string; expiresAt: string } {
    const p = this.requirePending(input.request);
    if (p.session !== null) throw new OrkError(`request ${p.requestId} is already signed in`, 'ORK_OBJECT_CONFLICT');
    const code = approvalCode();
    const expiresAt = Math.min(p.expiresAt, this.now() + APPROVAL_TTL_MS);
    p.approval = { hash: sha256hex(normalizeApproval(code)), expiresAt, approvedBy: admin.label };
    p.failures = 0;
    this.db().transact((db) =>
      this.audit(db, { action: 'oauth.request.approve', administrator: admin.label, clientId: p.clientId, detail: { request: p.requestId, scopes: p.scopes } }),
    );
    return { request: this.view(p), approvalCode: code, expiresAt: this.iso(expiresAt) };
  }

  /** Deny one pending request outright: it can no longer be signed in to or consented to. */
  deny(admin: AdministratorIdentity, input: { request: unknown }): { request: PendingView } {
    const p = this.requirePending(input.request);
    p.finished = true;
    this.pending.delete(p.requestId);
    this.db().transact((db) =>
      this.audit(db, { action: 'oauth.request.deny', administrator: admin.label, clientId: p.clientId, detail: { request: p.requestId } }),
    );
    return { request: this.view(p) };
  }

  /**
   * The owner enters the approval code on the request's login page. Only
   * the code issued for this exact request, unexpired and unused, signs in;
   * it is consumed by the first success. Returns the session secret for the
   * browser cookie and the consent form's CSRF token.
   */
  signIn(handle: unknown, code: unknown): { session: string; csrf: string; pending: PendingView } {
    const p = this.fromHandle(handle);
    const refuse = (why: string): never => {
      throw new OAuthProtocolError('access_denied', why, 403);
    };
    if (p.session !== null) return refuse('this request is already signed in');
    if (p.approval === null) return refuse('the owner has not approved this request');
    if (p.approval.expiresAt <= this.now()) {
      p.approval = null;
      return refuse('the approval code has expired');
    }
    const presented = typeof code === 'string' && code.length <= 64 ? sha256hex(normalizeApproval(code)) : '';
    if (!sameHash(presented, p.approval.hash)) {
      p.failures += 1;
      if (p.failures >= APPROVAL_ATTEMPTS) {
        p.finished = true;
        this.pending.delete(p.requestId);
      }
      return refuse('the approval code is not the one issued for this request');
    }
    const session = randomBytes(32).toString('base64url');
    const csrf = randomBytes(32).toString('base64url');
    p.session = { hash: sha256hex(session), csrf };
    // Single use: the code is gone the moment it signs in.
    p.approval = { ...p.approval, hash: '' };
    return { session, csrf, pending: this.view(p) };
  }

  /**
   * The consent decision, under the owner session bound to this request.
   * `deny` ends the request. `read` or `read-write` (only if requested)
   * writes the Ork grant and the single-use authorization code in one
   * protected transaction, then returns the redirect.
   */
  consent(
    handle: unknown,
    session: unknown,
    csrf: unknown,
    decision: unknown,
  ): { redirectUri: string; params: Record<string, string> } {
    const p = this.fromHandle(handle);
    const refuse = (why: string): never => {
      throw new OAuthProtocolError('access_denied', why, 403);
    };
    if (p.session === null) return refuse('sign in to this request first');
    if (typeof session !== 'string' || !sameHash(sha256hex(session), p.session.hash)) return refuse('this session is not signed in to this request');
    const csrfExpected = Buffer.from(p.session.csrf);
    const csrfGiven = Buffer.from(typeof csrf === 'string' ? csrf : '');
    if (csrfExpected.length !== csrfGiven.length || !timingSafeEqual(csrfExpected, csrfGiven)) return refuse('the consent form does not belong to this session');
    const base = { ...(p.state === null ? {} : { state: p.state }), iss: this.config.issuer };
    p.finished = true;
    this.pending.delete(p.requestId);
    if (decision === 'deny') {
      this.db().transact((db) => this.audit(db, { action: 'oauth.consent.deny', clientId: p.clientId, detail: { request: p.requestId } }));
      return { redirectUri: p.redirectUri, params: { error: 'access_denied', ...base } };
    }
    if (decision !== 'read' && decision !== 'read-write') return refuse('choose read, read/write or deny');
    if (decision === 'read-write' && !p.scopes.includes('ork:write')) return refuse('read/write was not requested');
    const tier: KeyTier = decision;
    const code = `orkac1.${randomBytes(32).toString('base64url')}`;
    const approvedBy = p.approval?.approvedBy ?? 'owner';
    this.db().transact((db) => {
      const client = db.query<ClientRow, [string]>('select * from oauth_client where client_id = ?').get(p.clientId);
      if (client === null || client.revoked_at !== null) throw new OAuthProtocolError('access_denied', 'the client was revoked', 403);
      const grantId = newUlid();
      const at = this.iso();
      db.query(
        `insert into oauth_grant (grant_id, client_id, actor_id, tier, scopes, issuer, resource, request_id, approved_by, granted_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(grantId, p.clientId, client.actor_id, tier, JSON.stringify(scopesOfTier(tier)), this.config.issuer, this.config.resource, p.requestId, approvedBy, at);
      db.query(
        `insert into oauth_code (code_hash, grant_id, client_id, redirect_uri, code_challenge, issued_at, expires_at)
         values (?, ?, ?, ?, ?, ?, ?)`,
      ).run(sha256hex(code), grantId, p.clientId, p.redirectUri, p.codeChallenge, at, this.iso(this.now() + CODE_TTL_MS));
      this.audit(db, {
        action: 'oauth.grant.create',
        administrator: approvedBy,
        clientId: p.clientId,
        grantId,
        actorId: client.actor_id,
        detail: {
          request: p.requestId,
          tier,
          scope: 'all current and future registered repositories; no administration or execution',
        },
      });
    });
    return { redirectUri: p.redirectUri, params: { code, ...base } };
  }

  // ── the token endpoint ───────────────────────────────────────────────

  private issuePair(db: Database, grantId: string, familyId: string, scopes: OAuthScope[]): TokenResponse {
    const now = this.now();
    const accessId = newUlid();
    const refreshId = newUlid();
    const access = `orkat1.${accessId}.${randomBytes(32).toString('base64url')}`;
    const refresh = `orkrt1.${refreshId}.${randomBytes(32).toString('base64url')}`;
    const insert = db.query(
      'insert into oauth_token (token_id, kind, token_hash, grant_id, family_id, issued_at, expires_at) values (?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run(accessId, 'access', sha256hex(access), grantId, familyId, this.iso(now), this.iso(now + ACCESS_TOKEN_TTL_MS));
    insert.run(refreshId, 'refresh', sha256hex(refresh), grantId, familyId, this.iso(now), this.iso(now + REFRESH_TOKEN_TTL_MS));
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  private liveGrant(db: Database, grantId: string): GrantRow | null {
    const grant = db.query<GrantRow, [string]>(`${GRANT_SELECT} where g.grant_id = ?`).get(grantId);
    if (grant === null || grant.revoked_at !== null || grant.client_revoked_at !== null) return null;
    if (grant.issuer !== this.config.issuer || grant.resource !== this.config.resource) return null;
    return grant;
  }

  /**
   * The token endpoint (RFC 6749 §4.1.3, §6; RFC 7636 §4.6; RFC 8707).
   * Public clients only: `client_id` in the body, no secret. A revocation
   * this causes (a replayed code or refresh token) enters the authorization
   * gate before it is answered.
   */
  async token(form: URLSearchParams): Promise<TokenResponse> {
    for (const key of new Set(form.keys())) {
      if (form.getAll(key).length > 1) throw new OAuthProtocolError('invalid_request', `${key} is repeated`);
    }
    const clientId = form.get('client_id');
    if (clientId === null || !CLIENT_ID_RE.test(clientId)) throw new OAuthProtocolError('invalid_client', 'unknown client', 401);
    const resource = form.get('resource');
    if (resource !== null && resource !== this.config.resource) throw new OAuthProtocolError('invalid_target', 'the resource is not this connector\'s MCP resource');
    const grantType = form.get('grant_type');
    if (grantType === 'authorization_code') return this.exchangeCode(form, clientId);
    if (grantType === 'refresh_token') return this.refresh(form, clientId);
    throw new OAuthProtocolError('unsupported_grant_type', 'authorization_code and refresh_token only');
  }

  private clientOk(db: Database, clientId: string): ClientRow {
    const client = db.query<ClientRow, [string]>('select * from oauth_client where client_id = ?').get(clientId);
    if (client === null || client.revoked_at !== null) throw new OAuthProtocolError('invalid_client', 'unknown client', 401);
    return client;
  }

  private async exchangeCode(form: URLSearchParams, clientId: string): Promise<TokenResponse> {
    const code = form.get('code');
    const verifier = form.get('code_verifier');
    const redirectUri = form.get('redirect_uri');
    if (code === null || !CODE_RE.test(code)) throw new OAuthProtocolError('invalid_grant', 'the authorization code is not valid');
    if (verifier === null || !VERIFIER_RE.test(verifier)) throw new OAuthProtocolError('invalid_grant', 'the PKCE verifier is missing or malformed');
    const codeHash = sha256hex(code);
    // The code is consumed by its first presentation, whatever the outcome;
    // a second presentation is a replay and revokes what it issued.
    const outcome = this.db().transact((db) => {
      this.clientOk(db, clientId);
      const row = db
        .query<
          { grant_id: string; client_id: string; redirect_uri: string; code_challenge: string; expires_at: string; consumed_at: string | null },
          [string]
        >('select grant_id, client_id, redirect_uri, code_challenge, expires_at, consumed_at from oauth_code where code_hash = ?')
        .get(codeHash);
      if (row === null) return { kind: 'error', error: 'the authorization code is not valid' } as const;
      if (row.consumed_at !== null) {
        this.audit(db, { action: 'oauth.code.replay', outcome: 'refused', clientId, grantId: row.grant_id, errorCode: 'invalid_grant' });
        return { kind: 'replay', family: `code:${codeHash.slice(0, 32)}` } as const;
      }
      db.query('update oauth_code set consumed_at = ? where code_hash = ?').run(this.iso(), codeHash);
      if (Date.parse(row.expires_at) <= this.now()) return { kind: 'error', error: 'the authorization code has expired' } as const;
      if (row.client_id !== clientId) return { kind: 'error', error: 'the authorization code was issued to another client' } as const;
      if (redirectUri !== row.redirect_uri) return { kind: 'error', error: 'the redirect URI does not match the authorization request' } as const;
      const computed = createHash('sha256').update(verifier, 'ascii').digest('base64url');
      if (computed !== row.code_challenge) return { kind: 'error', error: 'the PKCE verifier does not match' } as const;
      const grant = this.liveGrant(db, row.grant_id);
      if (grant === null) return { kind: 'error', error: 'the grant is no longer current' } as const;
      const scopes = JSON.parse(grant.scopes) as OAuthScope[];
      const tokens = this.issuePair(db, grant.grant_id, `code:${codeHash.slice(0, 32)}`, scopes);
      this.audit(db, { action: 'oauth.code.exchange', clientId, grantId: grant.grant_id, actorId: grant.actor_id });
      return { kind: 'tokens', tokens } as const;
    });
    if (outcome.kind === 'tokens') return outcome.tokens;
    if (outcome.kind === 'replay') {
      await this.revokeFamily(outcome.family, 'code-replay');
      throw new OAuthProtocolError('invalid_grant', 'the authorization code was already used');
    }
    throw new OAuthProtocolError('invalid_grant', outcome.error);
  }

  private async refresh(form: URLSearchParams, clientId: string): Promise<TokenResponse> {
    const presented = form.get('refresh_token');
    const match = presented === null ? null : REFRESH_RE.exec(presented);
    if (match === null) throw new OAuthProtocolError('invalid_grant', 'the refresh token is not valid');
    const tokenId = match[1]!;
    const scope = form.get('scope');
    const outcome = this.db().transact((db) => {
      this.clientOk(db, clientId);
      const row = db.query<TokenRow, [string]>("select * from oauth_token where token_id = ? and kind = 'refresh'").get(tokenId);
      if (row === null || !sameHash(sha256hex(presented!), row.token_hash)) return { kind: 'error', error: 'the refresh token is not valid' } as const;
      if (row.rotated_at !== null) {
        // Zero grace: a rotated refresh token presented again is a replay.
        this.audit(db, { action: 'oauth.refresh.replay', outcome: 'refused', clientId, grantId: row.grant_id, errorCode: 'invalid_grant' });
        return { kind: 'replay', family: row.family_id } as const;
      }
      if (row.revoked_at !== null) return { kind: 'error', error: 'the refresh token is revoked' } as const;
      if (Date.parse(row.expires_at) <= this.now()) return { kind: 'error', error: 'the refresh token has expired' } as const;
      const grant = this.liveGrant(db, row.grant_id);
      if (grant === null || grant.client_id !== clientId) return { kind: 'error', error: 'the grant is no longer current' } as const;
      const scopes = JSON.parse(grant.scopes) as OAuthScope[];
      if (scope !== null && scope !== scopes.join(' ')) {
        return { kind: 'scope', error: 'a refresh keeps the grant\'s scope; new scope needs a new approved grant' } as const;
      }
      db.query('update oauth_token set rotated_at = ? where token_id = ?').run(this.iso(), tokenId);
      return { kind: 'tokens', tokens: this.issuePair(db, grant.grant_id, row.family_id, scopes) } as const;
    });
    if (outcome.kind === 'tokens') return outcome.tokens;
    if (outcome.kind === 'replay') {
      await this.revokeFamily(outcome.family, 'refresh-replay');
      throw new OAuthProtocolError('invalid_grant', 'the refresh token was already used');
    }
    throw new OAuthProtocolError(outcome.kind === 'scope' ? 'invalid_scope' : 'invalid_grant', outcome.error);
  }

  /** Revoke every token of a family, in the authorization gate (a replay's consequence). */
  private async revokeFamily(familyId: string, reason: string): Promise<void> {
    await this.options.gate.revoke(
      `oauth-${reason}`,
      () =>
        this.db().transact((db) => {
          const at = this.iso();
          const ids = db
            .query<{ token_id: string }, [string]>('select token_id from oauth_token where family_id = ? and revoked_at is null')
            .all(familyId)
            .map((r) => r.token_id);
          db.query('update oauth_token set revoked_at = ?, revoked_reason = ? where family_id = ? and revoked_at is null').run(at, reason, familyId);
          return ids;
        }),
      () => [],
    );
  }

  // ── the carrier ─────────────────────────────────────────────────────

  private checkCarrier(db: Database, tokenId: string, hash: string | null): OAuthPrincipal {
    const refuse = (): never => {
      throw new OrkError('the request is not authenticated', ORK_UNAUTHENTICATED);
    };
    const row = db.query<TokenRow, [string]>("select * from oauth_token where token_id = ? and kind = 'access'").get(tokenId);
    if (row === null) return refuse();
    if (hash !== null && !sameHash(hash, row.token_hash)) return refuse();
    if (row.revoked_at !== null || Date.parse(row.expires_at) <= this.now()) return refuse();
    const grant = this.liveGrant(db, row.grant_id);
    if (grant === null) return refuse();
    return {
      actorId: grant.actor_id,
      credentialId: grant.grant_id,
      name: grant.label,
      tier: grant.tier,
      carrier: { kind: 'oauth', tokenId },
    };
  }

  /**
   * Authenticate a bearer access token: ours, unrevoked, unexpired, for this
   * issuer and resource, under a current grant. Every failure is the same
   * refusal. A closed OAuth state refuses everything (`ORK_UNAVAILABLE`).
   */
  authenticate(bearer: unknown): OAuthPrincipal {
    const refuse = (): never => {
      throw new OrkError('the request is not authenticated', ORK_UNAUTHENTICATED);
    };
    if (typeof bearer !== 'string') return refuse();
    const match = ACCESS_RE.exec(bearer);
    if (match === null) return refuse();
    const hash = sha256hex(bearer);
    return this.db().read((db) => this.checkCarrier(db, match[1]!, hash));
  }

  /**
   * The principal's carrier and grant as they stand now: the same access
   * token still valid, the same grant current at the same tier for the same
   * actor. Run at every recheck — delivery, and inside the gate at a write's
   * committing transition.
   */
  recheck(principal: OAuthPrincipal): OAuthPrincipal {
    const now = this.db().read((db) => this.checkCarrier(db, principal.carrier.tokenId, null));
    if (now.credentialId !== principal.credentialId || now.actorId !== principal.actorId || now.tier !== principal.tier) {
      throw new OrkError('the request is not authenticated', ORK_UNAUTHENTICATED);
    }
    return principal;
  }
}
