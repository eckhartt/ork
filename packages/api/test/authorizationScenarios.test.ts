import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { bodyVersion as versionOf, newUlid, serializeNodeFile, serviceHostPath, type NodeFrontmatter } from '@ork/core';
import { initializeManagedService, initializeOAuthState } from '@ork/core/managed-state';
import { parseEnvelope } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import { MCP_PATH, namedKeyCarrier, startApiService, startMcpIngress, type ApiService, type IssuedKey, type McpIngress } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Data tiers and isolation, as shared two-transport authorization scenarios
 * (release-acceptance ticket `01M44WRZK792PZW02G1S56G72V`, spec row 4 "Data
 * tiers and isolation": read-only cannot mutate; read/write reaches current
 * and newly registered graphs; two graphs with identical node IDs remain
 * distinct; unregistered graphs and suspended content, history, receipts and
 * events refuse).
 *
 * One fixture carries every scenario, and every carrier predates every graph:
 * a read-only and a read/write named key are issued over the private socket,
 * and a read and a read/write OAuth grant are consented through the real
 * connector (manual client, owner approval over IPC, login, consent, PKCE
 * code exchange), all before graph A and graph B are registered. A and B are
 * seeded with the very same node ID. A third graph C is registered later,
 * while all of it is running.
 *
 * Real things throughout, all disposable: managed homes with protected
 * metadata and OAuth state, the native supervised runner and Git, graphs
 * registered and activated over the private administrator socket (the GitHub
 * App is the in-memory `FakeGitHub`), the service's own HTTP ingress, its
 * production OAuth connector and MCP endpoint on loopback (reached by raw
 * JSON-RPC and by the pinned MCP SDK client), and a disposable MCP ingress
 * with the named-key test carrier over the same GraphService. Suspension is
 * the administrator's `graphs.disconnect`. Nothing external is contacted.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const REDIRECT = 'https://client.invalid/oauth/callback';

let box: string;
const running: ApiService[] = [];
const ingresses: McpIngress[] = [];
const clients: Client[] = [];

// ── the shared fixture ───────────────────────────────────────────────

/** The node ID both A and B hold. */
const X = newUlid();
const FILE_X = `nodes/${X}-shared.md`;

interface Grant {
  access: string;
  tokens: OAuthTokens;
  grantId: string;
}

interface Graph {
  graphId: string;
  generation: string;
}

interface Fixture {
  home: string;
  service: ApiService;
  issuer: string;
  mcp: McpIngress;
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<any>;
  client: { clientId: string; actorId: string };
  nkR: IssuedKey;
  nkRW: IssuedKey;
  oaR: Grant;
  oaRW: Grant;
  a: Graph;
  b: Graph;
}

let F: Fixture;

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

/** Plain Git, for seeding as imported history arrives and for reading heads — test fixture only. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync(GIT!, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Importer', '-c', 'user.email=importer@ork.invalid', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

const repoOf = (graphId: string): string => join(F.home, 'graphs', graphId, 'repo');
const headOf = (graphId: string): string => git(repoOf(graphId), 'rev-parse', 'refs/heads/orchestrator');
const commitCount = (graphId: string): number => Number(git(repoOf(graphId), 'rev-list', '--count', 'refs/heads/orchestrator'));
const fileLog = (graphId: string, path: string): string => git(repoOf(graphId), 'log', '--format=%H', 'refs/heads/orchestrator', '--', path);
const journal = (graphId: string, operationId: string): Record<string, any> | null =>
  F.service.managed.metadata.read((db) => db.query('select * from operation_journal where graph_id = ? and operation_id = ?').get(graphId, operationId)) as Record<string, any> | null;
const journalRows = (graphId: string): number =>
  Number((F.service.managed.metadata.read((db) => db.query('select count(*) as c from operation_journal where graph_id = ?').get(graphId)) as { c: number | bigint }).c);
const providerRows = (model: string): Array<Record<string, any>> =>
  (F.service.managed.oauth!.read((db) => db.query('select doc from provider_record where model = ?').all(model)) as Array<{ doc: string }>).map((r) => JSON.parse(r.doc));

/** Commit `files` on the graph's data branch and record the commit as the accepted head, before anything has loaded the graph. */
function seed(graphId: string, files: Record<string, string>): void {
  const graph = F.service.managed.graph(graphId);
  const before = git(graph.worktree, 'rev-parse', 'HEAD');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(graph.worktree, path)), { recursive: true });
    writeFileSync(join(graph.worktree, path), content);
  }
  git(graph.worktree, 'add', '-A');
  git(graph.worktree, 'commit', '-q', '--no-verify', '-m', 'import: seeded history');
  F.service.managed.recordAcceptedHead(graphId, before, git(graph.worktree, 'rev-parse', 'HEAD'));
}

