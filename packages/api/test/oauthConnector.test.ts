import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { bodyVersion, serviceHostPath } from '@ork/core';
import { initializeManagedService, initializeOAuthState, inspectOAuthState, protectedStateDigest, replaceOAuthState, restoreVerified, OAUTH_DB } from '@ork/core/managed-state';
import { parseEnvelope } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  ACCESS_TOKEN_TTL_MS,
  CODE_TTL_MS,
  GateControl,
  MAX_PENDING,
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
});

afterAll(async () => {
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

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
  clock: { t: number };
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
  const clock = { t: Date.parse('2026-10-06T00:00:00Z') };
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
    connector: {
      issuer,
      port,
      now: () => clock.t,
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
  return { roots, options, service: service!, issuer, clock, control, graphId: reg.registration.graphId, generation: act.generation, writer, reader, client, logs, admin };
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
  const url = new URL(`${f.issuer}/oauth/authorize`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

const defaults = (f: Fixture, challenge: string, extra: AuthorizeParams = {}): AuthorizeParams => ({
  client_id: f.client.clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  scope: 'ork:read ork:write',
  resource: `${f.issuer}/mcp`,
  state: 'client-state-1',
  ...extra,
});

const handleIn = (html: string): string => /name="request" value="([^"]+)"/.exec(html)![1]!;
const csrfIn = (html: string): string => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const requestIdOf = (handle: string): string => handle.slice(0, handle.indexOf('.'));

/** The browser opens the authorization URL: the request's login page, and its handle. */
async function open(f: Fixture, url: string): Promise<{ reply: Reply; handle: string; requestId: string }> {
  const reply = await send(url);
  expect(reply.status, reply.text).toBe(200);
  const handle = handleIn(reply.text);
  return { reply, handle, requestId: requestIdOf(handle) };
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
  return send(`${f.issuer}/oauth/token`, form(fields));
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
  const grants = await f.admin('oauth.grants.list');
  const grantId = grants.grants.at(-1).grantId;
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
      authorization_endpoint: `${f.issuer}/oauth/authorize`,
      token_endpoint: `${f.issuer}/oauth/token`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['ork:read', 'ork:write'],
      authorization_response_iss_parameter_supported: true,
    });
    const pr = await send(`${f.issuer}/.well-known/oauth-protected-resource/mcp`);
    expect(pr.json).toMatchObject({ resource: `${f.issuer}/mcp`, authorization_servers: [f.issuer], scopes_supported: ['ork:read', 'ork:write'] });
    for (const path of ['/register', '/oauth/register', '/oauth/clients']) {
      expect((await send(`${f.issuer}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"redirect_uris":["https://evil.example/cb"]}' })).status, path).toBe(404);
    }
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
    // Unauthenticated requests cannot hold unbounded state: at the cap, more are turned away until some expire.
    for (let i = 0; i < MAX_PENDING; i += 1) expect((await send(authorizeUrl(f, defaults(f, challenge)))).status).toBe(200);
    const full = await send(authorizeUrl(f, defaults(f, challenge)));
    expect([full.status, new URL(full.headers.get('location')!).searchParams.get('error')]).toEqual([303, 'temporarily_unavailable']);
    f.clock.t += 10 * 60 * 1000;
    expect((await send(authorizeUrl(f, defaults(f, challenge)))).status).toBe(200);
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
    const listed = await f.admin('oauth.pending');
    expect(listed.pending).toEqual([
      {
        requestId: page.requestId,
        clientId: f.client.clientId,
        clientName: 'xoji',
        redirectUri: REDIRECT,
        resource: `${f.issuer}/mcp`,
        scopes: ['ork:read', 'ork:write'],
        createdAt: new Date(f.clock.t).toISOString(),
        expiresAt: new Date(f.clock.t + 10 * 60 * 1000).toISOString(),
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
    expect(signed.reply.headers.get('set-cookie')).toMatch(/^ork_oauth_session=[A-Za-z0-9_-]{43}; Path=\/oauth; HttpOnly; SameSite=Strict; Max-Age=600$/);
    expect((await f.admin('oauth.pending')).pending[0].state).toBe('signed-in');
  });

  it('mismatch, replay, denial, expiry and restart each refuse; no grant is created', async () => {
    const f = await fixture();
    const a = await open(f, authorizeUrl(f, defaults(f, pkce().challenge, { state: 'a' })));
    const b = await open(f, authorizeUrl(f, defaults(f, pkce().challenge, { state: 'b' })));
    const codeA = (await f.admin('oauth.approve', { request: a.requestId })).approvalCode;
    const codeB = (await f.admin('oauth.approve', { request: b.requestId })).approvalCode;
    // Mismatch: A's code on B's page, and a forged handle.
    expect((await login(f, b.handle, codeA)).reply.status).toBe(403);
    expect((await login(f, `${b.requestId}.${'x'.repeat(43)}`, codeB)).reply.status).toBe(400);
    expect((await login(f, `${a.requestId}.${b.handle.split('.')[1]}`, codeA)).reply.status).toBe(400);
    // A from another origin, or with no Origin, refuses before anything is checked.
    const crossSite = await send(`${f.issuer}/oauth/login`, { ...form({ request: a.handle, approval_code: codeA }), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' } });
    expect(crossSite.status).toBe(403);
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
    expect(Object.fromEntries(new URL(denied.headers.get('location')!).searchParams)).toEqual({ error: 'access_denied', state: 'a', iss: f.issuer });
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
    f.clock.t += 10 * 60 * 1000;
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

    for (const [label, extra, expected] of [
      ['wrong verifier', { code_verifier: b64url(randomBytes(32)) }, 'invalid_grant'],
      ['wrong redirect', { redirect_uri: OTHER_REDIRECT }, 'invalid_grant'],
      ['other client', { client_id: other.clientId }, 'invalid_grant'],
      ['wrong audience', { resource: 'https://atc.example/mcp' }, 'invalid_target'],
      ['unknown client', { client_id: `orkc-${'1'.repeat(32)}` }, 'invalid_client'],
    ] as const) {
      const { code, verifier } = await codeFor();
      const reply = await exchange(code, verifier, extra);
      expect([reply.status === 401 ? 401 : 400, reply.json.error], label).toEqual([expected === 'invalid_client' ? 401 : 400, expected]);
      // Whatever the outcome, a presented code is gone (unless refused before it was looked up).
      if (expected === 'invalid_grant') expect((await exchange(code, verifier)).json.error, label).toBe('invalid_grant');
    }
    const late = await codeFor();
    f.clock.t += CODE_TTL_MS;
    expect((await exchange(late.code, late.verifier)).json).toMatchObject({ error: 'invalid_grant', error_description: 'the authorization code has expired' });

    const good = await codeFor();
    const first = await exchange(good.code, good.verifier);
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'ork:read ork:write' });
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect((await tool(f, first.json.access_token, 'ork_list_graphs', {})).env.ok).toBe(true);
    // Replay: refused, and everything that code issued is revoked at once.
    expect((await exchange(good.code, good.verifier)).json.error).toBe('invalid_grant');
    expect((await rpc(f, first.json.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: first.json.refresh_token, client_id: f.client.clientId })).json.error).toBe('invalid_grant');
    expect(oauthRows(f, 'oauth_audit').map((r) => r.action)).toContain('oauth.code.replay');
  });

  it('access lasts one hour; refresh rotates with zero reuse grace and slides thirty days from each rotation', async () => {
    const f = await fixture();
    const t0 = f.clock.t;
    const first = await authorizeAll(f);
    expect((await tool(f, first.access, 'ork_list_graphs', {})).env.ok).toBe(true);
    f.clock.t = t0 + ACCESS_TOKEN_TTL_MS - 1;
    expect((await tool(f, first.access, 'ork_list_graphs', {})).env.ok).toBe(true);
    f.clock.t = t0 + ACCESS_TOKEN_TTL_MS;
    expect((await rpc(f, first.access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);

    // Day 29: rotate. The old refresh token is spent; the new one runs thirty days from now.
    f.clock.t = t0 + 29 * 24 * 3600 * 1000;
    const rotated = await token(f, { grant_type: 'refresh_token', refresh_token: first.refresh, client_id: f.client.clientId, resource: `${f.issuer}/mcp` });
    expect(rotated.status, rotated.text).toBe(200);
    expect(rotated.json.refresh_token).not.toBe(first.refresh);
    const rows = oauthRows(f, 'oauth_token').filter((r) => r.kind === 'refresh');
    const newest = rows.find((r) => r.rotated_at === null)!;
    expect(Date.parse(newest.expires_at)).toBe(f.clock.t + REFRESH_TOKEN_TTL_MS);
    // Day 58: past the first refresh token's thirty days, inside the rotated one's.
    f.clock.t = t0 + 58 * 24 * 3600 * 1000;
    const again = await token(f, { grant_type: 'refresh_token', refresh_token: rotated.json.refresh_token, client_id: f.client.clientId });
    expect(again.status, again.text).toBe(200);
    // An unused refresh token expires thirty days after its issue.
    f.clock.t += REFRESH_TOKEN_TTL_MS;
    expect((await token(f, { grant_type: 'refresh_token', refresh_token: again.json.refresh_token, client_id: f.client.clientId })).json).toMatchObject({
      error: 'invalid_grant',
      error_description: 'the refresh token has expired',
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
    const read = await authorizeAll(f, { scope: 'ork:read', decision: 'read' });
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
    expect(read.tokens.scope).toBe('ork:read');
    expect((await f.admin('oauth.grants.list')).grants.at(-1)).toMatchObject({ tier: 'read', scopes: ['ork:read'] });
    const head = headOf(f);
    const write = await tool(f, read.access, 'ork_create', createArgs(f));
    expect(write.env.error.code).toBe('ORK_SCOPE_DENIED');
    expect(headOf(f)).toBe(head);
    expect((await tool(f, read.access, 'ork_list_graphs', {})).env.ok).toBe(true);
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
      scope: 'ork:read ork:write',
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
    expect(oauthRows(f, 'oauth_token')).toEqual([]);
    await transport.finishAuth(code);
    expect(provider.saved?.access_token).toMatch(/^orkat1\./);

    const client = await connect();
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(['ork_body', 'ork_capabilities', 'ork_create', 'ork_list_graphs', 'ork_operation_status', 'ork_resolve', 'ork_set_body'].sort());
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
    expect((await rpc(f, `orkat1.01M46000000000000000000000.${b64url(randomBytes(32))}`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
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
    expect(oauthRows(f, 'oauth_token').every((r) => r.revoked_at === null)).toBe(true);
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
    expect(oauthRows(g, 'oauth_token').every((r) => r.revoked_reason === 'grant-revoked')).toBe(true);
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
    for (const row of oauthRows(f, 'oauth_token')) expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    for (const row of oauthRows(f, 'oauth_code')) expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
    const secrets = [access, refresh, tokens.access_token, rotated.json.access_token, rotated.json.refresh_token];
    const stored = everyStoredByte(f);
    const logged = everyLogLine(f);
    for (const secret of secrets) {
      expect(stored).not.toContain(secret);
      expect(stored).not.toContain(secret.split('.')[2]);
      expect(logged).not.toContain(secret.split('.')[2]);
    }
    // Nothing OAuth enters the service metadata a recovery export reads, beyond mirrored non-secret audit.
    const tables = f.service.managed.metadata.read((db) => db.query("select name from sqlite_master where type = 'table'").all()).map((r: any) => r.name);
    expect(tables.filter((t: string) => /oauth/.test(t))).toEqual([]);
    expect(JSON.stringify(f.service.keys.recoveryRecords())).not.toMatch(/orkat1|orkrt1|orkac1/);
    // Connector logs are route templates and codes, never a query, form or cookie.
    expect(f.logs.connector.map((r) => r.route).every((r) => /^(\/\.well-known\/[a-z-]+|\/oauth\/(authorize|login|consent|token)|unmatched)$/.test(r))).toBe(true);
    expect(logged).not.toContain('client-state-1');
    expect(logged).not.toContain('ork_oauth_session');
  });

  it('a witness failure closes OAuth credential admission only; restart holds it in maintenance until it is replaced', async () => {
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
    // Inspect, then replace: the old files are kept aside and the fresh state has no clients or grants.
    const inspected = inspectOAuthState(f.roots);
    expect(['witness-leads', 'mismatch']).toContain(inspected.classification);
    const replaced = replaceOAuthState({ ...f.roots, reason: 'witness failure in test' });
    expect(replaced.superseded.length).toBeGreaterThanOrEqual(2);
    for (const file of replaced.superseded) expect(readFileSync(file).length).toBeGreaterThan(0);
    const fresh = await startApiService(f.options);
    running.push(fresh.service!);
    expect(fresh.diagnosis.oauth?.state).toBe('ready');
    expect(fresh.service!.connectorStatus().state).toBe('serving');
    const g = { ...f, service: fresh.service! };
    expect((await g.admin('oauth.clients.list')).clients).toEqual([]);
    expect((await rpc(g, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
  });

  it('a write to the OAuth database by another connection closes its admission at the next check', async () => {
    const f = await fixture({ skipTokenCleanup: true });
    const { access, grantId } = await authorizeAll(f);
    await f.admin('oauth.grants.revoke', { grant: grantId });
    // Someone un-revokes the grant behind the service's back.
    const rogue = new Database(join(f.roots.home, OAUTH_DB));
    rogue.run('update oauth_grant set revoked_at = null, revoked_reason = null');
    rogue.close();
    const reply = await rpc(f, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(reply.status).not.toBe(200);
    expect(f.service.managed.oauth!.admission.open).toBe(false);
    expect((await rpc(f, access, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json.error.data.code).toBe('ORK_UNAVAILABLE');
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
    for (const shown of [page.requestId, 'xoji', f.client.clientId, REDIRECT, `${f.issuer}/mcp`, 'ork:read ork:write', new Date(f.clock.t + 600_000).toISOString()]) {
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
    for (const path of ['/v1/oauth/approve', '/oauth/authorize']) {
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
