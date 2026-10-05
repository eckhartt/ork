import type { Database } from 'bun:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { oauthProvider, verifyOAuthQueryParams } from '@better-auth/oauth-provider';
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
import { protectedProviderAdapter, type ProviderRow } from './providerStore.js';

/**
 * Ork's OAuth connector (specification `01M44SZ5ZZ` §3; ticket
 * `01M44WQYCK`): the pinned `better-auth` 1.7.7 OAuth 2.1 provider
 * (`@better-auth/oauth-provider` 1.7.7) — the library family of the approved
 * ATC delivery pattern — over the protected OAuth state, with Ork's
 * request-bound owner approval, Ork grants and the Ork cutoff around it.
 * Nothing is shared with ATC or with GitHub: no client, token, database,
 * scope or secret of theirs is read or reused.
 *
 * **What the provider does.** The authorization-code flow and its request
 * validation (registered client, exact redirect, S256 PKCE, RFC 8707
 * resource bound to each client, scopes), the signed authorization request
 * it hands the login and consent pages, consent records, single-use
 * authorization codes, opaque access tokens, refresh rotation with
 * `refreshTokenReuseInterval: 0` (a rotated refresh token presented again
 * is a replay: refused, and its family revoked), and a replayed code's
 * revocation of what it issued. Lifetimes: access one hour, codes and
 * signed requests ten minutes, refresh tokens thirty days from their issue
 * (so from each rotation). Dynamic and unauthenticated client registration
 * stay off, the JWT plugin is disabled (tokens are opaque), and codes and
 * tokens are stored only as SHA-256 hashes (`storeTokens.hash`). Its storage
 * is the protected OAuth database (`providerStore.ts`): each provider write
 * is one witness-protected transaction.
 *
 * **What Ork adds.**
 *
 * - *Manual clients.* Clients are registered only by the administrator over
 *   the private IPC, through the provider's server-only administrative
 *   registration, as public PKCE clients with exact redirect URIs; each gets
 *   a stable Ork actor, written in the same protected transaction.
 * - *Owner approval of one exact request.* The provider sends the browser to
 *   Ork's login page with its signed authorization request. That request —
 *   identified by its signature — becomes a pending request, held in memory
 *   only. The provider's signing secret is random per process, so a restart
 *   invalidates every pending request and every signed request. The owner
 *   lists pending requests and approves one over the private IPC; the
 *   approval code is returned only there, held only as a hash, single use,
 *   and valid only until that request expires (ten minutes). Entering it
 *   signs the browser in to that request alone; five wrong codes cancel it.
 * - *Consent and the Ork grant.* The owner chooses read, read/write (only if
 *   requested; write includes read) or deny. Consent is passed to the
 *   provider under a provider session bound to that request; the provider's
 *   consent row carries the new Ork grant's ID as its reference, and the Ork
 *   grant — client, actor, tier, scopes, issuer, resource, request — is
 *   written in the very protected transaction that writes the consent, before
 *   any code exists. Every token the provider issues for it carries that
 *   reference.
 * - *The carrier and the cutoff.* A bearer access token admits a request only
 *   if its stored hash names an unexpired provider token for this resource,
 *   from an unrevoked client, under a current Ork grant for this issuer and
 *   resource. That check runs at admission, at every delivery and inside the
 *   authorization gate at a write's committing transition. Revoking a grant
 *   or client is one protected transaction in the gate; the provider's tokens
 *   are deleted afterwards, and the cutoff never depends on that cleanup.
 *
 * **Secrets.** Approval codes, authorization codes, tokens and session
 * values are never stored, logged, listed or exported in the clear. Audit
 * rows (`oauth_audit`, in the same transaction as the change) name the
 * administrator's checked OS identity, client, grant and actor; outcomes are
 * mirrored into the service audit trail with its recovery obligation.
 */

/** The scopes Ork offers. Write includes read. */
export const OAUTH_SCOPES = ['ork:read', 'ork:write'] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];
/** The protocol scope a client requests to receive refresh tokens. */
export const OFFLINE_ACCESS = 'offline_access';
/** Every scope the provider accepts. */
export const PROVIDER_SCOPES = [...OAUTH_SCOPES, OFFLINE_ACCESS] as const;

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const APPROVAL_TTL_MS = 10 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Wrong approval codes a pending request tolerates before it is cancelled. */
export const APPROVAL_ATTEMPTS = 5;
/** Live pending requests held at once; more refuse until some expire or finish. */
export const MAX_PENDING = 32;
/** Live pending requests one client may hold, so one public client ID cannot fill every slot. */
export const MAX_PENDING_PER_CLIENT = 4;

export const CLIENT_ID_RE = /^orkc-[0-9a-f]{32}$/;
export const REQUEST_ID_RE = /^req-[0-9a-f]{16}$/;
export const CLIENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;
const CHALLENGE_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const APPROVAL_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const INTERNAL_HEADER = 'x-ork-internal';

/** The hash the provider stores codes and tokens under, and the carrier looks them up by. */
export const tokenHash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

const sameHash = (a: string, b: string): boolean => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

const sameText = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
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

/** What the owner sees of a pending request. No code, no challenge, no client state. */
export interface PendingView {
  requestId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  state: 'awaiting-approval' | 'approved' | 'signed-in';
}

/** An OAuth protocol refusal Ork raises before or around the provider (RFC 6749 §4.1.2.1 / §5.2). */
export class OAuthProtocolError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

interface PendingRequest {
  requestId: string;
  /** The provider's signed authorization request, as the login page received it. */
  signed: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  createdAt: number;
  expiresAt: number;
  approval: { hash: string; expiresAt: number; approvedBy: string } | null;
  failures: number;
  /** The owner's browser session for this request alone, and the provider session behind it. */
  session: { hash: string; csrf: string; providerSessionId: string } | null;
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
  session_id: string;
  approved_by: string;
  granted_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
  label: string;
  client_revoked_at: string | null;
}