const shared = (label: string): string =>
  serializeNodeFile({ id: X, type: 'feature', title: `Shared ID in ${label}`, status: 'todo' } as NodeFrontmatter, `the ${label} needle body`);

/** Register and activate a repository over the private administrator socket. */
async function register(repository: string): Promise<Graph> {
  const reg = await F.admin('graphs.register', { repository });
  const act = await F.admin('graphs.activate', { graph: reg.registration.graphId });
  return { graphId: reg.registration.graphId, generation: act.generation };
}

// ── the OAuth connector, driven as a browser and a client would ─────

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

const form = (fields: Record<string, string>, origin?: string): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...(origin === undefined ? {} : { origin }) },
  body: new URLSearchParams(fields).toString(),
});
const unescapeHtml = (text: string): string => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Authorize, approve over IPC, sign in, consent at `decision`, exchange the code: the grant's tokens. */
async function consentGrant(f: Pick<Fixture, 'issuer' | 'admin' | 'client'>, decision: 'read' | 'read-write'): Promise<Grant> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = new URL(`${f.issuer}/oauth2/authorize`);
  for (const [k, v] of Object.entries({
    client_id: f.client.clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'ork:read ork:write offline_access',
    resource: `${f.issuer}/mcp`,
    state: 'acceptance',
  }))
    url.searchParams.set(k, v);
  const first = await send(url.toString());
  expect(first.status, first.text).toBe(302);
  const page = await send(first.headers.get('location')!);
  expect(page.status, page.text).toBe(200);
  const handle = unescapeHtml(/name="request" value="([^"]+)"/.exec(page.text)![1]!);
  const requestId = /req-[0-9a-f]{16}/.exec(page.text)![0];
  const approved = await f.admin('oauth.approve', { request: requestId });
  const signed = await send(`${f.issuer}/oauth/login`, form({ request: handle, approval_code: approved.approvalCode }, f.issuer));
  expect(signed.status, signed.text).toBe(200);
  const cookie = signed.headers.get('set-cookie')!.split(';')[0]!;
  const csrf = unescapeHtml(/name="csrf" value="([^"]+)"/.exec(signed.text)![1]!);
  const back = await send(`${f.issuer}/oauth/consent`, {
    ...form({ request: handle, csrf, decision }, f.issuer),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: f.issuer, cookie },
  });
  expect(back.status, back.text).toBe(303);
  const code = new URL(back.headers.get('location')!).searchParams.get('code')!;
  const exchanged = await send(
    `${f.issuer}/oauth2/token`,
    form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: f.client.clientId, resource: `${f.issuer}/mcp` }),
  );
  expect(exchanged.status, exchanged.text).toBe(200);
  return { access: exchanged.json.access_token, tokens: exchanged.json, grantId: '' };
}

