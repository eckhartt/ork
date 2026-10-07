import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { bodyVersion, serviceHostPath } from '@ork/core';
import {
  initializeManagedService,
  initializeOAuthState,
  inspectOAuthState,
  protectedStateDigest,
  reenrollOAuthValidated,
  replaceOAuthState,
  restoreVerified,
  OAUTH_DB,
} from '@ork/core/managed-state';
import { parseEnvelope } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  ACCESS_TOKEN_TTL_MS,
  CODE_TTL_MS,
  GateControl,
  MAX_PENDING,
  MAX_PENDING_PER_CLIENT,
  MCP_PATH,
  REFRESH_TOKEN_TTL_MS,
  namedKeyCarrier,
  oauthConfig,
  startApiService,
  startMcpIngress,
  type AdminLogRecord,
  type ApiService,
  type ApiServiceOptions,
  type ConnectorLogRecord,
  type IngressLogRecord,
  type IssuedKey,
  type McpLogRecord,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Approve an independent OAuth connector and revoke its graph grant (ticket
 * `01M44WQYCK`; specification `01M44SZ5ZZ` §3, §4, §9).
 *
 * Real things throughout, all disposable: managed homes with the protected
 * service metadata and the separately protected OAuth state, the native
 * supervised runner and Git, a registered and activated fixture graph
 * (FakeGitHub), named keys and OAuth clients registered over the real
 * private administrator socket, and the service's own HTTP ingress and
 * connector ingress on loopback. The OAuth issuer is a loopback origin;
 * nothing external is contacted and no real client, consent or grant is
 * created. The connector is driven three ways: by the pinned MCP SDK's own
 * OAuth client (discovery, PKCE, code exchange, tool discovery and calls),
 * by a scripted browser (the request's login and consent pages), and by raw
 * HTTP where a test must send what a correct client would not.
 *
 * Time is a test clock passed to the connector; expiry is reached by moving
 * it, never by sleeping. Races at the final authorization gate are staged
 * with explicit holds.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const REDIRECT = 'https://client.invalid/oauth/callback';
const OTHER_REDIRECT = 'https://client.invalid/other';

let box: string;
let n = 0;
const running: ApiService[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-oauth-'));
  // The wall clock is the test's: the provider and Ork both read Date; expiry is reached by moving it.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-10-06T00:00:00Z'));
});

afterAll(async () => {
  for (const s of running) await s.stop().catch(() => {});
  vi.useRealTimers();
  await rm(box, { recursive: true, force: true });
});

/** Move the wall clock forward. */
const advance = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

interface Logs {
  admin: AdminLogRecord[];
  http: IngressLogRecord[];
  connector: ConnectorLogRecord[];
  mcp: McpLogRecord[];
}

interface Fixture {
  roots: { home: string; hostState: string };
  options: ApiServiceOptions;
  service: ApiService;
  issuer: string;
  control: GateControl;
  graphId: string;
  generation: string;
  writer: IssuedKey;
  reader: IssuedKey;
  client: { clientId: string; actorId: string };
  logs: Logs;
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<any>;
}

interface FixtureOptions {
  initOAuth?: boolean;
  skipTokenCleanup?: boolean;
  limits?: { maxInFlight?: number; maxInFlightPerPrincipal?: number };
  issuer?: (port: number) => string;
  oauthFaults?: ApiServiceOptions['oauthFaults'];
  rateLimits?: NonNullable<ApiServiceOptions['connector']>['rateLimits'];
  serviceFaults?: ApiServiceOptions['faults'];
}

async function fixture(opts: FixtureOptions = {}): Promise<Fixture> {
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  if (opts.initOAuth !== false) initializeOAuthState(roots);
  const port = await freePort();
  const issuer = opts.issuer?.(port) ?? `http://127.0.0.1:${port}`;
  const control = new GateControl();
  const logs: Logs = { admin: [], http: [], connector: [], mcp: [] };
  const options: ApiServiceOptions = {
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    github: gh,
    reconcileIntervalMs: 0,
    gateHooks: control.hooks,
    http: opts.limits === undefined ? {} : { limits: opts.limits },
    httpLog: (r) => logs.http.push(r),
    adminLog: (r) => logs.admin.push(r),
    oauthFaults: opts.oauthFaults,
    faults: opts.serviceFaults,
    connector: {
      issuer,
      port,
      rateLimits: opts.rateLimits ?? { token: { max: 10_000, windowMs: 60_000 }, browser: { max: 10_000, windowMs: 60_000 } },
      skipTokenCleanup: opts.skipTokenCleanup,
      log: (r) => logs.connector.push(r),
      mcpLog: (r) => logs.mcp.push(r),
    },
  };
  const { service, diagnosis } = await startApiService(options);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  const reg = await service!.registry.register({ uid: process.getuid!(), gid: 0, pid: process.pid, label: 'fixture' }, { repository: 'acme/plans' });
  const act = await service!.registry.activate({ uid: process.getuid!(), gid: 0, pid: process.pid, label: 'fixture' }, { graph: reg.registration.graphId });
  const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args) as Promise<any>;
  const writer = (await admin('keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin('keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  let client = { clientId: '', actorId: '' };
  if (service!.connector !== null) client = await admin('oauth.clients.register', { name: 'xoji', redirectUris: [REDIRECT, OTHER_REDIRECT] });
  return { roots, options, service: service!, issuer, control, graphId: reg.registration.graphId, generation: act.generation, writer, reader, client, logs, admin };
}

async function restart(f: Fixture, change: (o: ApiServiceOptions) => ApiServiceOptions = (o) => o): Promise<Fixture> {
  await f.service.stop();
  const options = change(f.options);
  const { service, diagnosis } = await startApiService(options);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  return { ...f, options, service: service! };
}

// ── speaking HTTP ─────────────────────────────────────────────────────

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

async function send(url: string, init: RequestInit = {}): Promise<Reply> {
  const res = await fetch(url, { redirect: 'manual', ...init });
  const text = await res.text();
  let json: any = null;
  try {
    json = text === '' ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

const b64url = (buf: Buffer): string => buf.toString('base64url');
function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

interface AuthorizeParams {
  client_id?: string;
  redirect_uri?: string;
  response_type?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  resource?: string;
  state?: string;
}

function authorizeUrl(f: Fixture, params: AuthorizeParams): string {
  const url = new URL(`${f.issuer}/oauth2/authorize`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

const defaults = (f: Fixture, challenge: string, extra: AuthorizeParams = {}): AuthorizeParams => ({
  client_id: f.client.clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  scope: 'ork:read ork:write offline_access',
  resource: `${f.issuer}/mcp`,
  state: 'client-state-1',
  ...extra,
});

const unescapeHtml = (text: string): string => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const handleIn = (html: string): string => unescapeHtml(/name="request" value="([^"]+)"/.exec(html)![1]!);
const csrfIn = (html: string): string => unescapeHtml(/name="csrf" value="([^"]+)"/.exec(html)![1]!);
const requestIdIn = (html: string): string => /req-[0-9a-f]{16}/.exec(html)![0];

/**
 * The browser opens the authorization URL: Ork's checks pass, the provider
 * redirects to Ork's login page with its signed request, and the browser
 * follows — the request's login page, its handle and request ID.
 */
async function open(f: Fixture, url: string): Promise<{ reply: Reply; handle: string; requestId: string; loginUrl: string }> {
  const first = await send(url);
  expect(first.status, first.text).toBe(302);
  const loginUrl = first.headers.get('location')!;
  expect(loginUrl.startsWith(`${f.issuer}/oauth/login?`), loginUrl).toBe(true);
  expect(first.headers.get('set-cookie')).toBeNull();
  const reply = await send(loginUrl);
  expect(reply.status, reply.text).toBe(200);
  return { reply, handle: handleIn(reply.text), requestId: requestIdIn(reply.text), loginUrl };
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

/** The browser posts the approval code to the request's login page (from the issuer's own origin). */
async function login(f: Fixture, handle: string, code: string): Promise<{ reply: Reply; cookie: string | null; csrf: string | null }> {
  const init = form({ request: handle, approval_code: code });
  const reply = await send(`${f.issuer}/oauth/login`, { ...init, headers: { ...(init.headers as Record<string, string>), origin: f.issuer } });
  const set = reply.headers.get('set-cookie');
  const cookie = set === null ? null : set.split(';')[0]!;
  return { reply, cookie, csrf: reply.status === 200 ? csrfIn(reply.text) : null };
}

async function consent(f: Fixture, handle: string, cookie: string | null, csrf: string, decision: string): Promise<Reply> {
  const init = form({ request: handle, csrf, decision });
  return send(`${f.issuer}/oauth/consent`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), origin: f.issuer, ...(cookie === null ? {} : { cookie }) },
  });
}

async function token(f: Fixture, fields: Record<string, string>): Promise<Reply> {
  return send(`${f.issuer}/oauth2/token`, form(fields));
}

/** The whole owner-approved flow: authorize, approve over IPC, sign in, consent, exchange. */
async function authorizeAll(
  f: Fixture,
  opts: { scope?: string; decision?: 'read' | 'read-write'; redirect?: string } = {},
): Promise<{ access: string; refresh: string; grantId: string; tokens: any }> {
  const { verifier, challenge } = pkce();
  const page = await open(f, authorizeUrl(f, defaults(f, challenge, { ...(opts.scope === undefined ? {} : { scope: opts.scope }), redirect_uri: opts.redirect ?? REDIRECT })));
  const approved = await f.admin('oauth.approve', { request: page.requestId });
  const signed = await login(f, page.handle, approved.approvalCode);
  expect(signed.reply.status, signed.reply.text).toBe(200);
  const back = await consent(f, page.handle, signed.cookie, signed.csrf!, opts.decision ?? 'read-write');
  expect(back.status).toBe(303);
  const location = new URL(back.headers.get('location')!);
  const code = location.searchParams.get('code')!;
  const exchanged = await token(f, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: opts.redirect ?? REDIRECT, client_id: f.client.clientId, resource: `${f.issuer}/mcp` });
  expect(exchanged.status, exchanged.text).toBe(200);
  // The grant these tokens act under: the reference the provider stored on them.
  const hash = createHash('sha256').update(exchanged.json.access_token).digest('hex');
  const grantId = providerRows(f, 'oauthAccessToken').find((r) => r.token === hash)!.referenceId as string;
  return { access: exchanged.json.access_token, refresh: exchanged.json.refresh_token, grantId, tokens: exchanged.json };
}