const GRANT_SELECT = `
  select g.grant_id, g.client_id, g.actor_id, g.tier, g.scopes, g.issuer, g.resource, g.request_id, g.session_id, g.approved_by,
         g.granted_at, g.revoked_at, g.revoked_reason, c.label, c.revoked_at as client_revoked_at
  from ork_grant g join ork_client c on c.client_id = g.client_id`;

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

/**
 * Parse a requested scope string: `ork:read`, optionally `ork:write`, and
 * optionally `offline_access` for refresh tokens. Write requires read; any
 * other scope refuses.
 */
export function parseScopes(value: string | null): string[] | null {
  if (value === null) return null;
  const parts = value.split(' ');
  if (parts.some((p) => p === '')) return null;
  const set = new Set(parts);
  if (set.size !== parts.length) return null;
  if ([...set].some((p) => !(PROVIDER_SCOPES as readonly string[]).includes(p))) return null;
  if (!set.has('ork:read')) return null;
  return PROVIDER_SCOPES.filter((s) => set.has(s));
}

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

const requestIdOf = (signed: URLSearchParams): string => `req-${createHash('sha256').update(signed.get('sig') ?? '').digest('hex').slice(0, 16)}`;

export interface OAuthStoreOptions {
  /** The protected OAuth database, or null when the OAuth state is absent or out of admission. */
  database: ProtectedDatabase | null;
  /** The service metadata, for the mirrored audit trail and its recovery obligation. */
  metadata: ProtectedDatabase;
  config: OAuthConfig;
  gate: AuthorizationGate;
  /**
   * Test control: skip the provider token cleanup that follows a grant or
   * client revocation, standing in for a cleanup that is delayed or lost.
   * The cutoff must not depend on it.
   */
  skipTokenCleanup?: boolean;
}

/** An OAuth carrier's principal: a client acting under one Ork grant, through one provider access token. */
export interface OAuthPrincipal extends Principal {
  carrier: { kind: 'oauth'; tokenId: string };
}

export const isOAuthPrincipal = (p: Principal): p is OAuthPrincipal => (p as Partial<OAuthPrincipal>).carrier?.kind === 'oauth';

/** What consent stashed for the provider's consent write: the grant it becomes. */
interface GrantStash {
  grantId: string;
  requestId: string;
  approvedBy: string;
  tier: KeyTier;
}

interface ClientStash {
  actorId: string;
  label: string;
  redirectUris: string[];
  registeredBy: string;
}

const OWNER_EMAIL = 'owner@ork.invalid';
const ADMIN_SESSION_ID = 'ork-administrator';

/** The parts of the provider instance Ork uses. */
interface Provider {
  handler(request: Request): Promise<Response>;
  api: { adminCreateOAuthClient(input: { headers: Headers; body: Record<string, unknown> }): Promise<{ client_id: string }> };
  $context: Promise<{
    internalAdapter: {
      findUserByEmail(email: string): Promise<{ user: Record<string, unknown> } | null>;
      createUser(user: Record<string, unknown>): Promise<Record<string, unknown>>;
      createSession(userId: string): Promise<Record<string, unknown>>;
    };
    adapter: { deleteMany(input: { model: string; where: Array<Record<string, unknown>> }): Promise<number> };
  }>;
}

function buildProvider(store: OAuthStore, config: OAuthConfig, secret: string, database: () => ProtectedDatabase | null): Provider {
  const loginPage = `${config.issuer}/oauth/login`;
  const instance = betterAuth({
    appName: 'Ork',
    baseURL: config.issuer,
    basePath: '/',
    secret,
    database: protectedProviderAdapter(database, { onCreate: (db, model, row) => store.onProviderCreate(db, model, row) }),
    telemetry: { enabled: false },
    logger: { disabled: true },
    // The connector rate-limits and bounds its own routes; the provider's
    // limiter keys on client IP, which behind the loopback tunnel is one value.
    rateLimit: { enabled: false },
    emailAndPassword: { enabled: false },
    session: { expiresIn: CODE_TTL_MS / 1000, updateAge: CODE_TTL_MS / 1000, cookieCache: { enabled: false } },
    trustedOrigins: [config.issuer],
    plugins: [
      oauthProvider({
        loginPage,
        consentPage: `${config.issuer}/oauth/consent`,
        scopes: [...PROVIDER_SCOPES],
        grantTypes: ['authorization_code', 'refresh_token'],
        accessTokenExpiresIn: ACCESS_TOKEN_TTL_MS / 1000,
        codeExpiresIn: CODE_TTL_MS / 1000,
        refreshTokenExpiresIn: REFRESH_TOKEN_TTL_MS / 1000,
        refreshTokenReuseInterval: 0,
        allowDynamicClientRegistration: false,
        allowUnauthenticatedClientRegistration: false,
        allowPublicClientPrelogin: false,
        disableJwtPlugin: true,
        storeClientSecret: 'encrypted',
        storeTokens: { hash: (token: string) => tokenHash(token) },
        generateClientId: () => `orkc-${randomBytes(16).toString('hex')}`,
        generateOpaqueAccessToken: () => randomBytes(32).toString('base64url'),
        generateRefreshToken: () => randomBytes(32).toString('base64url'),
        // Exact registered redirects only: no loopback port leeway.
        validateRedirectUri: (uri: string, registered: readonly string[]) => registered.includes(uri),
        resources: [{ identifier: config.resource, name: 'Ork graph' }],
        clientRegistrationDefaultResources: [config.resource],
        enforcePerClientResources: true,
        clientReference: () => 'ork',
        postLogin: {
          page: loginPage,
          shouldRedirect: () => false,
          // Each authorization is its own consent and its own Ork grant.
          consentReferenceId: ({ session }: { session: { id: string } }) => {
            const stash = store.grantStashFor(session.id);
            if (stash === undefined) throw new APIError('FORBIDDEN', { error: 'access_denied', error_description: 'no owner-approved request' });
            return stash.grantId;
          },
        },
      } as never),
      {
        id: 'ork-owner-approval',
        hooks: {
          before: [
            {
              // Only Ork itself, in this process, calls these: the connector never forwards them.
              matcher: (ctx: { path?: string }) => ctx.path === '/oauth2/consent' || ctx.path === '/admin/oauth2/create-client',
              handler: async (ctx: { headers?: Headers; path?: string; context: { session: unknown } }) => {
                const presented = ctx.headers?.get(INTERNAL_HEADER) ?? '';
                const session = store.internalSession(ctx.path ?? '', presented);
                if (session === null) throw new APIError('FORBIDDEN', { error: 'access_denied', error_description: 'not reachable from outside' });
                ctx.context.session = session;
              },
            },
          ],
        },
      } as never,
    ],
  });
  // The provider initializes (and seeds its resource record) at once; a failure there is the OAuth
  // state's to report on first use, never an unhandled rejection.
  (instance.$context as Promise<unknown>).catch(() => undefined);
  return instance as unknown as Provider;
}