/** The pinned SDK's OAuth client provider, holding tokens the fixture already exchanged. */
class HeldTokens implements OAuthClientProvider {
  constructor(
    private readonly clientId: string,
    private readonly saved: OAuthTokens,
  ) {}
  get redirectUrl(): string {
    return REDIRECT;
  }
  get clientMetadata(): OAuthClientMetadata {
    return { redirect_uris: [REDIRECT], client_name: 'fixture', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
  }
  clientInformation(): OAuthClientInformationMixed {
    return { client_id: this.clientId };
  }
  tokens(): OAuthTokens {
    return this.saved;
  }
  saveTokens(): void {}
  redirectToAuthorization(url: URL): void {
    throw new Error(`the held grant should not need a new authorization (${url.toString()})`);
  }
  saveCodeVerifier(): void {}
  codeVerifier(): string {
    return '';
  }
}

async function sdkConnector(grant: Grant): Promise<Client> {
  const client = new Client({ name: 'acceptance-connector', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${F.issuer}${MCP_PATH}`), { authProvider: new HeldTokens(F.client.clientId, grant.tokens) }));
  clients.push(client);
  return client;
}

// ── speaking the transports ──────────────────────────────────────────

const toolName = (operation: string): string => `ork_${operation.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;

/** The v1 HTTP ingress, with a named key. */
async function http(graphId: string, operation: string, body: Record<string, unknown>, key: IssuedKey): Promise<{ status: number; env: any }> {
  const reply = await send(`${F.service.http.url}/v1/graphs/${graphId}/operations/${operation}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  parseEnvelope(reply.json, 'strict');
  return { status: reply.status, env: reply.json };
}

/** The HTTP receipt route. */
async function httpReceipt(graphId: string, operationId: string, key: IssuedKey): Promise<{ status: number; env: any }> {
  const reply = await send(`${F.service.http.url}/v1/graphs/${graphId}/operations/${operationId}`, { headers: { authorization: `Bearer ${key.token}` } });
  parseEnvelope(reply.json, 'strict');
  return { status: reply.status, env: reply.json };
}

let rpcId = 0;
async function toolCall(url: string, bearer: string, name: string, args: Record<string, unknown>): Promise<any> {
  const reply = await send(url, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION, authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/call', params: { name, arguments: args } }),
  });
  expect(reply.status, reply.text).toBe(200);
  expect(reply.json?.error, reply.text).toBeUndefined();
  const env = reply.json.result.structuredContent;
  parseEnvelope(env, 'strict');
  expect(reply.json.result.isError === true).toBe(!env.ok);
  return env;
}

/** The shared MCP handler behind the named-key test carrier. */
const nk = (graphId: string, operation: string, args: Record<string, unknown>, key: IssuedKey): Promise<any> =>
  toolCall(F.mcp.url, key.token, toolName(operation), { graphId, ...args });

/** The production OAuth connector's MCP endpoint, with a grant's access token. */
const oa = (graphId: string, operation: string, args: Record<string, unknown>, grant: Grant): Promise<any> =>
  toolCall(`${F.issuer}${MCP_PATH}`, grant.access, toolName(operation), { graphId, ...args });

const oaListGraphs = (grant: Grant): Promise<any> => toolCall(`${F.issuer}${MCP_PATH}`, grant.access, 'ork_list_graphs', {});

function ok(env: any): any {
  expect(env.ok, JSON.stringify(env.error)).toBe(true);
  return env;
}

function refused(env: any, code: string): void {
  expect(env.ok, JSON.stringify(env)).toBe(false);
  expect(env.error.code).toBe(code);
  expect(env).not.toHaveProperty('result');
}

const setBodyArgs = (g: Graph, nodeId: string, body: string, expectBodyVersion: string, generation = g.generation) => ({
  expectGeneration: generation,
  operationId: randomUUID(),
  nodeId,
  body,
  expectBodyVersion,
});

const createArgs = (g: Graph, title: string, extra: Record<string, unknown> = {}) => ({
  expectGeneration: g.generation,
  operationId: randomUUID(),
  type: 'feature',
  title,
  body: `${title} body`,
  ...extra,
});

/** The current body and body version of X in a graph, read with the named read key over HTTP. */
async function bodyOf(graphId: string, nodeId = X): Promise<{ body: string; bodyVersion: string }> {
  const env = ok((await http(graphId, 'body', { nodeId }, F.nkR)).env);
  return { body: env.result.body, bodyVersion: env.result.bodyVersion };
}

// ── setup ────────────────────────────────────────────────────────────

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-authz-'));
});

afterAll(async () => {
  for (const c of clients) await c.close().catch(() => {});
  for (const m of ingresses) await m.stop().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

describe.skipIf(!READY)('data tiers and isolation: named keys and OAuth grants issued before any graph exists', () => {
  beforeAll(async () => {
    const gh = new FakeGitHub()
      .install('7001')
      .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' })
      .grant('7001', { repositoryId: '1002', owner: 'someone', name: 'plans', fork: true, parentRepositoryId: '1001' })
      .grant('7001', { repositoryId: '1003', owner: 'acme', name: 'later' });
    const roots = { home: join(box, 'home'), hostState: join(box, 'hs') };
    mkdirSync(roots.home, { mode: 0o700 });
    mkdirSync(roots.hostState, { mode: 0o700 });
    initializeManagedService(roots);
    initializeOAuthState(roots);
    const port = await freePort();
    const issuer = `http://127.0.0.1:${port}`;
    const { service, diagnosis } = await startApiService({
      ...roots,
      runner: HOST!,
      git: GIT!,
      identity: IDENTITY,
      github: gh,
      reconcileIntervalMs: 0,
      connector: { issuer, port, rateLimits: { token: { max: 10_000, windowMs: 60_000 }, browser: { max: 10_000, windowMs: 60_000 } } },
    });
    expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
    running.push(service!);
    const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args) as Promise<any>;
    expect((await admin('graphs.list')).graphs).toEqual([]);

    // Every carrier first: two named keys, a manual OAuth client and two consented grants.
    const nkR = (await admin('keys.issue', { name: 'nk-r', tier: 'read' })) as IssuedKey;
    const nkRW = (await admin('keys.issue', { name: 'nk-rw', tier: 'read-write' })) as IssuedKey;
    const client = await admin('oauth.clients.register', { name: 'acceptance', redirectUris: [REDIRECT] });
    const partial = { issuer, admin, client };
    const oaR = await consentGrant(partial, 'read');
    const oaRW = await consentGrant(partial, 'read-write');
    expect(oaR.tokens.scope).toBe('ork:read offline_access');
    expect(oaRW.tokens.scope).toBe('ork:read ork:write offline_access');
    const mcp = startMcpIngress({
      serviceId: service!.managed.serviceId,
      authorizer: service!.authorizer,
      directory: service!.directory,
      capabilities: service!.capabilities,
      graphs: service!.graphs,
      carrier: namedKeyCarrier(service!.authorizer),
    });
    ingresses.push(mcp);
    F = { home: roots.home, service: service!, issuer, mcp, admin, client, nkR, nkRW, oaR, oaRW, a: null!, b: null! };
    for (const g of [oaR, oaRW]) {
      const hash = createHash('sha256').update(g.access).digest('hex');
      g.grantId = providerRows('oauthAccessToken').find((r) => r.token === hash)!.referenceId as string;
    }
    const grants = (await admin('oauth.grants.list')).grants;
    expect(grants.map((g: any) => [g.grantId, g.tier, g.revokedAt]).sort()).toEqual(
      [
        [oaR.grantId, 'read', null],
        [oaRW.grantId, 'read-write', null],
      ].sort(),
    );
    // No graph yet: each carrier lists none.
    expect(ok(await oaListGraphs(oaRW)).result.graphs).toEqual([]);

    // Then the graphs: A, and B (a fork of A's repository) seeded with the very same node ID.
    F.a = await register('acme/plans');
    seed(F.a.graphId, { [FILE_X]: shared('A') });
    F.b = await register('someone/plans');
    seed(F.b.graphId, { [FILE_X]: shared('B') });
    expect(F.b.graphId).not.toBe(F.a.graphId);
    expect(F.b.generation).not.toBe(F.a.generation);
  }, 60_000);

  describe('read/write carriers reach graphs registered after they were issued; read-only carriers never mutate', () => {
    it('a named read/write key writes the later-registered graph over HTTP and over MCP, and each write commits', async () => {
      const g = F.b;
      const count = commitCount(g.graphId);
      const { bodyVersion } = await bodyOf(g.graphId);
      const viaHttp = await http(g.graphId, 'setBody', setBodyArgs(g, X, 'B, edited over HTTP', bodyVersion), F.nkRW);
      expect(viaHttp.status).toBe(200);
      ok(viaHttp.env);
      expect(viaHttp.env.receipt).toMatchObject({ state: 'committed', changed: true });
      expect(headOf(g.graphId)).toBe(viaHttp.env.revision);
      expect(commitCount(g.graphId)).toBe(count + 1);

      const made = ok(await nk(g.graphId, 'create', createArgs(g, 'Made over MCP'), F.nkRW));
      expect(made.receipt).toMatchObject({ state: 'committed', changed: true });
      expect(headOf(g.graphId)).toBe(made.revision);
      expect(commitCount(g.graphId)).toBe(count + 2);
      for (const id of [viaHttp.env.receipt.operationId, made.receipt.operationId]) {
        expect(journal(g.graphId, id)).toMatchObject({ phase: 'committed', credential_id: F.nkRW.credentialId });
        expect(ok((await httpReceipt(g.graphId, id, F.nkR)).env).result.receipt).toMatchObject({ operationId: id, state: 'committed' });
      }
      expect((await bodyOf(g.graphId)).body).toBe('B, edited over HTTP');
      expect(ok((await http(g.graphId, 'body', { nodeId: made.result.nodeId }, F.nkR)).env).result.body).toBe('Made over MCP body');
    });

    it('an OAuth read/write grant consented before the graph existed reads and writes it through the production connector, with the pinned SDK client', async () => {
      const g = F.b;
      const client = await sdkConnector(F.oaRW);
      const graphs = (await client.callTool({ name: 'ork_list_graphs', arguments: {} })) as any;
      expect(graphs.structuredContent.result.graphs.map((x: any) => [x.graphId, x.availability]).sort()).toEqual(
        [
          [F.a.graphId, 'available'],
          [F.b.graphId, 'available'],
        ].sort(),
      );
      const read = (await client.callTool({ name: 'ork_body', arguments: { graphId: g.graphId, nodeId: X } })) as any;
      expect(read.structuredContent.result.body).toBe((await bodyOf(g.graphId)).body);
      const count = commitCount(g.graphId);
      const args = setBodyArgs(g, X, 'B, edited by the OAuth connector', read.structuredContent.result.bodyVersion);
      const edited = (await client.callTool({ name: 'ork_set_body', arguments: { graphId: g.graphId, ...args } })) as any;
      expect(edited.isError ?? false).toBe(false);
      expect(edited.structuredContent.receipt).toMatchObject({ operationId: args.operationId, state: 'committed', changed: true });
      expect(headOf(g.graphId)).toBe(edited.structuredContent.revision);
      expect(commitCount(g.graphId)).toBe(count + 1);
      expect(journal(g.graphId, args.operationId)).toMatchObject({ phase: 'committed', actor_id: F.client.actorId, credential_id: F.oaRW.grantId, committing_credential_id: F.oaRW.grantId });
      // The same GraphService: the named read key sees the connector's edit.
      expect((await bodyOf(g.graphId)).body).toBe('B, edited by the OAuth connector');
      // And a create through the raw connector commits too.
      const made = ok(await oa(g.graphId, 'create', createArgs(g, 'Made by the connector'), F.oaRW));
      expect(made.receipt).toMatchObject({ state: 'committed', changed: true });
      expect(commitCount(g.graphId)).toBe(count + 2);
    });

    it('an OAuth read grant reads the later-registered graph, and its writes are refused with no reservation and no commit', async () => {
      const g = F.b;
      const current = await bodyOf(g.graphId);
      expect(ok(await oa(g.graphId, 'body', { nodeId: X }, F.oaR)).result).toMatchObject(current);
      expect(ok(await oa(g.graphId, 'snapshot', {}, F.oaR)).revision).toBe(headOf(g.graphId));
      const [head, count, rows] = [headOf(g.graphId), commitCount(g.graphId), journalRows(g.graphId)];
      const writes: Array<[string, Record<string, unknown>]> = [
        ['setBody', setBodyArgs(g, X, 'never', current.bodyVersion)],
        ['create', createArgs(g, 'Never')],
      ];
      for (const [operation, args] of writes) {
        refused(await oa(g.graphId, operation, args, F.oaR), 'ORK_SCOPE_DENIED');
        expect(journal(g.graphId, args.operationId as string)).toBeNull();
      }
      expect([headOf(g.graphId), commitCount(g.graphId), journalRows(g.graphId)]).toEqual([head, count, rows]);
      expect(await bodyOf(g.graphId)).toEqual(current);
    });

    it('a named read key reads the later-registered graph over HTTP and MCP, and its writes are refused on both with no commit', async () => {
      const g = F.b;
      const current = await bodyOf(g.graphId);
      const viaHttp = ok((await http(g.graphId, 'body', { nodeId: X }, F.nkR)).env);
      expect(ok(await nk(g.graphId, 'body', { nodeId: X }, F.nkR)).result).toEqual(viaHttp.result);
      const [head, count, rows] = [headOf(g.graphId), commitCount(g.graphId), journalRows(g.graphId)];
      for (const [operation, make] of [
        ['setBody', () => setBodyArgs(g, X, 'never', current.bodyVersion)],
        ['create', () => createArgs(g, 'Never')],
      ] as const) {
        const h = await http(g.graphId, operation, make(), F.nkR);
        expect([h.status, h.env.error.code]).toEqual([403, 'ORK_SCOPE_DENIED']);
        const args = make();
        refused(await nk(g.graphId, operation, args, F.nkR), 'ORK_SCOPE_DENIED');
        expect(journal(g.graphId, args.operationId)).toBeNull();
      }
      expect([headOf(g.graphId), commitCount(g.graphId), journalRows(g.graphId)]).toEqual([head, count, rows]);
      expect(await bodyOf(g.graphId)).toEqual(current);
    });

    it('a third graph registered while everything runs is reached by the already-issued read/write key and grant, and still not written by the read tiers', async () => {
      const c = await register('acme/later');
      expect(ok(await oaListGraphs(F.oaRW)).result.graphs.map((x: any) => x.graphId)).toContain(c.graphId);
      const info = ok((await http(c.graphId, 'info', {}, F.nkRW)).env);
      expect(info.generation).toBe(c.generation);
      expect(ok(await oa(c.graphId, 'info', {}, F.oaRW)).generation).toBe(c.generation);
      const count = commitCount(c.graphId);
      const byKey = ok(await nk(c.graphId, 'create', createArgs(c, 'Root by the key', { type: 'group' }), F.nkRW));
      expect(byKey.receipt).toMatchObject({ state: 'committed', changed: true });
      const byGrant = ok(await oa(c.graphId, 'create', createArgs(c, 'Root by the grant', { type: 'group' }), F.oaRW));
      expect(byGrant.receipt).toMatchObject({ state: 'committed', changed: true });
      expect(journal(c.graphId, byGrant.receipt.operationId)).toMatchObject({ phase: 'committed', credential_id: F.oaRW.grantId });
      expect(commitCount(c.graphId)).toBe(count + 2);
      expect(headOf(c.graphId)).toBe(byGrant.revision);
      // The read tiers read it and cannot write it.
      const titles = (env: any) => env.result.nodes.map((n: any) => n.fm.title).sort();
      expect(titles(ok(await oa(c.graphId, 'snapshot', {}, F.oaR)))).toEqual(['Root by the grant', 'Root by the key']);
      expect(titles(ok(await nk(c.graphId, 'snapshot', {}, F.nkR)))).toEqual(['Root by the grant', 'Root by the key']);
      refused(await oa(c.graphId, 'create', createArgs(c, 'Never', { type: 'group' }), F.oaR), 'ORK_SCOPE_DENIED');
      refused(await nk(c.graphId, 'create', createArgs(c, 'Never', { type: 'group' }), F.nkR), 'ORK_SCOPE_DENIED');
      expect(commitCount(c.graphId)).toBe(count + 2);
    });
  });

  describe('two graphs holding the same node ID stay distinct on every carrier', () => {
    it('writes to the shared node ID in B over the named-key MCP carrier and the OAuth connector change only B', async () => {
      const aBefore = await bodyOf(F.a.graphId);
      expect(aBefore.body).toBe('the A needle body');
      const aHistory = ok(await oa(F.a.graphId, 'nodeHistory', { nodeId: X }, F.oaR)).result;
      const [aHead, aCount, aLog] = [headOf(F.a.graphId), commitCount(F.a.graphId), fileLog(F.a.graphId, FILE_X)];
      const bLog = fileLog(F.b.graphId, FILE_X).split('\n');
      const bHistory = ok(await nk(F.b.graphId, 'nodeHistory', { nodeId: X }, F.nkR)).result.commits.length;

      const byKey = ok(await nk(F.b.graphId, 'setBody', setBodyArgs(F.b, X, 'B by the key over MCP', (await bodyOf(F.b.graphId)).bodyVersion), F.nkRW));
      expect([byKey.graphId, byKey.receipt.state]).toEqual([F.b.graphId, 'committed']);
      const byGrant = ok(await oa(F.b.graphId, 'setBody', setBodyArgs(F.b, X, 'B by the grant over OAuth', (await bodyOf(F.b.graphId)).bodyVersion), F.oaRW));
      expect([byGrant.graphId, byGrant.receipt.state]).toEqual([F.b.graphId, 'committed']);

      // B moved; A did not — body, body version, node history, file history, head and commit count.
      expect((await bodyOf(F.b.graphId)).body).toBe('B by the grant over OAuth');
      expect(fileLog(F.b.graphId, FILE_X).split('\n')).toHaveLength(bLog.length + 2);
      expect(ok(await nk(F.b.graphId, 'nodeHistory', { nodeId: X }, F.nkR)).result.commits).toHaveLength(bHistory + 2);
      expect(await bodyOf(F.a.graphId)).toEqual(aBefore);
      expect(ok(await oa(F.a.graphId, 'body', { nodeId: X }, F.oaR)).result).toMatchObject(aBefore);
      expect(ok(await nk(F.a.graphId, 'body', { nodeId: X }, F.nkR)).result).toMatchObject(aBefore);
      expect(ok(await oa(F.a.graphId, 'nodeHistory', { nodeId: X }, F.oaR)).result).toEqual(aHistory);
      expect([headOf(F.a.graphId), commitCount(F.a.graphId), fileLog(F.a.graphId, FILE_X)]).toEqual([aHead, aCount, aLog]);
      // Each graph resolves the ID to its own node on both MCP carriers.
      for (const [g, label] of [[F.a, 'A'], [F.b, 'B']] as const) {
        for (const env of [await oa(g.graphId, 'resolve', { ref: X }, F.oaR), await nk(g.graphId, 'resolve', { ref: X }, F.nkR)]) {
          expect([ok(env).graphId, env.result.node.fm.title]).toEqual([g.graphId, `Shared ID in ${label}`]);
        }
      }
    });

    it("each graph's generation is stale on the other, over HTTP, the named-key MCP carrier and the OAuth connector, with nothing reserved or committed", async () => {
      for (const [target, other] of [[F.a, F.b], [F.b, F.a]] as const) {
        const current = await bodyOf(target.graphId);
        const [head, rows] = [headOf(target.graphId), journalRows(target.graphId)];
        const mk = () => setBodyArgs(target, X, 'crossed generations', current.bodyVersion, other.generation);
        const h = await http(target.graphId, 'setBody', mk(), F.nkRW);
        expect([h.status, h.env.error.code]).toEqual([409, 'ORK_STALE_GENERATION']);
        expect(h.env.error.details.currentGeneration).toBe(target.generation);
        const viaKey = await nk(target.graphId, 'setBody', mk(), F.nkRW);
        refused(viaKey, 'ORK_STALE_GENERATION');
        expect(viaKey.error.details.currentGeneration).toBe(target.generation);
        const viaGrant = await oa(target.graphId, 'setBody', mk(), F.oaRW);
        refused(viaGrant, 'ORK_STALE_GENERATION');
        expect(viaGrant.error.details.currentGeneration).toBe(target.generation);
        // Reads that name the other graph's generation are refused the same way.
        refused(await oa(target.graphId, 'info', { expectGeneration: other.generation }, F.oaR), 'ORK_STALE_GENERATION');
        expect([headOf(target.graphId), journalRows(target.graphId)]).toEqual([head, rows]);
        expect(await bodyOf(target.graphId)).toEqual(current);
      }
    });
  });

  describe('an unregistered graph refuses on every carrier and transport', () => {
    it('a well-formed graph ID that was never registered is ORK_GRAPH_NOT_FOUND over HTTP, the named-key MCP carrier and the OAuth connector, with no reservation or receipt', async () => {
      const ghost = newUlid();
      const fake: Graph = { graphId: ghost, generation: F.a.generation };
      const reads: Array<[string, Record<string, unknown>]> = [
        ['info', {}],
        ['body', { nodeId: X }],
        ['snapshot', {}],
        ['nodeHistory', { nodeId: X }],
      ];
      const writes = (): Array<[string, Record<string, unknown>]> => [
        ['setBody', setBodyArgs(fake, X, 'nowhere', versionOf('the A needle body'))],
        ['create', createArgs(fake, 'Nowhere')],
      ];
      const opIds: string[] = [];
      // Reads with either tier, writes with the tier that may write (a read key's write is refused on its tier first).
      for (const [operation, args, keys] of [
        ...reads.map(([o, a]) => [o, a, [F.nkR, F.nkRW]] as const),
        ...writes().map(([o, a]) => [o, a, [F.nkRW]] as const),
      ]) {
        for (const key of keys) {
          const h = await http(ghost, operation, args, key);
          expect([operation, h.status, h.env.error.code]).toEqual([operation, 404, 'ORK_GRAPH_NOT_FOUND']);
          expect(h.env).not.toHaveProperty('receipt');
        }
      }
      const denied = await http(ghost, 'create', createArgs(fake, 'Nowhere'), F.nkR);
      expect([denied.status, denied.env.error.code]).toEqual([403, 'ORK_SCOPE_DENIED']);
      for (const [operation, args] of [...reads, ...writes()]) refused(await nk(ghost, operation, args, F.nkRW), 'ORK_GRAPH_NOT_FOUND');
      for (const [operation, args] of reads) refused(await nk(ghost, operation, args, F.nkR), 'ORK_GRAPH_NOT_FOUND');
      for (const grant of [F.oaR, F.oaRW]) {
        for (const [operation, args] of reads) refused(await oa(ghost, operation, args, grant), 'ORK_GRAPH_NOT_FOUND');
      }
      for (const [operation, args] of writes()) {
        const env = await oa(ghost, operation, args, F.oaRW);
        refused(env, 'ORK_GRAPH_NOT_FOUND');
        expect(env).not.toHaveProperty('receipt');
        opIds.push(args.operationId as string);
      }
      // Nothing was reserved under the ghost ID, and no receipt is answered for it.
      expect(journalRows(ghost)).toBe(0);
      for (const id of opIds) {
        const h = await httpReceipt(ghost, id, F.nkRW);
        expect([h.status, h.env.error.code]).toEqual([404, 'ORK_GRAPH_NOT_FOUND']);
        refused(await nk(ghost, 'operationStatus', { operationId: id }, F.nkRW), 'ORK_GRAPH_NOT_FOUND');
        refused(await oa(ghost, 'operationStatus', { operationId: id }, F.oaRW), 'ORK_GRAPH_NOT_FOUND');
      }
      expect(ok(await oaListGraphs(F.oaRW)).result.graphs.map((x: any) => x.graphId)).not.toContain(ghost);
    });
  });

  describe('a suspended graph refuses content, history and receipts through the OAuth connector', () => {
    it('after disconnect, B answers ORK_GRAPH_SUSPENDED to every read, write and receipt lookup with no content, while A keeps working', async () => {
      const g = F.b;
      // A receipt committed on B before the suspension.
      const before = await bodyOf(g.graphId);
      const committed = ok(await oa(g.graphId, 'setBody', setBodyArgs(g, X, 'B secret before suspension', before.bodyVersion), F.oaRW));
      expect(committed.receipt.state).toBe('committed');
      const operationId: string = committed.receipt.operationId;
      expect(ok(await oa(g.graphId, 'operationStatus', { operationId }, F.oaR)).result.receipt).toMatchObject({ operationId, state: 'committed' });

      const disconnected = await F.admin('graphs.disconnect', { graph: g.graphId });
      expect(disconnected).toMatchObject({ graphId: g.graphId, accessState: 'suspended', accessReason: 'disconnected' });
      const [head, count, rows] = [headOf(g.graphId), commitCount(g.graphId), journalRows(g.graphId)];

      const secrets = ['B secret before suspension', 'Shared ID in B', 'Made by the connector', head];
      const noContent = (env: any): void => {
        refused(env, 'ORK_GRAPH_SUSPENDED');
        expect(env).not.toHaveProperty('revision');
        expect(env).not.toHaveProperty('receipt');
        for (const s of secrets) expect(JSON.stringify(env)).not.toContain(s);
      };
      const reads: Array<[string, Record<string, unknown>]> = [
        ['body', { nodeId: X }],
        ['info', {}],
        ['snapshot', {}],
        ['nodeHistory', { nodeId: X }],
        ['activityLog', {}],
        ['resolve', { ref: X }],
        ['search', { query: 'needle' }],
        ['export', {}],
      ];
      for (const grant of [F.oaR, F.oaRW]) {
        for (const [operation, args] of reads) noContent(await oa(g.graphId, operation, args, grant));
        noContent(await oa(g.graphId, 'operationStatus', { operationId }, grant));
      }
      const write = setBodyArgs(g, X, 'after suspension', before.bodyVersion);
      noContent(await oa(g.graphId, 'setBody', write, F.oaRW));
      noContent(await oa(g.graphId, 'create', createArgs(g, 'After suspension'), F.oaRW));
      expect(journal(g.graphId, write.operationId)).toBeNull();
      expect([headOf(g.graphId), commitCount(g.graphId), journalRows(g.graphId)]).toEqual([head, count, rows]);
      // The receipt lookup is refused the same way on HTTP (named key) as on the connector.
      const h = await httpReceipt(g.graphId, operationId, F.nkR);
      expect([h.status, h.env.error.code]).toEqual([423, 'ORK_GRAPH_SUSPENDED']);
      expect(h.env).not.toHaveProperty('result');
      // Discovery names a safe reason only.
      expect(ok(await oaListGraphs(F.oaR)).result.graphs.find((x: any) => x.graphId === g.graphId)).toEqual({
        graphId: g.graphId,
        displayName: 'someone/plans',
        availability: 'unavailable',
        reason: 'suspended',
      });

      // A, with the same node ID, is untouched and still served on the connector.
      const a = ok(await oa(F.a.graphId, 'body', { nodeId: X }, F.oaR));
      expect(a.result.body).toBe('the A needle body');
      const edited = ok(await oa(F.a.graphId, 'setBody', setBodyArgs(F.a, X, 'A after B was suspended', a.result.bodyVersion), F.oaRW));
      expect(edited.receipt).toMatchObject({ state: 'committed', changed: true });
      expect(headOf(F.a.graphId)).toBe(edited.revision);
      expect(ok(await oa(F.a.graphId, 'operationStatus', { operationId: edited.receipt.operationId }, F.oaR)).result.receipt.state).toBe('committed');
    });
  });
});