let rpcId = 0;
const mcpHeaders = (bearer: string | null): Record<string, string> => ({
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
  'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
  ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
});
const rpc = (f: Fixture, bearer: string | null, message: unknown): Promise<Reply> =>
  send(`${f.issuer}${MCP_PATH}`, { method: 'POST', headers: mcpHeaders(bearer), body: JSON.stringify(message) });

async function tool(f: Fixture, bearer: string, name: string, args: Record<string, unknown>): Promise<{ status: number; env: any; rpcError?: any }> {
  const reply = await rpc(f, bearer, { jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/call', params: { name, arguments: args } });
  if (reply.json?.error !== undefined) return { status: reply.status, env: null, rpcError: reply.json.error };
  const env = reply.json.result.structuredContent;
  parseEnvelope(env, 'strict');
  return { status: reply.status, env };
}

async function viaHttp(f: Fixture, bearer: string, name: string, body: Record<string, unknown>): Promise<Reply> {
  return send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const createArgs = (f: Fixture, extra: Record<string, unknown> = {}) => ({
  graphId: f.graphId,
  expectGeneration: f.generation,
  operationId: randomUUID(),
  type: 'feature',
  title: 'A plan',
  body: 'first draft',
  ...extra,
});

const git = (cwd: string, ...args: string[]): string => execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8' }).trim();
const headOf = (f: Fixture): string => git(join(f.roots.home, 'graphs', f.graphId, 'repo'), 'rev-parse', 'refs/heads/orchestrator');
const journal = (f: Fixture, id: string): Record<string, any> | null =>
  f.service.managed.metadata.read((db) => db.query('select * from operation_journal where graph_id = ? and operation_id = ?').get(f.graphId, id)) as Record<string, any> | null;
const oauthRows = (f: Fixture, table: string): Array<Record<string, any>> =>
  f.service.managed.oauth!.read((db) => db.query(`select * from ${table}`).all()) as Array<Record<string, any>>;
/** The provider's rows of one model, as documents. */
const providerRows = (f: Fixture, model: string): Array<Record<string, any>> =>
  (f.service.managed.oauth!.read((db) => db.query('select doc from provider_record where model = ?').all(model)) as Array<{ doc: string }>).map((r) => JSON.parse(r.doc));

/** Every byte a backup or a log could carry, for secret scans. */
function everyStoredByte(f: Fixture): string {
  const parts: string[] = [];
  for (const dir of [f.roots.home, f.roots.hostState, join(f.roots.hostState, 'witness')]) {
    for (const name of readdirSync(dir)) {
      if (/\.(db|db-wal|json)$/.test(name)) parts.push(readFileSync(join(dir, name)).toString('latin1'));
    }
  }
  return parts.join('\n');
}
const everyLogLine = (f: Fixture): string => JSON.stringify(f.logs);

// ── 1. issuer, resource and manual clients ───────────────────────────

describe.skipIf(!READY)('manual clients, exact redirects, S256 PKCE and resource binding; no dynamic registration', () => {
  it('publishes its own issuer and resource metadata, and has no registration endpoint', async () => {
    const f = await fixture();
    const as = await send(`${f.issuer}/.well-known/oauth-authorization-server`);
    expect(as.json).toEqual({
      issuer: f.issuer,
      authorization_endpoint: `${f.issuer}/oauth2/authorize`,
      token_endpoint: `${f.issuer}/oauth2/token`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['ork:read', 'ork:write', 'offline_access'],
      authorization_response_iss_parameter_supported: true,
    });
    const pr = await send(`${f.issuer}/.well-known/oauth-protected-resource/mcp`);
    expect(pr.json).toMatchObject({ resource: `${f.issuer}/mcp`, authorization_servers: [f.issuer], scopes_supported: ['ork:read', 'ork:write', 'offline_access'] });
    // Nothing of the provider but authorize and token is reachable: no registration, consent, continue,
    // client or consent management, introspection, revocation, user info or administration.
    for (const path of [
      '/register',
      '/oauth/register',
      '/oauth2/register',
      '/oauth2/consent',
      '/oauth2/continue',
      '/oauth2/introspect',
      '/oauth2/revoke',
      '/oauth2/userinfo',
      '/oauth2/end-session',
      '/oauth2/create-client',
      '/oauth2/get-clients',
      '/oauth2/public-client',
      '/admin/oauth2/create-client',
      '/admin/oauth2/resources',
      '/sign-in/email',
      '/get-session',
      '/api/auth/oauth2/register',
      '/.well-known/openid-configuration',
    ]) {
      const posted = await send(`${f.issuer}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: f.issuer, 'x-ork-internal': 'guess.ork-administrator' },
        body: '{"redirect_uris":["https://evil.example/cb"],"accept":true}',
      });
      expect(posted.status, path).toBe(404);
      expect((await send(`${f.issuer}${path}`)).status, path).toBe(404);
    }
    expect((await f.admin('oauth.clients.list')).clients).toHaveLength(1);
    // An unauthenticated MCP call points the client at the resource metadata.
    const challenge = await rpc(f, null, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get('www-authenticate')).toBe(`Bearer realm="ork", resource_metadata="${f.issuer}/.well-known/oauth-protected-resource/mcp"`);
    expect(f.service.connectorStatus()).toEqual({ state: 'serving', hosted: false, issuer: f.issuer, resource: `${f.issuer}/mcp` });
    // Clients exist only by administrator registration, with exact redirect URIs.
    expect((await f.admin('oauth.clients.list')).clients).toEqual([
      expect.objectContaining({ clientId: f.client.clientId, name: 'xoji', redirectUris: [REDIRECT, OTHER_REDIRECT], revokedAt: null }),
    ]);
    await expect(f.admin('oauth.clients.register', { name: 'evil', redirectUris: ['http://evil.example/cb'] })).rejects.toMatchObject({ code: 'ORK_VALIDATION' });
    await expect(f.admin('oauth.clients.register', { name: 'frag', redirectUris: ['https://x.example/cb#f'] })).rejects.toMatchObject({ code: 'ORK_VALIDATION' });
    await expect(f.admin('oauth.clients.register', { name: 'xoji', redirectUris: [REDIRECT] })).rejects.toMatchObject({ code: 'ORK_OBJECT_CONFLICT' });
  });

  it('refuses unregistered clients and redirects without redirecting, and every other malformed request back to the exact redirect', async () => {
    const f = await fixture();
    const { challenge } = pkce();
    // Not redirected: the redirect itself is untrusted.
    for (const [label, extra] of [
      ['unknown client', { client_id: `orkc-${'0'.repeat(32)}` }],
      ['unregistered redirect', { redirect_uri: 'https://client.invalid/oauth/callback/extra' }],
      ['redirect prefix', { redirect_uri: 'https://client.invalid/oauth' }],
      ['no redirect', { redirect_uri: undefined }],
    ] as const) {
      const reply = await send(authorizeUrl(f, { ...defaults(f, challenge), ...extra }));
      expect([reply.status, reply.headers.get('location')], label).toEqual([400, null]);
    }
    // Redirected with an error, state and iss.
    for (const [label, extra, error] of [
      ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
      ['no challenge', { code_challenge: undefined }, 'invalid_request'],
      ['implicit', { response_type: 'token' }, 'unsupported_response_type'],
      ['other resource', { resource: 'https://atc.example/mcp' }, 'invalid_target'],
      ['no resource', { resource: undefined }, 'invalid_target'],
      ['write without read', { scope: 'ork:write' }, 'invalid_scope'],
      ['foreign scope', { scope: 'ork:read atc:sessions' }, 'invalid_scope'],
      ['no scope', { scope: undefined }, 'invalid_scope'],
    ] as const) {
      const reply = await send(authorizeUrl(f, { ...defaults(f, challenge), ...extra }));
      expect(reply.status, label).toBe(303);
      const location = new URL(reply.headers.get('location')!);
      expect(`${location.origin}${location.pathname}`, label).toBe(REDIRECT);
      expect(Object.fromEntries(location.searchParams), label).toMatchObject({ error, state: 'client-state-1', iss: f.issuer });
    }
    const repeated = await send(`${authorizeUrl(f, defaults(f, challenge))}&scope=ork:read`);
    expect(repeated.status).toBe(400);
    expect((await f.admin('oauth.pending')).pending).toEqual([]);
    // A prompt or request object is not part of this flow.
    const prompted = await send(authorizeUrl(f, { ...defaults(f, challenge), prompt: 'none' } as never));
    expect(new URL(prompted.headers.get('location')!).searchParams.get('error')).toBe('invalid_request');
    // Unauthenticated requests cannot hold unbounded state. One public client ID holds at most its share…
    const refused = async (clientId: string): Promise<void> => {
      const full = await send(authorizeUrl(f, defaults(f, pkce().challenge, { client_id: clientId })));
      expect([full.status, new URL(full.headers.get('location')!).searchParams.get('error')]).toEqual([303, 'temporarily_unavailable']);
    };
    for (let i = 0; i < MAX_PENDING_PER_CLIENT; i += 1) await open(f, authorizeUrl(f, defaults(f, pkce().challenge)));
    await refused(f.client.clientId);
    // …so other clients still get in, up to the service-wide bound.
    const others: string[] = [];
    for (let c = 1; c * MAX_PENDING_PER_CLIENT < MAX_PENDING; c += 1) {
      others.push((await f.admin('oauth.clients.register', { name: `client-${c}`, redirectUris: [REDIRECT] })).clientId);
    }
    for (const clientId of others) for (let i = 0; i < MAX_PENDING_PER_CLIENT; i += 1) await open(f, authorizeUrl(f, defaults(f, pkce().challenge, { client_id: clientId })));
    expect((await f.admin('oauth.pending')).pending).toHaveLength(MAX_PENDING);
    const late = (await f.admin('oauth.clients.register', { name: 'late-client', redirectUris: [REDIRECT] })).clientId;
    await refused(late);
    advance(10 * 60 * 1000);
    await open(f, authorizeUrl(f, defaults(f, challenge, { client_id: late })));
    // Unknown codes and refresh tokens, however many, cost reads only: the OAuth state's sequence does not move.
    const before = f.service.managed.oauth!.expected.sequence;
    for (let i = 0; i < 25; i += 1) {
      const code = await token(f, { grant_type: 'authorization_code', code: b64url(randomBytes(32)), code_verifier: b64url(randomBytes(32)), redirect_uri: REDIRECT, client_id: f.client.clientId });
      expect(code.json.access_token).toBeUndefined();
      const refresh = await token(f, { grant_type: 'refresh_token', refresh_token: b64url(randomBytes(32)), client_id: f.client.clientId });
      expect(refresh.json.access_token).toBeUndefined();
    }
    expect(f.service.managed.oauth!.expected.sequence).toBe(before);
  });
});

// ── 2. owner approval ────────────────────────────────────────────────

describe.skipIf(!READY)('owner-only approval binds one exact browser request', () => {
  it('lists pending requests with client, full redirect, resource, scopes and expiry, and approves one exact request', async () => {
    const f = await fixture();
    const { challenge } = pkce();
    const page = await open(f, authorizeUrl(f, defaults(f, challenge)));
    expect(page.reply.text).toContain(page.requestId);
    expect(page.reply.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    // A real browser posts the page's forms with the issuer's Origin only under `same-origin`;
    // `no-referrer` makes it send `Origin: null`, which every post route refuses.
    expect(page.reply.headers.get('referrer-policy')).toBe('same-origin');
    const listed = await f.admin('oauth.pending');
    expect(listed.pending).toEqual([
      {
        requestId: page.requestId,
        clientId: f.client.clientId,
        clientName: 'xoji',
        redirectUri: REDIRECT,
        resource: `${f.issuer}/mcp`,
        scopes: ['ork:read', 'ork:write', 'offline_access'],
        createdAt: new Date(Date.now()).toISOString(),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        state: 'awaiting-approval',
      },
    ]);
    // The pending listing never carries the client's state or PKCE challenge.
    expect(JSON.stringify(listed)).not.toContain('client-state-1');
    expect(JSON.stringify(listed)).not.toContain(challenge);
    // Sign-in before approval refuses.
    expect((await login(f, page.handle, 'AAAAA-AAAAA-AAAAA-AAAAA')).reply.status).toBe(403);
    const approved = await f.admin('oauth.approve', { request: page.requestId });
    expect(approved.approvalCode).toMatch(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}$/);
    expect(approved.request.state).toBe('approved');
    const signed = await login(f, page.handle, approved.approvalCode.toLowerCase());
    expect(signed.reply.status).toBe(200);
    expect(signed.reply.text).toContain('all current and future explicitly registered repositories');
    expect(signed.reply.text).toContain('no administration and no execution');
    expect(signed.reply.headers.get('referrer-policy')).toBe('same-origin');
    expect(signed.reply.headers.get('set-cookie')).toMatch(/^ork_oauth_session=[A-Za-z0-9_-]{43}; Path=\/oauth; HttpOnly; SameSite=Strict; Max-Age=600$/);
    expect((await f.admin('oauth.pending')).pending[0].state).toBe('signed-in');
  });

  it('mismatch, replay, denial, expiry and restart each refuse; no grant is created', async () => {
    const f = await fixture();
    const a = await open(f, authorizeUrl(f, defaults(f, pkce().challenge, { state: 'a' })));
    const b = await open(f, authorizeUrl(f, defaults(f, pkce().challenge, { state: 'b' })));
    const codeA = (await f.admin('oauth.approve', { request: a.requestId })).approvalCode;
    const codeB = (await f.admin('oauth.approve', { request: b.requestId })).approvalCode;
    // Mismatch: A's code on B's page; a signed request altered, or carrying another request's signature.
    expect((await login(f, b.handle, codeA)).reply.status).toBe(403);
    const altered = new URLSearchParams(b.handle);
    altered.set('scope', 'ork:read');
    expect((await login(f, altered.toString(), codeB)).reply.status).toBe(400);
    const swapped = new URLSearchParams(a.handle);
    swapped.set('sig', new URLSearchParams(b.handle).get('sig')!);
    expect((await login(f, swapped.toString(), codeA)).reply.status).toBe(400);
    expect((await send(`${f.issuer}/oauth/login?${altered}`)).status).toBe(400);
    // A from another origin, or with no Origin, refuses before anything is checked.
    const crossSite = await send(`${f.issuer}/oauth/login`, { ...form({ request: a.handle, approval_code: codeA }), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' } });
    expect(crossSite.status).toBe(403);
    const nullOrigin = await send(`${f.issuer}/oauth/login`, { ...form({ request: a.handle, approval_code: codeA }), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'null' } });
    expect(nullOrigin.status).toBe(403);
    // Success, then replay of the same code.
    const signedA = await login(f, a.handle, codeA);
    expect(signedA.reply.status).toBe(200);
    expect((await login(f, a.handle, codeA)).reply.status).toBe(403);
    // A's session cannot consent for B, a wrong CSRF cannot consent for A.
    const signedB = await login(f, b.handle, codeB);
    expect((await consent(f, b.handle, signedA.cookie, signedB.csrf!, 'read')).status).toBe(403);
    expect((await consent(f, a.handle, signedA.cookie, signedB.csrf!, 'read')).status).toBe(403);
    expect((await consent(f, a.handle, null, signedA.csrf!, 'read')).status).toBe(403);
    // Denial in the consent page: access_denied back to the client, no grant.
    const denied = await consent(f, a.handle, signedA.cookie, signedA.csrf!, 'deny');
    expect(denied.status).toBe(303);
    expect(Object.fromEntries(new URL(denied.headers.get('location')!).searchParams)).toMatchObject({ error: 'access_denied', state: 'a', iss: f.issuer });
    expect((await consent(f, a.handle, signedA.cookie, signedA.csrf!, 'read')).status).toBe(400);
    // Owner denial over IPC.
    const c = await open(f, authorizeUrl(f, defaults(f, pkce().challenge)));
    const codeC = (await f.admin('oauth.approve', { request: c.requestId })).approvalCode;
    await f.admin('oauth.deny', { request: c.requestId });
    expect((await login(f, c.handle, codeC)).reply.status).toBe(400);
    // Five wrong codes cancel a request.
    const d = await open(f, authorizeUrl(f, defaults(f, pkce().challenge)));
    const codeD = (await f.admin('oauth.approve', { request: d.requestId })).approvalCode;
    for (let i = 0; i < 5; i += 1) expect((await login(f, d.handle, 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ')).reply.status).toBe(403);
    expect((await login(f, d.handle, codeD)).reply.status).toBe(400);
    // Expiry: ten minutes, by the clock.
    const e = await open(f, authorizeUrl(f, defaults(f, pkce().challenge)));
    const codeE = (await f.admin('oauth.approve', { request: e.requestId })).approvalCode;
    advance(10 * 60 * 1000);
    expect((await login(f, e.handle, codeE)).reply.status).toBe(400);
    await expect(f.admin('oauth.approve', { request: e.requestId })).rejects.toMatchObject({ code: 'ORK_NOT_FOUND' });
    // Restart: every pending request and approval is gone.
    const g = await open(f, authorizeUrl(f, defaults(f, pkce().challenge)));
    const codeG = (await f.admin('oauth.approve', { request: g.requestId })).approvalCode;
    const h = await restart(f);
    expect((await h.admin('oauth.pending')).pending).toEqual([]);
    expect((await login(h, g.handle, codeG)).reply.status).toBe(400);
    expect((await h.admin('oauth.grants.list')).grants).toEqual([]);
    // Codes never reach a log or a stored byte.
    for (const code of [codeA, codeB, codeC, codeD, codeE, codeG]) {
      expect(everyLogLine(h)).not.toContain(code);
      expect(everyStoredByte(h)).not.toContain(code);
      expect(everyStoredByte(h)).not.toContain(code.replace(/-/g, ''));
    }
  });
});

// ── 3. lifetimes, scopes, codes and refresh ──────────────────────────

describe.skipIf(!READY)('codes, tokens and lifetimes: single use, PKCE, exact redirect, one-hour access, thirty-day sliding refresh, zero grace', () => {
  it('a code is single use, bound to its client, redirect and PKCE verifier, and lives ten minutes; its replay revokes what it issued', async () => {
    const f = await fixture();
    const other = await f.admin('oauth.clients.register', { name: 'other-client', redirectUris: [REDIRECT] });
    const codeFor = async (): Promise<{ code: string; verifier: string }> => {
      const { verifier, challenge } = pkce();
      const page = await open(f, authorizeUrl(f, defaults(f, challenge)));
      const approved = await f.admin('oauth.approve', { request: page.requestId });
      const signed = await login(f, page.handle, approved.approvalCode);
      const back = await consent(f, page.handle, signed.cookie, signed.csrf!, 'read-write');
      return { code: new URL(back.headers.get('location')!).searchParams.get('code')!, verifier };
    };
    const exchange = (code: string, verifier: string, extra: Record<string, string> = {}) =>
      token(f, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: f.client.clientId, ...extra });

    // The provider's own refusals (its codes, recorded as it answers them); each leaves the code spent.
    for (const [label, extra, expected] of [
      ['wrong verifier', { code_verifier: b64url(randomBytes(32)) }, ['invalid_request', 'invalid_grant']],
      ['wrong redirect', { redirect_uri: OTHER_REDIRECT }, ['invalid_request', 'invalid_grant']],
      ['other client', { client_id: other.clientId }, ['invalid_request', 'invalid_grant', 'invalid_client']],
      ['wrong audience', { resource: 'https://atc.example/mcp' }, ['invalid_target']],
      ['unknown client', { client_id: `orkc-${'1'.repeat(32)}` }, ['invalid_client', 'invalid_request', 'invalid_grant']],
    ] as const) {
      const { code, verifier } = await codeFor();
      const reply = await exchange(code, verifier, extra);
      expect(reply.status, `${label}: ${reply.text}`).toBeGreaterThanOrEqual(400);
      expect(reply.status, label).toBeLessThan(500);
      expect(expected as readonly string[], `${label}: ${reply.text}`).toContain(reply.json.error);
      expect(reply.json.access_token, label).toBeUndefined();
      // The code cannot be used afterwards, even correctly.
      expect((await exchange(code, verifier)).json.access_token, label).toBeUndefined();
    }
    const late = await codeFor();
    advance(CODE_TTL_MS + 1000);
    expect((await exchange(late.code, late.verifier)).json).toMatchObject({ error: 'invalid_grant' });

    const good = await codeFor();
    const first = await exchange(good.code, good.verifier);
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'ork:read ork:write offline_access' });
    // Opaque, 256-bit, stored only as a SHA-256 hash.
    expect(first.json.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.json.refresh_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect((await tool(f, first.json.access_token, 'ork_list_graphs', {})).env.ok).toBe(true);
    // Replay: refused, and everything that code issued is revoked at once.
    expect((await exchange(good.code, good.verifier)).json.error).toBe('invalid_grant');
    expect((await rpc(f, first.json.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: first.json.refresh_token, client_id: f.client.clientId })).json.error).toBe('invalid_grant');
    expect(providerRows(f, 'oauthAccessToken').filter((r) => r.token === createHash('sha256').update(first.json.access_token).digest('hex'))).toEqual([]);
  });

  it('access lasts one hour; refresh rotates with zero reuse grace and slides thirty days from each rotation', async () => {
    const f = await fixture();
    const t0 = Date.now();
    const first = await authorizeAll(f);
    expect((await tool(f, first.access, 'ork_list_graphs', {})).env.ok).toBe(true);
    vi.setSystemTime(t0 + ACCESS_TOKEN_TTL_MS - 1000);
    expect((await tool(f, first.access, 'ork_list_graphs', {})).env.ok).toBe(true);
    vi.setSystemTime(t0 + ACCESS_TOKEN_TTL_MS);
    expect((await rpc(f, first.access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);

    // Day 29: rotate. The old refresh token is spent; the new one runs thirty days from now.
    vi.setSystemTime(t0 + 29 * 24 * 3600 * 1000);
    const rotated = await token(f, { grant_type: 'refresh_token', refresh_token: first.refresh, client_id: f.client.clientId, resource: `${f.issuer}/mcp` });
    expect(rotated.status, rotated.text).toBe(200);
    expect(rotated.json.refresh_token).not.toBe(first.refresh);
    const rows = providerRows(f, 'oauthRefreshToken');
    expect(rows.filter((r) => r.revoked == null)).toHaveLength(1);
    const newest = rows.find((r) => r.revoked == null)!;
    expect(Date.parse(newest.expiresAt)).toBe(Date.now() + REFRESH_TOKEN_TTL_MS);
    // Day 58: past the first refresh token's thirty days, inside the rotated one's.
    vi.setSystemTime(t0 + 58 * 24 * 3600 * 1000);
    const again = await token(f, { grant_type: 'refresh_token', refresh_token: rotated.json.refresh_token, client_id: f.client.clientId });
    expect(again.status, again.text).toBe(200);
    expect((await tool(f, again.json.access_token, 'ork_list_graphs', {})).env.ok).toBe(true);
    // An unused refresh token expires thirty days after its issue.
    advance(REFRESH_TOKEN_TTL_MS + 1000);
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: again.json.refresh_token, client_id: f.client.clientId })).json).toMatchObject({
      error: 'invalid_grant',
    });
  });

  it('a replayed refresh token is refused immediately and revokes its whole family', async () => {
    const f = await fixture();
    const first = await authorizeAll(f);
    const rotated = await token(f, { grant_type: 'refresh_token', refresh_token: first.refresh, client_id: f.client.clientId });
    expect(rotated.status).toBe(200);
    expect((await tool(f, rotated.json.access_token, 'ork_list_graphs', {})).env.ok).toBe(true);
    // Zero grace: the very next presentation of the spent token is a replay.
    const replay = await token(f, { grant_type: 'refresh_token', refresh_token: first.refresh, client_id: f.client.clientId });
    expect([replay.status, replay.json.error]).toEqual([400, 'invalid_grant']);
    // The family is gone: the rotated access and refresh tokens too.
    expect((await rpc(f, rotated.json.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: rotated.json.refresh_token, client_id: f.client.clientId })).json.error).toBe('invalid_grant');
    // The grant itself stands: a new owner-approved authorization still works.
    const fresh = await authorizeAll(f);
    expect((await tool(f, fresh.access, 'ork_list_graphs', {})).env.ok).toBe(true);
    // Refresh never widens or changes scope; another client cannot use the token.
    const read = await authorizeAll(f, { scope: 'ork:read offline_access', decision: 'read' });
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: read.refresh, client_id: f.client.clientId, scope: 'ork:read ork:write' })).json.error).toBe('invalid_scope');
    const other = await f.admin('oauth.clients.register', { name: 'other-client', redirectUris: [REDIRECT] });
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: read.refresh, client_id: other.clientId })).json.error).toBe('invalid_grant');
    expect((await token(f, { grant_type: 'client_credentials', client_id: f.client.clientId })).json.error).toBe('unsupported_grant_type');
    expect((await token(f, { grant_type: 'password', client_id: f.client.clientId, username: 'x', password: 'y' })).json.error).toBe('unsupported_grant_type');
  });

  it('write requires read; consent chooses the tier; a read grant cannot write through MCP', async () => {
    const f = await fixture();
    // Only read requested: read/write cannot be chosen.
    const { challenge } = pkce();
    const page = await open(f, authorizeUrl(f, defaults(f, challenge, { scope: 'ork:read' })));
    const approved = await f.admin('oauth.approve', { request: page.requestId });
    const signed = await login(f, page.handle, approved.approvalCode);
    expect(signed.reply.text).not.toContain('value="read-write"');
    expect((await consent(f, page.handle, signed.cookie, signed.csrf!, 'read-write')).status).toBe(403);
    // Read and write requested, read chosen: a read grant.
    const read = await authorizeAll(f, { decision: 'read' });
    expect(read.tokens.scope).toBe('ork:read offline_access');
    expect((await f.admin('oauth.grants.list')).grants.find((g: any) => g.grantId === read.grantId)).toMatchObject({ tier: 'read', scopes: ['ork:read'] });
    const head = headOf(f);
    const write = await tool(f, read.access, 'ork_create', createArgs(f));
    expect(write.env.error.code).toBe('ORK_SCOPE_DENIED');
    expect(headOf(f)).toBe(head);
    expect((await tool(f, read.access, 'ork_list_graphs', {})).env.ok).toBe(true);
    // A read grant reads publication status: health only, nothing recorded, nothing committed.
    const status = (await tool(f, read.access, 'ork_publication_status', { graphId: f.graphId })).env;
    expect(status.ok).toBe(true);
    expect(status.receipt).toBeUndefined();
    expect(Object.keys(status.result).sort()).toEqual(['acceptedRevision', 'publication', 'recovery']);
    expect(Object.keys(status.result.recovery).every((k: string) => ['state', 'upToDate', 'failures', 'reason', 'retryAt', 'lastAttemptAt', 'lastRecoverable'].includes(k))).toBe(true);
    expect(status.result.recovery).not.toHaveProperty('target');
    expect(headOf(f)).toBe(head);
  });
});

// ── 4. the approved connector principal reads and edits through the shared GraphService ──

class FixtureOAuthProvider implements OAuthClientProvider {
  saved: OAuthTokens | undefined;
  verifier = '';
  authorizationUrl: URL | null = null;
  constructor(
    private readonly clientId: string,
    private readonly redirect: string,
  ) {}
  get redirectUrl(): string {
    return this.redirect;
  }
  get clientMetadata(): OAuthClientMetadata {
    return { redirect_uris: [this.redirect], client_name: 'fixture', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
  }
  clientInformation(): OAuthClientInformationMixed {
    return { client_id: this.clientId };
  }
  tokens(): OAuthTokens | undefined {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens): void {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }
  codeVerifier(): string {
    return this.verifier;
  }
}

describe.skipIf(!READY)('an approved disposable connector reads and edits through the shared GraphService', () => {
  it('the pinned SDK client discovers, is approved by the owner, consents, lists tools, reads and edits; HTTP sees the same graph', async () => {
    const f = await fixture();
    // A node made over HTTP with a named key.
    const made = await viaHttp(f, f.writer.token, 'create', { expectGeneration: f.generation, operationId: randomUUID(), type: 'feature', title: 'Shared', body: 'from the CLI' });
    const nodeId = made.json.result.nodeId as string;

    const provider = new FixtureOAuthProvider(f.client.clientId, REDIRECT);
    const connect = async (): Promise<Client> => {
      const client = new Client({ name: 'fixture-connector', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${f.issuer}${MCP_PATH}`), { authProvider: provider }));
      return client;
    };
    // First contact: 401 → discovery → the SDK builds the authorization URL (S256, resource) and stops for the browser.
    const transport = new StreamableHTTPClientTransport(new URL(`${f.issuer}${MCP_PATH}`), { authProvider: provider });
    await expect(new Client({ name: 'fixture-connector', version: '0' }).connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
    const url = provider.authorizationUrl!;
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: f.client.clientId,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge_method: 'S256',
      resource: `${f.issuer}/mcp`,
      scope: 'ork:read ork:write offline_access',
    });
    // The browser: the owner approves this exact request privately and consents to read/write.
    const page = await open(f, url.toString());
    const approved = await f.admin('oauth.approve', { request: page.requestId });
    const signed = await login(f, page.handle, approved.approvalCode);
    const back = await consent(f, page.handle, signed.cookie, signed.csrf!, 'read-write');
    const code = new URL(back.headers.get('location')!).searchParams.get('code')!;
    // The grant is durable before any tool call can be admitted.
    const [grant] = (await f.admin('oauth.grants.list')).grants;
    expect(grant).toMatchObject({ clientId: f.client.clientId, actorId: f.client.actorId, tier: 'read-write', revokedAt: null, issuer: f.issuer, resource: `${f.issuer}/mcp` });
    expect(providerRows(f, 'oauthAccessToken')).toEqual([]);
    expect(providerRows(f, 'oauthConsent')).toEqual([expect.objectContaining({ referenceId: grant.grantId, clientId: f.client.clientId })]);
    await transport.finishAuth(code);
    expect(provider.saved?.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(provider.saved?.refresh_token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const client = await connect();
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([
      'ork_activity_log', 'ork_backlinks', 'ork_body', 'ork_capabilities', 'ork_create', 'ork_export', 'ork_frontier', 'ork_info',
      'ork_list', 'ork_list_graphs', 'ork_node_history', 'ork_operation_status', 'ork_publication_status', 'ork_read_asset', 'ork_read_layout', 'ork_read_prompt',
      'ork_resolve', 'ork_search', 'ork_set_body', 'ork_snapshot', 'ork_sync',
      'ork_claim', 'ork_claim_info', 'ork_closeout', 'ork_force_release', 'ork_release',
      'ork_add_types', 'ork_adopt_seed_types', 'ork_write_layout',
      'ork_set_title', 'ork_set_status', 'ork_set_parent', 'ork_retype', 'ork_add_edge', 'ork_remove_edge',
      'ork_set_bindings', 'ork_set_meta', 'ork_archive', 'ork_restore',
    ].sort());
    const body = (await client.callTool({ name: 'ork_body', arguments: { graphId: f.graphId, nodeId } })) as any;
    expect(body.structuredContent.result.body).toBe('from the CLI');
    const operationId = randomUUID();
    const edited = (await client.callTool({
      name: 'ork_set_body',
      arguments: { graphId: f.graphId, expectGeneration: f.generation, operationId, nodeId, body: 'edited by the connector', expectBodyVersion: bodyVersion('from the CLI') },
    })) as any;
    expect(edited.structuredContent.receipt).toMatchObject({ state: 'committed', changed: true });
    // The same GraphService: the CLI's key reads the edit, the receipt names the connector's actor and grant.
    const read = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/body`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.reader.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId }),
    });
    expect(read.json.result.body).toBe('edited by the connector');
    expect(journal(f, operationId)).toMatchObject({ actor_id: f.client.actorId, credential_id: grant.grantId, committing_credential_id: grant.grantId, phase: 'committed' });
    const receipt = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${operationId}`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    expect(receipt.json.result.receipt).toMatchObject({ operationId, state: 'committed' });
    const audit = f.service.keys.audit().filter((a) => typeof a.detail === 'string' && (a.detail as string).includes(operationId));
    expect(audit).toEqual([expect.objectContaining({ action: 'graph.setBody', outcome: 'succeeded', actor_id: f.client.actorId, credential_id: grant.grantId })]);
    await client.close();
  });

  it('no OAuth token reaches the HTTP API, no named key reaches the connector, and a token never outlives a change of issuer', async () => {
    const f = await fixture();
    const { access } = await authorizeAll(f);
    // Audience: the HTTP v1 API is not the MCP resource.
    const viaApi = await send(`${f.service.http.url}/v1/graphs`, { headers: { authorization: `Bearer ${access}` } });
    expect([viaApi.status, viaApi.json.error.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    // A named key is not an OAuth carrier.
    expect((await rpc(f, f.writer.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    // A token shaped like ours but not issued here.
    expect((await rpc(f, b64url(randomBytes(32)), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    // Nor is a refresh token an access token.
    expect((await rpc(f, (await authorizeAll(f)).refresh, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    // Wrong issuer: the same state served under another issuer refuses every earlier token and grant.
    const port = await freePort();
    const g = await restart(f, (o) => ({ ...o, connector: { ...o.connector!, issuer: `http://127.0.0.1:${port}`, port } }));
    const moved = { ...g, issuer: `http://127.0.0.1:${port}` };
    expect((await rpc(moved, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
  });
});

// ── 5. grant revocation and the Ork cutoff ───────────────────────────

describe.skipIf(!READY)('revoking the Ork grant cuts off unexpired carriers at the service boundary', () => {
  it('denies the next request at once, even when provider token cleanup never runs', async () => {
    const f = await fixture({ skipTokenCleanup: true });
    const { access, refresh, grantId } = await authorizeAll(f);
    expect((await tool(f, access, 'ork_list_graphs', {})).env.ok).toBe(true);
    const revoked = await f.admin('oauth.grants.revoke', { grant: grantId });
    expect(revoked.grant).toMatchObject({ grantId, revokedReason: 'revoked' });
    // Cleanup never ran: every token row is still unrevoked and unexpired.
    expect(providerRows(f, 'oauthAccessToken').map((r) => r.referenceId)).toEqual([grantId]);
    expect(providerRows(f, 'oauthRefreshToken').every((r) => r.revoked == null)).toBe(true);
    const denied = await rpc(f, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect([denied.status, denied.json.error.data.code]).toEqual([401, 'ORK_UNAUTHENTICATED']);
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: refresh, client_id: f.client.clientId })).json.error).toBe('invalid_grant');
    // Audited in the OAuth state and mirrored into the service trail with its recovery obligation.
    expect(oauthRows(f, 'oauth_audit').filter((r) => r.action === 'oauth.grant.revoke')).toHaveLength(1);
    expect(f.service.keys.audit().filter((a) => a.action === 'oauth.grant.revoke')).toEqual([expect.objectContaining({ credential_id: grantId, outcome: 'succeeded' })]);
    // With cleanup, the rows follow too — but the cutoff never waited for it.
    const g = await fixture();
    const second = await authorizeAll(g);
    await g.admin('oauth.grants.revoke', { grant: second.grantId });
    expect(providerRows(g, 'oauthAccessToken').filter((r) => r.referenceId === second.grantId)).toEqual([]);
    expect(providerRows(g, 'oauthRefreshToken').filter((r) => r.referenceId === second.grantId)).toEqual([]);
  });

  it('a write queued before the revocation is rejected without a graph write; one already committing finishes, audited, and is not delivered', async () => {
    const f = await fixture({ skipTokenCleanup: true });
    const { access, grantId } = await authorizeAll(f);
    const created = await tool(f, access, 'ork_create', createArgs(f));
    const nodeId = created.env.result.nodeId as string;
    const head = headOf(f);

    // Revocation enters the gate first.
    const early = { graphId: f.graphId, expectGeneration: f.generation, operationId: randomUUID(), nodeId, body: 'too late', expectBodyVersion: bodyVersion('first draft') };
    const queued = f.control.hold('commit', 'queued', early.operationId);
    const refused = tool(f, access, 'ork_set_body', early);
    await queued.reached;
    await f.admin('oauth.grants.revoke', { grant: grantId });
    queued.release();
    const answer = await refused;
    // The call was admitted before the revocation, so its refusal is a tool error, not a protocol 401.
    expect(answer.env.error.code).toBe('ORK_UNAUTHENTICATED');
    expect(headOf(f)).toBe(head);
    expect(journal(f, early.operationId)).toMatchObject({ phase: 'rejected', error_code: 'ORK_UNAUTHENTICATED', committing_credential_id: null });

    // The transition enters first: the write finishes and is audited; its answer is withheld.
    const second = await authorizeAll(f);
    const late = { graphId: f.graphId, expectGeneration: f.generation, operationId: randomUUID(), nodeId, body: 'checked in time', expectBodyVersion: bodyVersion('first draft') };
    const transitioned = f.control.hold('commit', 'transitioned', late.operationId);
    const committing = tool(f, second.access, 'ork_set_body', late);
    await transitioned.reached;
    expect(journal(f, late.operationId)).toMatchObject({ phase: 'committing', committing_credential_id: second.grantId });
    const revokeQueued = f.control.hold('revoke', 'queued');
    const revocation = f.admin('oauth.grants.revoke', { grant: second.grantId });
    await revokeQueued.reached;
    revokeQueued.release();
    transitioned.release();
    const delivered = await committing;
    expect(delivered.env.error.code).toBe('ORK_UNAUTHENTICATED');
    expect(JSON.stringify(delivered.env)).not.toContain('checked in time');
    await revocation;
    const entered = f.control.log.filter((e) => e.point === 'entered').map((e) => `${e.kind}:${e.label}`);
    expect(entered.indexOf(`commit:${late.operationId}`)).toBeLessThan(entered.lastIndexOf('revoke:oauth-grant-revoke'));
    expect(journal(f, late.operationId)).toMatchObject({ phase: 'committed', changed: 1n, committing_credential_id: second.grantId });
    expect(headOf(f)).not.toBe(head);
    const audit = f.service.keys.audit().filter((a) => typeof a.detail === 'string' && (a.detail as string).includes(late.operationId));
    expect(audit).toEqual([expect.objectContaining({ action: 'graph.setBody', outcome: 'succeeded', actor_id: f.client.actorId, credential_id: second.grantId })]);
    // The receipt stays readable to a currently authorized reader.
    const receipt = await send(`${f.service.http.url}/v1/graphs/${f.graphId}/operations/${late.operationId}`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    expect(receipt.json.result.receipt).toMatchObject({ state: 'committed', changed: true });
    // And the carrier is refused from now on.
    expect((await rpc(f, second.access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
  });

  it('revoking a client revokes every grant it holds and cancels its pending requests', async () => {
    const f = await fixture({ skipTokenCleanup: true });
    const one = await authorizeAll(f);
    const two = await authorizeAll(f, { decision: 'read' });
    const pending = await open(f, authorizeUrl(f, defaults(f, pkce().challenge)));
    const result = await f.admin('oauth.clients.revoke', { client: 'xoji' });
    expect(result.revokedGrants.sort()).toEqual([one.grantId, two.grantId].sort());
    for (const access of [one.access, two.access]) expect((await rpc(f, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await f.admin('oauth.pending')).pending).toEqual([]);
    expect((await send(authorizeUrl(f, defaults(f, pkce().challenge)))).status).toBe(400);
    await expect(f.admin('oauth.approve', { request: pending.requestId })).rejects.toMatchObject({ code: 'ORK_NOT_FOUND' });
  });
});

// ── 6. protected OAuth state ─────────────────────────────────────────

describe.skipIf(!READY)('tokens and codes are hash-stored in separate private OAuth state under its own witness', () => {
  it('stores only hashes, in its own database and witness, and no secret reaches a log', async () => {
    const f = await fixture();
    const { access, refresh, tokens } = await authorizeAll(f);
    const rotated = await token(f, { grant_type: 'refresh_token', refresh_token: refresh, client_id: f.client.clientId });
    expect(readdirSync(f.roots.home)).toContain(OAUTH_DB);
    expect(readdirSync(join(f.roots.hostState, 'witness')).sort()).toEqual(['oauth.witness.json', 'service.witness.json']);
    const witness = JSON.parse(readFileSync(join(f.roots.hostState, 'witness', 'oauth.witness.json'), 'utf8'));
    expect(witness).toMatchObject({ kind: 'oauth', incarnation: f.service.managed.oauth!.expected.incarnation, committed: true });
    expect(witness.incarnation).not.toBe(f.service.managed.metadata.expected.incarnation);
    for (const model of ['oauthAccessToken', 'oauthRefreshToken']) for (const row of providerRows(f, model)) expect(row.token).toMatch(/^[0-9a-f]{64}$/);
    for (const row of providerRows(f, 'session')) expect(row.token).toMatch(/^[0-9a-f]{64}$/);
    const secrets = [access, refresh, tokens.access_token, rotated.json.access_token, rotated.json.refresh_token];
    const stored = everyStoredByte(f);
    const logged = everyLogLine(f);
    for (const secret of secrets) {
      expect(stored).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    // Nothing OAuth enters the service metadata a recovery export reads, beyond mirrored non-secret audit.
    const tables = f.service.managed.metadata.read((db) => db.query("select name from sqlite_master where type = 'table'").all()).map((r: any) => r.name);
    expect(tables.filter((t: string) => /oauth/.test(t))).toEqual([]);
    for (const secret of secrets) expect(JSON.stringify(f.service.keys.recoveryRecords())).not.toContain(secret);
    // Connector logs are route templates and codes, never a query, form or cookie.
    expect(f.logs.connector.map((r) => r.route).every((r) => /^(\/\.well-known\/[a-z-]+|\/oauth\/(login|consent)|\/oauth2\/(authorize|token)|unmatched)$/.test(r))).toBe(true);
    expect(logged).not.toContain('client-state-1');
    expect(logged).not.toContain('ork_oauth_session');
  });

  it('a witness failure closes OAuth credential admission only; restart holds it in maintenance until validated re-enrollment keeps every client and grant', async () => {
    let failing = false;
    const f = await fixture({
      oauthFaults: {
        witness: {
          afterRename: () => {
            if (failing) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
          },
        },
      },
    });
    const { access } = await authorizeAll(f);
    expect((await tool(f, access, 'ork_list_graphs', {})).env.ok).toBe(true);
    const page = await open(f, authorizeUrl(f, defaults(f, pkce().challenge)));
    failing = true;
    await expect(f.admin('oauth.approve', { request: page.requestId })).rejects.toMatchObject({ code: 'ORK_RECOVERY_REQUIRED' });
    failing = false;
    // OAuth admission is closed: carriers refuse, the token endpoint refuses, OAuth administration refuses.
    const refused = await rpc(f, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect([refused.status, refused.json.error.data.code]).toEqual([503, 'ORK_UNAVAILABLE']);
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: 'x', client_id: f.client.clientId })).status).toBe(503);
    await expect(f.admin('oauth.grants.list')).rejects.toMatchObject({ code: 'ORK_UNAVAILABLE' });
    expect(f.service.connectorStatus()).toMatchObject({ state: 'unavailable', hosted: false });
    expect(f.service.managed.diagnosis().oauth?.state).toBe('maintenance');
    // Named keys and the graph are untouched.
    const read = await send(`${f.service.http.url}/v1/graphs`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    expect(read.status).toBe(200);
    expect(f.service.managed.state).toBe('ready');

    // Restart: the OAuth state does not match its witness — maintenance, no connector; the service itself is ready.
    await f.service.stop();
    const restarted = await startApiService(f.options);
    expect(restarted.service).not.toBeNull();
    running.push(restarted.service!);
    expect(restarted.diagnosis.state).toBe('ready');
    expect(restarted.diagnosis.oauth?.state).toBe('maintenance');
    expect(restarted.service!.connector).toBeNull();
    expect(restarted.service!.connectorStatus()).toMatchObject({ state: 'unavailable' });
    await restarted.service!.stop();
    // The witness leads by one never-acknowledged transaction: the database is exactly the state before it.
    const inspected = inspectOAuthState(f.roots);
    expect(inspected).toMatchObject({ classification: 'witness-leads', permits: 'reenroll', boundToService: true });
    const found = inspected.database!;
    // The operator names the state they validated; any other state refuses, changing nothing.
    expect(() => reenrollOAuthValidated(f.roots, { incarnation: found.incarnation, sequence: found.sequence, digest: '0'.repeat(64) })).toThrow(
      expect.objectContaining({ code: 'ORK_RECOVERY_REQUIRED' }),
    );
    const reenrolled = reenrollOAuthValidated(f.roots, { incarnation: found.incarnation, sequence: found.sequence, digest: found.digest });
    expect(reenrolled).toMatchObject({ classification: 'consistent', permits: 'reenroll' });
    expect(reenrolled.database!.incarnation).toBe(found.incarnation);
    expect(reenrolled.database!.sequence).toBeGreaterThan(inspected.witness!.sequence);
    const fresh = await startApiService(f.options);
    running.push(fresh.service!);
    expect(fresh.diagnosis.oauth?.state).toBe('ready');
    expect(fresh.service!.connectorStatus().state).toBe('serving');
    const g = { ...f, service: fresh.service! };
    // The same state: the client, the grant and its unexpired token all work again.
    expect((await g.admin('oauth.clients.list')).clients.map((c: any) => c.clientId)).toEqual([f.client.clientId]);
    expect((await g.admin('oauth.grants.list')).grants).toHaveLength(1);
    expect((await tool(g, access, 'ork_list_graphs', {})).env.ok).toBe(true);
    expect(oauthRows(g, 'oauth_audit').map((r) => r.action)).toContain('oauth.reenroll:witness-leads');
  });

  it('a write to the OAuth database by another connection closes its admission at the next check', async () => {
    const f = await fixture({ skipTokenCleanup: true });
    const { access, grantId } = await authorizeAll(f);
    await f.admin('oauth.grants.revoke', { grant: grantId });
    // Someone un-revokes the grant behind the service's back.
    const rogue = new Database(join(f.roots.home, OAUTH_DB));
    rogue.run('update ork_grant set revoked_at = null, revoked_reason = null');
    rogue.close();
    const reply = await rpc(f, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(reply.status).not.toBe(200);
    expect(f.service.managed.oauth!.admission.open).toBe(false);
    expect((await rpc(f, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json.error.data.code).toBe('ORK_UNAVAILABLE');
      // At restart its state is not one the witness vouches for: re-enrollment refuses; only replacement remains,
    // which keeps the old files aside and reissues authentication.
    await f.service.stop();
    const inspected = inspectOAuthState(f.roots);
    expect(inspected).toMatchObject({ classification: 'mismatch', permits: 'replace' });
    expect(() =>
      reenrollOAuthValidated(f.roots, { incarnation: inspected.database!.incarnation, sequence: inspected.database!.sequence, digest: inspected.database!.digest }),
    ).toThrow(expect.objectContaining({ code: 'ORK_RECOVERY_REQUIRED' }));
    // Every file set aside is preserved byte for byte. The database and its witness are never empty; SQLite's
    // -wal and -shm may legitimately be empty (a checkpointed WAL), and are preserved as they were.
    const witnessPath = join(f.roots.hostState, 'witness', 'oauth.witness.json');
    const before = new Map<string, Buffer>();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = join(f.roots.home, `${OAUTH_DB}${suffix}`);
      if (existsSync(path)) before.set(suffix, readFileSync(path));
    }
    before.set('witness', readFileSync(witnessPath));
    expect(before.get('')!.length).toBeGreaterThan(0);
    expect(before.get('witness')!.length).toBeGreaterThan(0);
    const replaced = replaceOAuthState({ ...f.roots, reason: 'out-of-band write in test' });
    const origin = (file: string): string =>
      file.includes('oauth.witness.superseded-') ? 'witness' : (['-wal', '-shm', '-journal'].find((suffix) => file.endsWith(suffix)) ?? '');
    expect(replaced.superseded.map(origin).sort()).toEqual([...before.keys()].sort());
    for (const file of replaced.superseded) expect(readFileSync(file).equals(before.get(origin(file))!), file).toBe(true);
    const fresh = await startApiService(f.options);
    running.push(fresh.service!);
    const g = { ...f, service: fresh.service! };
    expect((await g.admin('oauth.clients.list')).clients).toEqual([]);
    expect((await rpc(g, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
  });

  it('without an initialized OAuth state nothing is served and nothing is invented', async () => {
    const f = await fixture({ initOAuth: false });
    expect(f.service.connector).toBeNull();
    expect(f.service.connectorStatus()).toMatchObject({ state: 'unavailable', hosted: false, reason: expect.stringMatching(/not initialized/) });
    await expect(f.admin('oauth.pending')).rejects.toMatchObject({ code: 'ORK_UNAVAILABLE' });
    // Not configured at all: no OAuth administration, and the HTTP ingress serves no /mcp.
    const g = await restart(f, (o) => ({ ...o, connector: undefined }));
    expect(g.service.connectorStatus()).toEqual({ state: 'not-configured', hosted: false });
    expect((await send(`${g.service.http.url}${MCP_PATH}`, { method: 'POST', headers: mcpHeaders(f.writer.token), body: '{}' })).status).toBe(404);
  });
});

describe.skipIf(!READY)('the OAuth state is initialized, inspected and replaced only in explicit maintenance', () => {
  it('initializes beside a stopped, consistent service only, once; never while the service holds it', async () => {
    const base = join(box, `m${(n += 1)}`);
    mkdirSync(base, { mode: 0o700 });
    const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
    mkdirSync(roots.home, { mode: 0o700 });
    mkdirSync(roots.hostState, { mode: 0o700 });
    expect(() => initializeOAuthState(roots)).toThrow(expect.objectContaining({ code: 'ORK_NOT_INITIALIZED' }));
    initializeManagedService(roots);
    expect(inspectOAuthState(roots)).toMatchObject({ enrolled: false, classification: 'absent' });
    const made = initializeOAuthState(roots);
    expect(made).toMatchObject({ sequence: 1, superseded: [] });
    expect(() => initializeOAuthState(roots)).toThrow(expect.objectContaining({ code: 'ORK_ALREADY_INITIALIZED' }));
    expect(inspectOAuthState(roots)).toMatchObject({ enrolled: true, classification: 'consistent', boundToService: true, databaseFileDrift: [] });
    const f = await fixture();
    expect(() => replaceOAuthState({ ...f.roots, reason: 'while running' })).toThrow(expect.objectContaining({ code: 'ORK_HOST_STATE_HELD' }));
    expect(() => replaceOAuthState({ ...f.roots, reason: ' ' })).toThrow(expect.objectContaining({ code: 'ORK_VALIDATION' }));
  });

  it('a verified restore of the service metadata leaves no OAuth grant usable until the OAuth state is replaced', async () => {
    const f = await fixture();
    const { access } = await authorizeAll(f);
    await f.service.stop();
    const copy = join(box, `restore-${(n += 1)}.db`);
    const src = new Database(join(f.roots.home, 'service.db'), { readonly: true });
    src.run(`vacuum into '${copy}'`);
    const digest = protectedStateDigest(src, 'service');
    src.close();
    restoreVerified({ ...f.roots }, { source: copy, expectDigest: digest });
    expect(inspectOAuthState(f.roots)).toMatchObject({ classification: 'consistent', boundToService: false });
    const after = await startApiService(f.options);
    expect(after.service).not.toBeNull();
    running.push(after.service!);
    expect(after.diagnosis.oauth).toMatchObject({ state: 'maintenance', reasons: [expect.objectContaining({ message: expect.stringMatching(/another service database incarnation/) })] });
    expect(after.service!.connector).toBeNull();
    await after.service!.stop();
    replaceOAuthState({ ...f.roots, reason: 'after verified restore' });
    const fresh = await startApiService(f.options);
    running.push(fresh.service!);
    expect(fresh.service!.connectorStatus().state).toBe('serving');
    const g = { ...f, service: fresh.service! };
    expect((await g.admin('oauth.grants.list')).grants).toEqual([]);
    expect((await rpc(g, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
  });
});

describe.skipIf(!READY)("the owner's commands: the built CLI over the private socket, and stopped-service maintenance", () => {
  const CLI = join(dirname(fileURLToPath(import.meta.url)), '../../cli/dist/main.js');
  const ORK_API = join(dirname(fileURLToPath(import.meta.url)), '../dist/main.js');
  const run = (entry: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((done) => {
      execFile(
        process.execPath,
        [entry, ...args],
        { env: { PATH: process.env.PATH ?? '', HOME: box, ORK_HOME: join(box, 'ork-home'), ORK_ATC_EVENTS_SOCKET: join(box, 'no-atc.sock') } },
        (err, stdout, stderr) => done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      );
    });

  it('`ork admin oauth pending` shows the request; `approve` prints its code once; the code signs in that request only', async () => {
    const f = await fixture();
    const page = await open(f, authorizeUrl(f, defaults(f, pkce().challenge)));
    const pending = await run(CLI, ['admin', 'oauth', 'pending', '--host-state', f.roots.hostState]);
    expect(pending.code, pending.stderr).toBe(0);
    for (const shown of [page.requestId, 'xoji', f.client.clientId, REDIRECT, `${f.issuer}/mcp`, 'ork:read ork:write', new Date(Date.now() + 600_000).toISOString()]) {
      expect(pending.stdout).toContain(shown);
    }
    const approved = await run(CLI, ['admin', 'oauth', 'approve', page.requestId, '--host-state', f.roots.hostState]);
    expect(approved.code, approved.stderr).toBe(0);
    const code = /^([0-9A-Z]{5}(?:-[0-9A-Z]{5}){3})$/m.exec(approved.stdout)![1]!;
    expect((await login(f, page.handle, code)).reply.status).toBe(200);
    const listed = await run(CLI, ['admin', 'oauth', 'pending', '--host-state', f.roots.hostState, '--json']);
    expect(listed.stdout).not.toContain(code);
    expect(everyLogLine(f)).not.toContain(code);
    // A data key is not administration, and the HTTP API has no OAuth route.
    for (const path of ['/v1/oauth/approve', '/oauth2/authorize', '/oauth/login']) {
      expect((await send(`${f.service.http.url}${path}`, { headers: { authorization: `Bearer ${f.writer.token}` } })).status).toBe(404);
    }
    const clients = await run(CLI, ['admin', 'oauth', 'clients', 'list', '--host-state', f.roots.hostState, '--json']);
    expect(JSON.parse(clients.stdout).clients.map((c: any) => c.name)).toEqual(['xoji']);
    await f.service.stop();
    const inspected = await run(ORK_API, ['maintenance', 'oauth', 'inspect', '--home', f.roots.home, '--host-state', f.roots.hostState, '--json']);
    expect(inspected.code, inspected.stderr).toBe(0);
    expect(JSON.parse(inspected.stdout)).toMatchObject({ enrolled: true, classification: 'consistent', boundToService: true });
    const again = await run(ORK_API, ['maintenance', 'oauth', 'init', '--home', f.roots.home, '--host-state', f.roots.hostState, '--json']);
    expect([again.code, JSON.parse(again.stdout).error.code]).toEqual([1, 'ORK_ALREADY_INITIALIZED']);
  });
});

describe.skipIf(!READY)('the unauthenticated endpoints are rate-limited and bounded; the audit copy is a durable outbox', () => {
  it('the token endpoint and the browser routes answer 429 with Retry-After past their window, and reopen after it', async () => {
    const f = await fixture({ rateLimits: { token: { max: 3, windowMs: 60_000 }, browser: { max: 2, windowMs: 60_000 } } });
    const bad = { grant_type: 'refresh_token', refresh_token: b64url(randomBytes(32)), client_id: f.client.clientId };
    for (let i = 0; i < 3; i += 1) expect((await token(f, bad)).status).toBe(400);
    const limited = await token(f, bad);
    expect([limited.status, limited.json.error, limited.headers.get('retry-after')]).toEqual([429, 'temporarily_unavailable', '60']);
    advance(30_000);
    expect((await token(f, bad)).headers.get('retry-after')).toBe('30');
    advance(30_000);
    expect((await token(f, bad)).status).toBe(400);
    // The browser routes share their own window.
    const url = authorizeUrl(f, defaults(f, pkce().challenge));
    const first = await send(url);
    expect(first.status).toBe(302);
    expect((await send(first.headers.get('location')!)).status).toBe(200);
    const third = await send(url);
    expect([third.status, third.headers.get('retry-after')]).toEqual([429, '60']);
    expect(f.logs.connector.filter((r) => r.code === 'rate-limited').map((r) => r.route).sort()).toEqual(['/oauth2/authorize', '/oauth2/token', '/oauth2/token']);
  });

  it('an audit copy that fails is completed exactly once by a later pass, and the OAuth change it describes stands', async () => {
    let failing = false;
    const f = await fixture({
      skipTokenCleanup: true,
      serviceFaults: {
        beforeWitness: () => {
          if (failing) throw Object.assign(new Error('injected'), { code: 'EIO' });
        },
      },
    });
    const { access, grantId } = await authorizeAll(f);
    const copies = (service: ApiService, action: string) => service.keys.audit().filter((a) => a.action === action);
    expect(copies(f.service, 'oauth.grant.create')).toHaveLength(1);
    failing = true;
    const revoked = await f.admin('oauth.grants.revoke', { grant: grantId });
    failing = false;
    expect(revoked).toMatchObject({ auditMirrored: false, grant: { grantId, revokedReason: 'revoked' } });
    // The revocation stands, with its own audit row in the OAuth state; the copy is pending.
    expect((await rpc(f, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect(oauthRows(f, 'oauth_audit').filter((r) => r.action === 'oauth.grant.revoke')).toHaveLength(1);
    expect(copies(f.service, 'oauth.grant.revoke')).toEqual([]);
    // The next pass (here, a restart) completes it; further passes add nothing.
    const g = await restart(f);
    expect(copies(g.service, 'oauth.grant.revoke')).toEqual([expect.objectContaining({ credential_id: grantId, outcome: 'succeeded' })]);
    const h = await restart(g);
    expect(copies(h.service, 'oauth.grant.revoke')).toHaveLength(1);
    expect(copies(h.service, 'oauth.grant.create')).toHaveLength(1);
    const keys = h.service.keys.audit().map((a) => JSON.parse(a.detail as string).oauthAudit).filter(Boolean);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// ── 7. hosted status and shared admission ────────────────────────────

describe.skipIf(!READY)('hosted status comes from validated configuration; admission is shared across adapters', () => {
  it('only an external HTTPS issuer makes the connector hosted; the issuer and resource are validated', async () => {
    expect(oauthConfig({ issuer: 'https://ork.example.test' })).toEqual({ issuer: 'https://ork.example.test', resource: 'https://ork.example.test/mcp', hosted: true });
    expect(oauthConfig({ issuer: 'http://127.0.0.1:8123' }).hosted).toBe(false);
    for (const bad of ['http://ork.example.test', 'https://ork.example.test/', 'https://ork.example.test/path', 'https://u:p@ork.example.test', 'https://ork.example.test?x=1', 'http://127.0.0.1', 'ftp://x']) {
      expect(() => oauthConfig({ issuer: bad }), bad).toThrow(/OAuth configuration/);
    }
    expect(() => oauthConfig({ issuer: 'https://ork.example.test', resource: 'https://other.example/mcp' })).toThrow(/resource/);
    const f = await fixture({ issuer: () => 'https://ork.example.test' });
    expect(f.service.connectorStatus()).toEqual({ state: 'serving', hosted: true, issuer: 'https://ork.example.test', resource: 'https://ork.example.test/mcp' });
    // The tunnel presents the issuer's Host to the loopback listener.
    const viaTunnel = await send(`${f.service.connector!.url}/.well-known/oauth-authorization-server`, { headers: { host: 'ork.example.test' } });
    expect(viaTunnel.json.issuer).toBe('https://ork.example.test');
    const evil = await send(`${f.service.connector!.url}/.well-known/oauth-authorization-server`, { headers: { host: 'evil.example' } });
    expect(evil.status).toBe(400);
    const unauth = await send(`${f.service.connector!.url}${MCP_PATH}`, { method: 'POST', headers: { ...mcpHeaders(null), host: 'ork.example.test' }, body: '{}' });
    expect(unauth.status).toBe(401);
  });

  it('HTTP and MCP count against one service-wide bound and one per-principal bound', async () => {
    const f = await fixture({ limits: { maxInFlight: 1 } });
    const { access } = await authorizeAll(f);
    // Hold one HTTP read at delivery: the only service-wide slot is taken.
    let release!: () => void;
    let reached!: () => void;
    const atDelivery = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    const g = await restart(f, (o) => ({ ...o, http: { ...o.http, beforeRespond: async () => { reached(); await gate; } } }));
    const held = send(`${g.service.http.url}/v1/graphs`, { headers: { authorization: `Bearer ${g.reader.token}` } });
    await atDelivery;
    const busy = await rpc(g, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect([busy.status, busy.json.error.data.code]).toEqual([429, 'ORK_LIMIT']);
    release();
    expect((await held).status).toBe(200);
    expect(g.service.admission.counts).toEqual({ inFlight: 0, principals: {} });

    // Per principal: one actor's HTTP request holds its single slot against its MCP request on another adapter.
    let release2!: () => void;
    let reached2!: () => void;
    const atDelivery2 = new Promise<void>((r) => (reached2 = r));
    const gate2 = new Promise<void>((r) => (release2 = r));
    const k = await restart(g, (o) => ({
      ...o,
      http: {
        limits: { maxInFlightPerPrincipal: 1 },
        beforeRespond: async (point) => {
          if (point.principal.actorId !== g.writer.actorId) return;
          reached2();
          await gate2;
        },
      },
    }));
    // A second adapter over the same service, sharing its admission controller.
    const mcp = startMcpIngress({
      serviceId: k.service.managed.serviceId,
      authorizer: k.service.authorizer,
      directory: k.service.directory,
      capabilities: k.service.capabilities,
      graphs: k.service.graphs,
      carrier: namedKeyCarrier(k.service.authorizer),
      admission: k.service.admission,
    });
    try {
      const heldWriter = send(`${k.service.http.url}/v1/graphs`, { headers: { authorization: `Bearer ${k.writer.token}` } });
      await atDelivery2;
      const sameActor = await send(mcp.url, { method: 'POST', headers: mcpHeaders(k.writer.token), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      expect([sameActor.status, sameActor.json.error.data.code]).toEqual([429, 'ORK_LIMIT']);
      const otherActor = await send(mcp.url, { method: 'POST', headers: mcpHeaders(k.reader.token), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      expect(otherActor.status).toBe(200);
      release2();
      expect((await heldWriter).status).toBe(200);
      expect(k.service.admission.counts).toEqual({ inFlight: 0, principals: {} });
    } finally {
      await mcp.stop();
    }
  });
});