/**
 * The OAuth connector's state, rules and provider. Synchronous over the
 * protected database where Ork's own records change; the provider's
 * operations are asynchronous and each of its writes is one protected
 * transaction.
 */
export class OAuthStore {
  private readonly pending = new Map<string, PendingRequest>();
  /** The provider's signing secret and the in-process key for Ork's own calls: per process, never stored. */
  private readonly secret = randomBytes(32).toString('hex');
  private readonly internalKey = randomBytes(32).toString('base64url');
  private readonly grantStash = new Map<string, GrantStash>();
  private readonly clientStash = new Map<string, ClientStash>();
  private readonly providerSessions = new Map<string, { session: Record<string, unknown>; user: Record<string, unknown> }>();
  private owner: Record<string, unknown> | null = null;
  private readonly built: Provider | null;

  constructor(private readonly options: OAuthStoreOptions) {
    // Built only over an admitted OAuth state; otherwise nothing OAuth is served this run.
    this.built = this.openDatabase() === null ? null : buildProvider(this, options.config, this.secret, () => this.openDatabase());
  }

  /** The pinned provider over this OAuth state. */
  get provider(): Provider {
    if (this.built === null) throw new OrkError('the OAuth state is not initialized or not admitted', 'ORK_UNAVAILABLE');
    return this.built;
  }

  get config(): OAuthConfig {
    return this.options.config;
  }

  /** Whether the OAuth state admits credentials now. */
  get available(): boolean {
    return this.openDatabase() !== null;
  }

  private openDatabase(): ProtectedDatabase | null {
    const database = this.options.database;
    return database !== null && database.admission.open ? database : null;
  }

  private db(): ProtectedDatabase {
    const database = this.options.database;
    if (database === null) throw new OrkError('the OAuth state is not initialized or not admitted', 'ORK_UNAVAILABLE');
    if (!database.admission.open) throw new OrkError(`the OAuth state is in maintenance: ${database.admission.reason}`, 'ORK_UNAVAILABLE');
    return database;
  }

  private iso(ms: number = Date.now()): string {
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
   * The audit outbox: copy every OAuth audit row not yet in the service
   * audit trail into it, advancing the service's recovery obligation (§11),
   * then advance the OAuth state's watermark. Idempotent: each copied row
   * names its source (`oauthAudit`: OAuth incarnation and position), and a
   * row already in the trail is never copied twice — so a crash between the
   * two transactions, or a copy that failed, is completed exactly once by the
   * next pass. Runs at start and after every OAuth change; a failure is
   * reported (false) and retried by the next pass, never hidden, and never
   * undoes the OAuth change itself, whose own audit row already committed
   * with it.
   */
  reconcileAuditMirror(): boolean {
    const oauth = this.openDatabase();
    if (oauth === null) return false;
    try {
      const incarnation = oauth.expected.incarnation;
      const { watermark, rows } = oauth.read((db) => {
        const mark = Number(db.query<{ m: bigint | number }, []>('select mirrored_position as m from oauth_identity where singleton = 1').get()?.m ?? 0);
        return {
          watermark: mark,
          rows: db.query<Record<string, unknown>, [number]>('select * from oauth_audit where position > ? order by position').all(mark),
        };
      });
      if (rows.length === 0) return true;
      this.options.metadata.transact((db) => {
        for (const row of rows) {
          const key = `${incarnation}:${Number(row.position)}`;
          if (db.query("select 1 from audit_event where json_extract(detail, '$.oauthAudit') = ?").get(key) !== null) continue;
          let detail: Record<string, unknown> = {};
          try {
            detail = JSON.parse(String(row.detail)) as Record<string, unknown>;
          } catch {
            detail = {};
          }
          recordAudit(db, {
            action: String(row.action),
            outcome: row.outcome === 'refused' ? 'refused' : 'succeeded',
            administrator: (row.administrator as string | null) ?? null,
            actorId: (row.actor_id as string | null) ?? null,
            credentialId: (row.grant_id as string | null) ?? null,
            errorCode: (row.error_code as string | null) ?? null,
            detail: { ...detail, clientId: row.client_id ?? null, oauthAudit: key },
          });
        }
        advanceRecoveryNeeded(db);
      });
      const last = Number(rows.at(-1)!.position);
      oauth.transact((db) => {
        db.query('update oauth_identity set mirrored_position = ? where singleton = 1 and mirrored_position = ?').run(last, watermark);
      });
      return true;
    } catch {
      return false;
    }
  }

  // ── the provider's seams ────────────────────────────────────────────

  /** Called by the provider store inside the protected transaction that creates a provider row. */
  onProviderCreate(db: Database, model: string, row: ProviderRow): void {
    if (model === 'oauthAccessToken' || model === 'oauthRefreshToken') {
      this.requireLiveGrant(db, row);
    } else if (model === 'oauthClient') {
      const stash = this.clientStash.get(String(row.name));
      if (stash === undefined) throw new OrkError('a client is registered only by the administrator', 'ORK_SCOPE_DENIED');
      db.query(
        'insert into ork_client (client_id, actor_id, label, redirect_uris, registered_at, registered_by) values (?, ?, ?, ?, ?, ?)',
      ).run(String(row.clientId), stash.actorId, stash.label, JSON.stringify(stash.redirectUris), this.iso(), stash.registeredBy);
      this.audit(db, {
        action: 'oauth.client.register',
        administrator: stash.registeredBy,
        clientId: String(row.clientId),
        actorId: stash.actorId,
        detail: { name: stash.label, redirectUris: stash.redirectUris.length },
      });
    } else if (model === 'oauthConsent') {
      const entry = [...this.grantStash.entries()].find(([, g]) => g.grantId === row.referenceId);
      if (entry === undefined) throw new OrkError('consent is given only under an owner-approved request', 'ORK_SCOPE_DENIED');
      const [sessionId, stash] = entry;
      const client = db.query<ClientRow, [string]>('select * from ork_client where client_id = ?').get(String(row.clientId));
      if (client === null || client.revoked_at !== null) throw new OrkError('the client is not registered or is revoked', 'ORK_SCOPE_DENIED');
      db.query(
        `insert into ork_grant (grant_id, client_id, actor_id, tier, scopes, issuer, resource, request_id, session_id, approved_by, granted_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        stash.grantId,
        client.client_id,
        client.actor_id,
        stash.tier,
        JSON.stringify(scopesOfTier(stash.tier)),
        this.config.issuer,
        this.config.resource,
        stash.requestId,
        sessionId,
        stash.approvedBy,
        this.iso(),
      );
      this.audit(db, {
        action: 'oauth.grant.create',
        administrator: stash.approvedBy,
        clientId: client.client_id,
        grantId: stash.grantId,
        actorId: client.actor_id,
        detail: {
          request: stash.requestId,
          tier: stash.tier,
          scope: 'all current and future registered repositories; no administration or execution',
        },
      });
    }
  }

  /**
   * Inside the protected transaction that creates a provider token: the Ork
   * grant it names must be current, from an unrevoked client. A provider that
   * would otherwise refresh or exchange under a revoked grant (its own token
   * cleanup delayed) issues nothing.
   */
  private requireLiveGrant(db: Database, row: ProviderRow): void {
    if (typeof row.referenceId !== 'string') throw new OrkError('a token names no Ork grant', 'ORK_SCOPE_DENIED');
    const grant = db.query<GrantRow, [string]>(`${GRANT_SELECT} where g.grant_id = ?`).get(row.referenceId);
    if (grant === null || grant.revoked_at !== null || grant.client_revoked_at !== null || grant.client_id !== row.clientId) {
      throw new OrkError('the Ork grant is not current', 'ORK_SCOPE_DENIED');
    }
  }

  /**
   * Ork's check on a token request before the provider sees it: a refresh
   * token or authorization code under a revoked Ork grant (or a revoked
   * client) is `invalid_grant` at once, whether or not the provider's own
   * records have been cleaned up. Unknown values pass to the provider, which
   * refuses them itself.
   */
  tokenGate(form: URLSearchParams): { ok: true } | { ok: false; error: string; description: string } {
    for (const key of new Set(form.keys())) {
      if (form.getAll(key).length > 1) return { ok: false, error: 'invalid_request', description: `${key} is repeated` };
    }
    const grantType = form.get('grant_type');
    let referenceId: unknown;
    if (grantType === 'refresh_token' && form.get('refresh_token') !== null) {
      const hash = tokenHash(form.get('refresh_token')!);
      const row = this.db().read((db) =>
        db.query<{ doc: string }, [string]>("select doc from provider_record where model = 'oauthRefreshToken' and json_extract(doc, '$.token') = ?").get(hash),
      );
      referenceId = row === null ? undefined : (JSON.parse(row.doc) as ProviderRow).referenceId;
    } else if (grantType === 'authorization_code' && form.get('code') !== null) {
      const hash = tokenHash(form.get('code')!);
      const row = this.db().read((db) =>
        db.query<{ doc: string }, [string]>("select doc from provider_record where model = 'verification' and json_extract(doc, '$.identifier') = ?").get(hash),
      );
      try {
        const value = row === null ? null : (JSON.parse(String((JSON.parse(row.doc) as ProviderRow).value)) as { referenceId?: unknown });
        referenceId = value?.referenceId;
      } catch {
        referenceId = undefined;
      }
    }
    if (referenceId === undefined) return { ok: true };
    const live = this.db().read((db) => {
      const grant = typeof referenceId === 'string' ? db.query<GrantRow, [string]>(`${GRANT_SELECT} where g.grant_id = ?`).get(referenceId) : null;
      return grant !== null && grant.revoked_at === null && grant.client_revoked_at === null;
    });
    return live ? { ok: true } : { ok: false, error: 'invalid_grant', description: 'the grant is no longer current' };
  }

  /** The consent reference for a provider session: the Ork grant its consent becomes. */
  grantStashFor(sessionId: string): GrantStash | undefined {
    return this.grantStash.get(sessionId);
  }

  /** The session an in-process call to a provider endpoint runs under, or null when the call is not Ork's own. */
  internalSession(path: string, presented: string): unknown {
    const dot = presented.indexOf('.');
    if (dot < 0 || !sameText(presented.slice(0, dot), this.internalKey)) return null;
    const sessionId = presented.slice(dot + 1);
    if (path === '/admin/oauth2/create-client' && sessionId === ADMIN_SESSION_ID) {
      const now = new Date();
      return {
        session: { id: ADMIN_SESSION_ID, userId: ADMIN_SESSION_ID, token: '', createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 60_000) },
        user: { id: ADMIN_SESSION_ID, email: 'administrator@ork.invalid', name: 'administrator', emailVerified: true, createdAt: now, updatedAt: now },
      };
    }
    if (path === '/oauth2/consent') return this.providerSessions.get(sessionId) ?? null;
    return null;
  }

  private internalHeaders(sessionId: string): Headers {
    return new Headers({ [INTERNAL_HEADER]: `${this.internalKey}.${sessionId}`, 'content-type': 'application/json', origin: this.config.issuer });
  }

  private async ownerUser(): Promise<Record<string, unknown>> {
    if (this.owner !== null) return this.owner;
    const context = await this.provider.$context;
    const found = await context.internalAdapter.findUserByEmail(OWNER_EMAIL);
    this.owner =
      (found?.user as Record<string, unknown> | undefined) ??
      ((await context.internalAdapter.createUser({ email: OWNER_EMAIL, name: 'Ork owner', emailVerified: true })) as Record<string, unknown>);
    return this.owner;
  }

  /** Answer a request the connector forwards to the provider (`/oauth2/authorize`, `/oauth2/token`). */
  forward(request: Request): Promise<Response> {
    return this.provider.handler(request);
  }

  // ── administration (private IPC only) ──────────────────────────────

  async registerClient(admin: AdministratorIdentity, input: { name: unknown; redirectUris: unknown }): Promise<OAuthClientRecord & { auditMirrored: boolean }> {
    if (typeof input.name !== 'string' || !CLIENT_NAME_RE.test(input.name)) {
      throw new OrkError('a client name is 1–64 letters, digits, spaces, dots, hyphens or underscores', 'ORK_VALIDATION');
    }
    const name = input.name;
    if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0 || input.redirectUris.length > 8) {
      throw new OrkError('name 1–8 exact redirect URIs', 'ORK_VALIDATION');
    }
    const redirectUris = [...new Set(input.redirectUris.map(checkRedirectUri))];
    if (this.db().read((db) => db.query('select 1 from ork_client where label = ?').get(name)) !== null || this.clientStash.has(name)) {
      throw new OrkError(`a client named ${name} exists or existed; choose another name`, 'ORK_OBJECT_CONFLICT');
    }
    const actorId = newUlid();
    this.clientStash.set(name, { actorId, label: name, redirectUris, registeredBy: admin.label });
    let created: { client_id: string };
    try {
      created = await this.provider.api.adminCreateOAuthClient({
        headers: this.internalHeaders(ADMIN_SESSION_ID),
        body: {
          client_name: name,
          redirect_uris: redirectUris,
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          scope: PROVIDER_SCOPES.join(' '),
          require_pkce: true,
          skip_consent: false,
        },
      });
    } catch (err) {
      throw err instanceof OrkError ? err : new OrkError('the provider refused the client registration', 'ORK_UNAVAILABLE');
    } finally {
      this.clientStash.delete(name);
    }
    const record = this.db().read((db) => db.query<ClientRow, [string]>('select * from ork_client where client_id = ?').get(created.client_id));
    if (record === null) throw new OrkError('the client was not recorded', 'ORK_UNAVAILABLE');
    const auditMirrored = this.reconcileAuditMirror();
    return { ...toClient(record), auditMirrored };
  }

  listClients(): OAuthClientRecord[] {
    return this.db().read((db) => db.query<ClientRow, []>('select * from ork_client order by label').all().map(toClient));
  }

  private findClient(db: Database, ref: unknown): ClientRow {
    if (typeof ref !== 'string' || !(CLIENT_ID_RE.test(ref) || CLIENT_NAME_RE.test(ref))) {
      throw new OrkError('name a client by its client ID or name', 'ORK_VALIDATION');
    }
    const row = db.query<ClientRow, [string, string]>('select * from ork_client where client_id = ? or label = ?').get(ref, ref);
    if (row === null) throw new OrkError(`no client ${ref}`, 'ORK_NOT_FOUND');
    return row;
  }

  /**
   * Revoke a client and every grant it holds, in the authorization gate: no
   * commit transition can pass its recheck after this, and the provider's
   * own client record is disabled in the same protected transaction, so it
   * authorizes and refreshes nothing more. Pending requests for the client
   * are cancelled.
   */
  async revokeClient(admin: AdministratorIdentity, input: { client: unknown }): Promise<{ client: OAuthClientRecord; revokedGrants: string[]; auditMirrored: boolean }> {
    const result = await this.options.gate.revoke(
      'oauth-client-revoke',
      () =>
        this.db().transact((db) => {
          const row = this.findClient(db, input.client);
          if (row.revoked_at !== null) throw new OrkError(`client ${row.client_id} is already revoked`, 'ORK_OBJECT_CONFLICT');
          const at = this.iso();
          db.query('update ork_client set revoked_at = ?, revoked_by = ? where client_id = ?').run(at, admin.label, row.client_id);
          const grants = db
            .query<{ grant_id: string }, [string]>('select grant_id from ork_grant where client_id = ? and revoked_at is null')
            .all(row.client_id)
            .map((g) => g.grant_id);
          db.query("update ork_grant set revoked_at = ?, revoked_reason = 'client-revoked' where client_id = ? and revoked_at is null").run(at, row.client_id);
          db.query(
            "update provider_record set doc = json_set(doc, '$.disabled', 1) where model = 'oauthClient' and json_extract(doc, '$.clientId') = ?",
          ).run(row.client_id);
          this.audit(db, { action: 'oauth.client.revoke', administrator: admin.label, clientId: row.client_id, actorId: row.actor_id, detail: { grants: grants.length } });
          return { client: toClient({ ...row, revoked_at: at }), revokedGrants: grants };
        }),
      (r) => r.revokedGrants,
    );
    for (const p of [...this.pending.values()]) if (p.clientId === result.client.clientId) p.finished = true;
    this.sweep();
    await this.cleanupTokens(result.revokedGrants);
    const auditMirrored = this.reconcileAuditMirror();
    return { ...result, auditMirrored };
  }

  listGrants(): OAuthGrantRecord[] {
    return this.db().read((db) => db.query<GrantRow, []>(`${GRANT_SELECT} order by g.granted_at, g.grant_id`).all().map(toGrant));
  }

  /**
   * Revoke one Ork grant, in the authorization gate. This transaction is the
   * cutoff: from the moment it commits every token of the grant fails its
   * check at admission, at delivery and at the final committing transition,
   * whether or not the provider's tokens have been deleted yet. A write that
   * crossed its committing transition before it may finish, audited.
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
          db.query("update ork_grant set revoked_at = ?, revoked_reason = 'revoked' where grant_id = ?").run(at, grantId);
          this.audit(db, { action: 'oauth.grant.revoke', administrator: admin.label, clientId: row.client_id, grantId, actorId: row.actor_id, detail: { tier: row.tier } });
          return toGrant({ ...row, revoked_at: at, revoked_reason: 'revoked' });
        }),
      (g) => [g.grantId],
    );
    await this.cleanupTokens([grant.grantId]);
    const auditMirrored = this.reconcileAuditMirror();
    return { grant, auditMirrored };
  }

  /** Provider-side cleanup after a revocation: the grant's tokens and consent deleted. Best effort; never the cutoff. */
  private async cleanupTokens(grantIds: string[]): Promise<void> {
    if (this.options.skipTokenCleanup === true || grantIds.length === 0) return;
    try {
      const context = await this.provider.$context;
      for (const model of ['oauthAccessToken', 'oauthRefreshToken', 'oauthConsent']) {
        await context.adapter.deleteMany({ model, where: [{ field: 'referenceId', operator: 'in', value: grantIds }] });
      }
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
    this.reconcileAuditMirror();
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

  // ── the browser flow ────────────────────────────────────────────────

  private sweep(): void {
    const now = Date.now();
    for (const [id, p] of this.pending) {
      if (p.expiresAt <= now || p.finished) {
        this.pending.delete(id);
        if (p.session !== null) {
          this.grantStash.delete(p.session.providerSessionId);
          this.providerSessions.delete(p.session.providerSessionId);
        }
      }
    }
  }

  private pendingFor(clientId: string): number {
    let count = 0;
    for (const p of this.pending.values()) if (p.clientId === clientId) count += 1;
    return count;
  }

  private client(clientId: string): ClientRow | null {
    if (!CLIENT_ID_RE.test(clientId)) return null;
    const row = this.db().read((db) => db.query<ClientRow, [string]>('select * from ork_client where client_id = ?').get(clientId));
    return row === null || row.revoked_at !== null ? null : row;
  }

  /**
   * Ork's checks on a browser authorization request before the provider
   * sees it. A request whose client or redirect is not exactly registered is
   * refused without redirecting. Otherwise the resource must be this
   * connector's, the scopes `ork:read` [`ork:write`] [`offline_access`], and
   * PKCE S256 — refused back to the redirect — and the pending-request bound
   * must have room. The provider then validates the request again itself.
   */
  authorizeGate(params: URLSearchParams):
    | { ok: true }
    | { ok: false; redirect: false; error: string; description: string }
    | { ok: false; redirect: true; redirectUri: string; state: string | null; error: string; description: string } {
    this.sweep();
    for (const key of new Set(params.keys())) {
      if (params.getAll(key).length > 1) return { ok: false, redirect: false, error: 'invalid_request', description: `${key} is repeated` };
    }
    const clientId = params.get('client_id') ?? '';
    const client = this.client(clientId);
    if (client === null) return { ok: false, redirect: false, error: 'invalid_request', description: 'unknown client' };
    const redirectUri = params.get('redirect_uri');
    if (redirectUri === null || !(JSON.parse(client.redirect_uris) as string[]).includes(redirectUri)) {
      return { ok: false, redirect: false, error: 'invalid_request', description: 'the redirect URI is not registered for this client' };
    }
    const state = params.get('state');
    const back = (error: string, description: string) => ({ ok: false as const, redirect: true as const, redirectUri, state, error, description });
    // Every authorization already needs the owner's sign-in and consent; `prompt=consent` (which clients asking for
    // offline_access send) restates that. Anything else — `none`, `login`, `select_account`, request objects — is refused.
    if (params.has('request') || params.has('request_uri') || (params.has('prompt') && params.get('prompt') !== 'consent')) {
      return back('invalid_request', 'request objects and prompts other than consent are not supported');
    }
    if (params.get('response_type') !== 'code') return back('unsupported_response_type', 'only the authorization code flow is supported');
    if (params.get('code_challenge_method') !== 'S256' || !CHALLENGE_RE.test(params.get('code_challenge') ?? '')) {
      return back('invalid_request', 'PKCE with S256 is required');
    }
    if (params.get('resource') !== this.config.resource) return back('invalid_target', "the resource must be this connector's MCP resource");
    if (parseScopes(params.get('scope')) === null) return back('invalid_scope', 'request ork:read, optionally with ork:write and offline_access');
    if (state !== null && state.length > 1024) return back('invalid_request', 'state is too long');
    if (this.pending.size >= MAX_PENDING || this.pendingFor(clientId) >= MAX_PENDING_PER_CLIENT) {
      return back('temporarily_unavailable', 'too many authorization requests are pending');
    }
    return { ok: true };
  }

  /** Verify the provider's signed authorization request; null when it is not one of this process's, or has expired. */
  private async signedRequest(signed: unknown): Promise<URLSearchParams | null> {
    if (typeof signed !== 'string' || signed.length > 8192) return null;
    if (!(await verifyOAuthQueryParams(signed, this.secret))) return null;
    return new URLSearchParams(signed);
  }

  /**
   * The login page's request: the provider's signed authorization request,
   * which becomes (or already is) a pending request the owner can list and
   * approve. Returns null when it is not a live signed request of this
   * process (forged, altered, expired, or from before a restart).
   */
  async loginRequest(signed: unknown): Promise<{ pending: PendingView; handle: string } | null> {
    this.sweep();
    const params = await this.signedRequest(signed);
    if (params === null) return null;
    const requestId = requestIdOf(params);
    let p = this.pending.get(requestId);
    if (p === undefined) {
      const client = this.client(params.get('client_id') ?? '');
      if (client === null || this.pending.size >= MAX_PENDING || this.pendingFor(client.client_id) >= MAX_PENDING_PER_CLIENT) return null;
      const now = Date.now();
      p = {
        requestId,
        signed: signed as string,
        clientId: client.client_id,
        clientName: client.label,
        redirectUri: params.get('redirect_uri') ?? '',
        resource: params.get('resource') ?? '',
        scopes: (params.get('scope') ?? '').split(' ').filter(Boolean),
        createdAt: now,
        expiresAt: Math.min(Number(params.get('exp')) * 1000, now + APPROVAL_TTL_MS),
        approval: null,
        failures: 0,
        session: null,
        finished: false,
      };
      this.pending.set(requestId, p);
    }
    if (p.finished || p.expiresAt <= Date.now()) return null;
    return { pending: this.view(p), handle: p.signed };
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
   * Returned only here — to the private administrator output — and held only
   * as a hash, in memory. Approving again replaces the earlier code.
   */
  approve(admin: AdministratorIdentity, input: { request: unknown }): { request: PendingView; approvalCode: string; expiresAt: string } {
    const p = this.requirePending(input.request);
    if (p.session !== null) throw new OrkError(`request ${p.requestId} is already signed in`, 'ORK_OBJECT_CONFLICT');
    const code = approvalCode();
    const expiresAt = Math.min(p.expiresAt, Date.now() + APPROVAL_TTL_MS);
    this.db().transact((db) =>
      this.audit(db, { action: 'oauth.request.approve', administrator: admin.label, clientId: p.clientId, detail: { request: p.requestId, scopes: p.scopes } }),
    );
    p.approval = { hash: tokenHash(normalizeApproval(code)), expiresAt, approvedBy: admin.label };
    p.failures = 0;
    this.reconcileAuditMirror();
    return { request: this.view(p), approvalCode: code, expiresAt: this.iso(expiresAt) };
  }

  /** Deny one pending request outright: it can no longer be signed in to or consented to. */
  deny(admin: AdministratorIdentity, input: { request: unknown }): { request: PendingView } {
    const p = this.requirePending(input.request);
    this.db().transact((db) =>
      this.audit(db, { action: 'oauth.request.deny', administrator: admin.label, clientId: p.clientId, detail: { request: p.requestId } }),
    );
    p.finished = true;
    this.sweep();
    this.reconcileAuditMirror();
    return { request: this.view(p) };
  }

  private async live(handle: unknown): Promise<PendingRequest> {
    this.sweep();
    const params = await this.signedRequest(handle);
    const p = params === null ? undefined : this.pending.get(requestIdOf(params));
    if (p === undefined || p.finished || p.expiresAt <= Date.now() || p.signed !== handle) {
      throw new OAuthProtocolError('invalid_request', 'the authorization request is not pending (expired, finished, or from before a restart)');
    }
    return p;
  }

  /**
   * The owner enters the approval code on the request's login page. Only
   * the code issued for this exact request, unexpired and unused, signs in;
   * it is consumed by the first success. Signing in creates a provider
   * session for the owner, bound to this request alone, and returns the
   * browser session value and the consent form's CSRF token.
   */
  async signIn(handle: unknown, code: unknown): Promise<{ session: string; csrf: string; pending: PendingView }> {
    const p = await this.live(handle);
    const refuse = (why: string): never => {
      throw new OAuthProtocolError('access_denied', why, 403);
    };
    if (p.session !== null) return refuse('this request is already signed in');
    if (p.approval === null || p.approval.hash === '') return refuse('the owner has not approved this request');
    if (p.approval.expiresAt <= Date.now()) {
      p.approval = null;
      return refuse('the approval code has expired');
    }
    const presented = typeof code === 'string' && code.length <= 64 ? tokenHash(normalizeApproval(code)) : '';
    if (!sameHash(presented, p.approval.hash)) {
      p.failures += 1;
      if (p.failures >= APPROVAL_ATTEMPTS) {
        p.finished = true;
        this.sweep();
      }
      return refuse('the approval code is not the one issued for this request');
    }
    // Single use: the code is gone the moment it signs in.
    p.approval = { ...p.approval, hash: '' };
    const owner = await this.ownerUser();
    const context = await this.provider.$context;
    const providerSession = (await context.internalAdapter.createSession(owner.id as string)) as Record<string, unknown>;
    const session = randomBytes(32).toString('base64url');
    const csrf = randomBytes(32).toString('base64url');
    p.session = { hash: tokenHash(session), csrf, providerSessionId: providerSession.id as string };
    this.providerSessions.set(providerSession.id as string, { session: providerSession, user: owner });
    return { session, csrf, pending: this.view(p) };
  }

  /**
   * The consent decision, under the owner session bound to this request.
   * `deny` ends the request with `access_denied`. `read` or `read-write` (only
   * if requested) is passed to the provider as its consent, scoped to the
   * tier (plus `offline_access` when requested); the provider's consent write
   * carries the Ork grant in the same protected transaction, then the
   * provider issues the single-use code. Returns the redirect.
   */
  async consent(handle: unknown, session: unknown, csrf: unknown, decision: unknown): Promise<string> {
    const p = await this.live(handle);
    const refuse = (why: string): never => {
      throw new OAuthProtocolError('access_denied', why, 403);
    };
    if (p.session === null) return refuse('sign in to this request first');
    if (typeof session !== 'string' || !sameHash(tokenHash(session), p.session.hash)) return refuse('this session is not signed in to this request');
    if (typeof csrf !== 'string' || !sameText(csrf, p.session.csrf)) return refuse('the consent form does not belong to this session');
    if (decision !== 'deny' && decision !== 'read' && decision !== 'read-write') return refuse('choose read, read/write or deny');
    if (decision === 'read-write' && !p.scopes.includes('ork:write')) return refuse('read/write was not requested');
    const providerSessionId = p.session.providerSessionId;
    let body: Record<string, unknown>;
    if (decision === 'deny') body = { accept: false, oauth_query: p.signed };
    else {
      const scope = [...scopesOfTier(decision), ...(p.scopes.includes(OFFLINE_ACCESS) ? [OFFLINE_ACCESS] : [])].join(' ');
      this.grantStash.set(providerSessionId, { grantId: newUlid(), requestId: p.requestId, approvedBy: p.approval?.approvedBy ?? 'owner', tier: decision });
      body = { accept: true, scope, oauth_query: p.signed };
    }
    try {
      const response = await this.provider.handler(
        new Request(`${this.config.issuer}/oauth2/consent`, { method: 'POST', headers: this.internalHeaders(providerSessionId), body: JSON.stringify(body) }),
      );
      const answer = (await response.json().catch(() => null)) as { url?: string; redirect_uri?: string } | null;
      const url = answer?.url ?? answer?.redirect_uri;
      if (response.status !== 200 || typeof url !== 'string' || !url.startsWith(p.redirectUri)) {
        throw new OAuthProtocolError('temporarily_unavailable', 'the provider did not complete the consent', 503);
      }
      if (decision === 'deny') {
        this.db().transact((db) => this.audit(db, { action: 'oauth.consent.deny', clientId: p.clientId, detail: { request: p.requestId } }));
      }
      return url;
    } finally {
      p.finished = true;
      this.sweep();
      // The grant's creation (or the denial) is copied into the service audit trail.
      this.reconcileAuditMirror();
    }
  }

  // ── the carrier ─────────────────────────────────────────────────────

  private checkCarrier(db: Database, where: { hash: string } | { id: string }): OAuthPrincipal {
    const refuse = (): never => {
      throw new OrkError('the request is not authenticated', ORK_UNAUTHENTICATED);
    };
    const found =
      'hash' in where
        ? db
            .query<{ id: string; doc: string }, [string]>(
              "select id, doc from provider_record where model = 'oauthAccessToken' and json_extract(doc, '$.token') = ?",
            )
            .get(where.hash)
        : db.query<{ id: string; doc: string }, [string]>("select id, doc from provider_record where model = 'oauthAccessToken' and id = ?").get(where.id);
    if (found === null) return refuse();
    const token = JSON.parse(found.doc) as Record<string, unknown>;
    if ('hash' in where && (typeof token.token !== 'string' || !sameHash(token.token, where.hash))) return refuse();
    if (token.revoked !== undefined && token.revoked !== null) return refuse();
    if (typeof token.expiresAt !== 'string' || Date.parse(token.expiresAt) <= Date.now()) return refuse();
    let resources: unknown = null;
    try {
      resources = typeof token.resources === 'string' ? JSON.parse(token.resources) : null;
    } catch {
      resources = null;
    }
    if (!Array.isArray(resources) || !resources.includes(this.config.resource)) return refuse();
    if (typeof token.referenceId !== 'string') return refuse();
    const grant = db.query<GrantRow, [string]>(`${GRANT_SELECT} where g.grant_id = ?`).get(token.referenceId);
    if (grant === null || grant.revoked_at !== null || grant.client_revoked_at !== null) return refuse();
    if (grant.client_id !== token.clientId || grant.issuer !== this.config.issuer || grant.resource !== this.config.resource) return refuse();
    return {
      actorId: grant.actor_id,
      credentialId: grant.grant_id,
      name: grant.label,
      tier: grant.tier,
      carrier: { kind: 'oauth', tokenId: found.id },
    };
  }

  /**
   * Authenticate a bearer access token: a provider token for this resource,
   * unexpired, from an unrevoked client, under a current Ork grant for this
   * issuer and resource. Every failure is the same refusal. A closed OAuth
   * state refuses everything (`ORK_UNAVAILABLE`).
   */
  authenticate(bearer: unknown): OAuthPrincipal {
    if (typeof bearer !== 'string' || bearer.length < 32 || bearer.length > 512) {
      throw new OrkError('the request is not authenticated', ORK_UNAUTHENTICATED);
    }
    const hash = tokenHash(bearer);
    return this.db().read((db) => this.checkCarrier(db, { hash }));
  }

  /**
   * The principal's carrier and grant as they stand now: the same access
   * token still valid, the same grant current at the same tier for the same
   * actor. Run at every recheck — delivery, and inside the gate at a write's
   * committing transition.
   */
  recheck(principal: OAuthPrincipal): OAuthPrincipal {
    const now = this.db().read((db) => this.checkCarrier(db, { id: principal.carrier.tokenId }));
    if (now.credentialId !== principal.credentialId || now.actorId !== principal.actorId || now.tier !== principal.tier) {
      throw new OrkError('the request is not authenticated', ORK_UNAUTHENTICATED);
    }
    return principal;
  }
}
