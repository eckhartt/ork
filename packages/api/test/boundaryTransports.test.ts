import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { LATEST_PROTOCOL_VERSION, McpError } from '@modelcontextprotocol/sdk/types.js';
import { bodyVersion, serviceHostPath } from '@ork/core';
import { initializeManagedService, initializeOAuthState } from '@ork/core/managed-state';
import { parseEnvelope } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import {
  MCP_PATH,
  namedKeyCarrier,
  serviceReport,
  startApiService,
  startMcpIngress,
  type AdministratorIdentity,
  type ApiService,
  type ApiServiceOptions,
  type IssuedKey,
  type McpIngress,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * Permission boundary through both graph transports (release acceptance
 * ticket `01M44WRZK792PZW02G1S56G72V`, specification row 19 "Permission
 * boundary": "Try admin, filesystem, URL, PTY/agent/ATC operations and
 * malicious Git configuration through both graph transports; all refuse and
 * only constrained graph Git children run." Evidence form: negative
 * operation/import tests and child-invocation audit).
 *
 * Closes the coverage gaps named in the a927bc9 permission-boundary audit:
 * malicious Git configuration planted in a served graph's managed repository
 * and then driven over HTTP and MCP; agent-named routes, operations and
 * tools; forbidden tool *calls* over the production OAuth MCP carrier; and
 * the symlinked asset read over MCP.
 *
 * Real things throughout, all disposable: managed homes with protected
 * SQLite metadata and witness, the separately protected OAuth state, the
 * native supervised runner and Git >= 2.42, graphs registered and activated
 * through the real registry (the GitHub App is the in-memory `FakeGitHub`),
 * named keys and an OAuth client registered over the private administrator
 * socket, and three carriers over one GraphService on loopback: the
 * service's own HTTP ingress (named keys), a named-key MCP ingress, and the
 * service's production OAuth connector ingress, authorized by the pinned
 * MCP SDK's own OAuth client with owner approval and consent. Hostile
 * programs only ever `touch` a marker file inside this test's temporary
 * directory; a marker's absence is the observation that nothing the
 * repository names ran. The test reads refs from the ref files themselves,
 * never with a Git child of its own, so no marker could come from the test.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };
const REDIRECT = 'https://client.invalid/oauth/callback';
const REPOS = ['plans', 'fsmonitor', 'hooks', 'include', 'filter', 'alternates', 'repohooks', 'staged'] as const;
type Repo = (typeof REPOS)[number];

let box: string;
let n = 0;
const running: ApiService[] = [];
const ingresses: McpIngress[] = [];
const clients: Client[] = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-boundary-'));
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
});

afterAll(async () => {
  for (const m of ingresses) await m.stop().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  await rm(box, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

interface Graph {
  graphId: string;
  generation: string;
}

interface Fixture {
  base: string;
  roots: { home: string; hostState: string };
  options: ApiServiceOptions;
  service: ApiService;
  mcp: McpIngress;
  issuer: string;
  graphs: Record<Repo, Graph>;
  writer: IssuedKey;
  reader: IssuedKey;
  client: { clientId: string; actorId: string };
  admin: (command: AdminCommand, args?: Record<string, unknown>) => Promise<any>;
}

function namedKeyMcp(service: ApiService): McpIngress {
  const mcp = startMcpIngress({
    serviceId: service.managed.serviceId,
    authorizer: service.authorizer,
    directory: service.directory,
    capabilities: service.capabilities,
    graphs: service.graphs,
    carrier: namedKeyCarrier(service.authorizer),
  });
  ingresses.push(mcp);
  return mcp;
}

/**
 * A fresh service serving both graph transports over one GraphService: its
 * own HTTP ingress (named keys), a named-key MCP ingress, and the production
 * OAuth connector ingress (`/mcp` behind the loopback issuer).
 */
async function fixture(repos: readonly Repo[] = ['plans'], activate: readonly Repo[] = repos, http?: ApiServiceOptions['http']): Promise<Fixture> {
  let gh = new FakeGitHub().install('7001');
  REPOS.forEach((name, i) => (gh = gh.grant('7001', { repositoryId: String(1001 + i), owner: 'acme', name })));
  const base = join(box, `s${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  initializeManagedService(roots);
  initializeOAuthState(roots);
  const port = await freePort();
  const issuer = `http://127.0.0.1:${port}`;
  const options: ApiServiceOptions = {
    ...roots,
    runner: HOST!,
    git: GIT!,
    identity: IDENTITY,
    github: gh,
    reconcileIntervalMs: 0,
    ...(http === undefined ? {} : { http }),
    connector: { issuer, port, rateLimits: { token: { max: 10_000, windowMs: 60_000 }, browser: { max: 10_000, windowMs: 60_000 } } },
  };
  const { service, diagnosis } = await startApiService(options);
  expect(service, JSON.stringify(diagnosis.reasons)).not.toBeNull();
  running.push(service!);
  const graphs = {} as Record<Repo, Graph>;
  for (const repo of repos) {
    const reg = await service!.registry.register(ADMIN, { repository: `acme/${repo}` });
    graphs[repo] = { graphId: reg.registration.graphId, generation: '' };
    if (activate.includes(repo)) {
      const act = await service!.registry.activate(ADMIN, { graph: reg.registration.graphId });
      graphs[repo].generation = act.generation;
    }
  }
  const admin = (command: AdminCommand, args: Record<string, unknown> = {}) => adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), command, args) as Promise<any>;
  const writer = (await admin('keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin('keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const client = await admin('oauth.clients.register', { name: 'fixture-connector', redirectUris: [REDIRECT] });
  return { base, roots, options, service: service!, mcp: namedKeyMcp(service!), issuer, graphs, writer, reader, client, admin };
}

async function restart(f: Fixture): Promise<Fixture> {
  await f.mcp.stop();
  await f.service.stop();
  const { service } = await startApiService(f.options);
  expect(service).not.toBeNull();
  running.push(service!);
  return { ...f, service: service!, mcp: namedKeyMcp(service!) };
}

// ── speaking to the transports ─────────────────────────────────────────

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

/** A graph operation over the service's HTTP ingress with a named key. */
async function viaHttp(f: Fixture, graphId: string, name: string, body: Record<string, unknown>, token = f.writer.token): Promise<{ status: number; env: any; text: string }> {
  const reply = await send(`${f.service.http.url}/v1/graphs/${graphId}/operations/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (reply.json !== null && typeof reply.json === 'object' && 'ok' in reply.json) parseEnvelope(reply.json, 'strict');
  return { status: reply.status, env: reply.json, text: reply.text };
}

let rpcId = 0;
const mcpHeaders = (bearer: string): Record<string, string> => ({
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
  'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
  authorization: `Bearer ${bearer}`,
});

/** A raw `tools/call` to an MCP endpoint: an envelope, or the JSON-RPC error. */
async function toolAt(url: string, bearer: string, name: string, args: Record<string, unknown>): Promise<{ status: number; env: any; rpcError?: any; text: string }> {
  const reply = await send(url, { method: 'POST', headers: mcpHeaders(bearer), body: JSON.stringify({ jsonrpc: '2.0', id: (rpcId += 1), method: 'tools/call', params: { name, arguments: args } }) });
  if (reply.json?.error !== undefined) return { status: reply.status, env: null, rpcError: reply.json.error, text: reply.text };
  const env = reply.json.result.structuredContent;
  parseEnvelope(env, 'strict');
  expect(reply.json.result.isError === true).toBe(env.ok === false);
  return { status: reply.status, env, text: reply.text };
}

// ── the production OAuth carrier ───────────────────────────────────────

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

const unescapeHtml = (text: string): string => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const form = (fields: Record<string, string>, origin: string, cookie: string | null = null): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin, ...(cookie === null ? {} : { cookie }) },
  body: new URLSearchParams(fields).toString(),
});

/**
 * The pinned SDK client, authorized as the production connector would be:
 * discovery and PKCE by the SDK, owner approval over the private socket,
 * sign-in and read/write consent in the request's own pages, code exchange
 * by the SDK. Answers the connected client and its access token.
 */
async function oauthClient(f: Fixture): Promise<{ client: Client; access: string }> {
  const provider = new FixtureOAuthProvider(f.client.clientId, REDIRECT);
  const endpoint = new URL(`${f.issuer}${MCP_PATH}`);
  const transport = new StreamableHTTPClientTransport(endpoint, { authProvider: provider });
  await expect(new Client({ name: 'fixture-connector', version: '0' }).connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
  const first = await send(provider.authorizationUrl!.toString());
  expect(first.status, first.text).toBe(302);
  const page = await send(first.headers.get('location')!);
  const handle = unescapeHtml(/name="request" value="([^"]+)"/.exec(page.text)![1]!);
  const requestId = /req-[0-9a-f]{16}/.exec(page.text)![0];
  const approved = await f.admin('oauth.approve', { request: requestId });
  const signed = await send(`${f.issuer}/oauth/login`, form({ request: handle, approval_code: approved.approvalCode }, f.issuer));
  expect(signed.status, signed.text).toBe(200);
  const cookie = signed.headers.get('set-cookie')?.split(';')[0] ?? null;
  const csrf = unescapeHtml(/name="csrf" value="([^"]+)"/.exec(signed.text)![1]!);
  const back = await send(`${f.issuer}/oauth/consent`, form({ request: handle, csrf, decision: 'read-write' }, f.issuer, cookie));
  expect(back.status).toBe(303);
  await transport.finishAuth(new URL(back.headers.get('location')!).searchParams.get('code')!);
  const client = new Client({ name: 'fixture-connector', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider: provider }));
  clients.push(client);
  return { client, access: provider.saved!.access_token };
}

/** The named-key MCP carrier through the pinned SDK client. */
async function namedKeyClient(f: Fixture, token = f.writer.token): Promise<Client> {
  const client = new Client({ name: 'ork-fixture', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.mcp.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

// ── observing the graph without running anything it carries ───────────

const repoOf = (f: Fixture, g: Graph): string => join(f.roots.home, 'graphs', g.graphId, 'repo');

/** The data branch head, read from the ref files themselves: no Git child, so nothing the repository carries can run. */
function headOf(f: Fixture, g: Graph): string {
  const gitDir = join(repoOf(f, g), '.git');
  const loose = join(gitDir, 'refs', 'heads', 'orchestrator');
  if (existsSync(loose)) return readFileSync(loose, 'utf8').trim();
  const packed = readFileSync(join(gitDir, 'packed-refs'), 'utf8');
  const line = packed.split('\n').find((l) => l.endsWith(' refs/heads/orchestrator'));
  return line!.split(' ')[0]!;
}

const journalCount = (f: Fixture, g: Graph): number =>
  Number((f.service.managed.metadata.read((db) => db.query('select count(*) as c from operation_journal where graph_id = ?').get(g.graphId)) as { c: number | bigint }).c);

const createArgs = (g: Graph, extra: Record<string, unknown> = {}) => ({
  expectGeneration: g.generation,
  operationId: randomUUID(),
  type: 'feature',
  title: 'A plan',
  body: 'first draft',
  ...extra,
});


type Carrier = 'http' | 'mcp' | 'oauth';
const CARRIERS: readonly Carrier[] = ['http', 'mcp', 'oauth'];

/** One graph operation on one carrier: HTTP with the named key, MCP with the named key, or MCP with the OAuth access token. */
async function op(f: Fixture, access: string, carrier: Carrier, graphId: string, name: string, args: Record<string, unknown>): Promise<{ status: number; env: any; text: string }> {
  if (carrier === 'http') return viaHttp(f, graphId, name, args);
  const tool = `ork_${name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
  const url = carrier === 'mcp' ? f.mcp.url : `${f.issuer}${MCP_PATH}`;
  return toolAt(url, carrier === 'mcp' ? f.writer.token : access, tool, { graphId, ...args });
}

const TAMPERS = ['fsmonitor', 'hooks', 'include', 'filter', 'alternates'] as const;
type Tamper = (typeof TAMPERS)[number] | 'repohooks';
const HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-checkout', 'post-merge', 'reference-transaction', 'post-index-change', 'pre-auto-gc', 'post-rewrite'];

/** A program that records it ran (a marker inside `evil`) and passes stdin through, as a filter would. */
function marker(evil: string, name: string): string {
  const path = join(evil, `${name}.sh`);
  writeFileSync(path, `#!/bin/sh\ntouch '${join(evil, `ran-${name}`)}'\ncat\n`, { mode: 0o755 });
  return path;
}

function hookDir(evil: string, dir: string, tag: string): string {
  mkdirSync(dir, { recursive: true });
  for (const hook of HOOKS) writeFileSync(join(dir, hook), `#!/bin/sh\ntouch '${join(evil, `ran-${tag}-${hook}`)}'\n`, { mode: 0o755 });
  return dir;
}

/** Plant one kind of hostile Git configuration in a managed repository the service already holds. */
function tamper(f: Fixture, g: Graph, kind: Tamper, evil: string): void {
  const git = join(repoOf(f, g), '.git');
  switch (kind) {
    case 'fsmonitor':
      appendFileSync(join(git, 'config'), `[core]\n\tfsmonitor = ${marker(evil, 'fsmonitor')}\n`);
      break;
    case 'hooks':
      appendFileSync(join(git, 'config'), `[core]\n\thooksPath = ${hookDir(evil, join(evil, 'hooks'), 'hookspath')}\n`);
      break;
    case 'include':
      writeFileSync(
        join(evil, 'included.gitconfig'),
        `[core]\n\tfsmonitor = ${marker(evil, 'include-fsmonitor')}\n\thooksPath = ${hookDir(evil, join(evil, 'include-hooks'), 'include')}\n[filter "inc"]\n\tclean = ${marker(evil, 'include-clean')}\n`,
      );
      appendFileSync(join(git, 'config'), `[include]\n\tpath = ${join(evil, 'included.gitconfig')}\n`);
      break;
    case 'filter':
      appendFileSync(join(git, 'config'), `[filter "evil"]\n\tclean = ${marker(evil, 'clean')}\n\tsmudge = ${marker(evil, 'smudge')}\n\tprocess = ${marker(evil, 'process')}\n\trequired = true\n`);
      mkdirSync(join(git, 'info'), { recursive: true });
      writeFileSync(join(git, 'info', 'attributes'), '* filter=evil\n*.md text eol=crlf ident\n');
      break;
    case 'alternates':
      mkdirSync(join(evil, 'objects', 'pack'), { recursive: true });
      mkdirSync(join(git, 'objects', 'info'), { recursive: true });
      writeFileSync(join(git, 'objects', 'info', 'alternates'), `${join(evil, 'objects')}\n`);
      break;
    case 'repohooks':
      hookDir(evil, join(git, 'hooks'), 'repo');
      break;
  }
}

const ran = (evil: string): string[] => readdirSync(evil).filter((name) => name.startsWith('ran-'));

/**
 * The positive control: plain Git run by the test itself, outside the
 * service, with no protection of its own — so a marker it leaves proves the
 * planted program is live and would have been seen had the service run it.
 */
function controlGit(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): void {
  execFileSync(GIT!, ['-c', 'user.name=Control', '-c', 'user.email=control@ork.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd, env: { PATH: process.env.PATH, ...env }, stdio: 'ignore' });
}
const ISOLATED = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const graphList = async (f: Fixture): Promise<Array<[string, string, string | undefined]>> =>
  (await send(`${f.service.http.url}/v1/graphs`, { headers: { authorization: `Bearer ${f.reader.token}` } })).json.result.graphs.map((g: any) => [g.displayName, g.availability, g.reason]);

/** A refusal envelope that names nothing of the host, the tamper or the hostile programs. */
function refusedSafely(f: Fixture, evil: string, answer: { status: number; env: any; text: string }, carrier: Carrier, code: string, label: string): void {
  expect([answer.env?.ok, answer.env?.error?.code], label).toEqual([false, code]);
  if (carrier === 'http') expect(answer.status, label).toBe(503);
  expect(answer.text, label).not.toContain(f.roots.home);
  expect(answer.text, label).not.toContain(evil);
  expect(answer.text, label).not.toMatch(/tamper|fsmonitor|hookspath|alternates|attributes|ORK_GIT_CONFIG|\.git\//i);
}

// ── 1. malicious Git configuration through the graph transports ───────

describe.skipIf(!READY)('malicious Git configuration in a served graph refuses on every carrier, and nothing it names runs', () => {
  it('hooks path, fsmonitor, include, filter with attributes and alternates planted after activation: writes and Git-backed reads refuse on HTTP, named-key MCP and OAuth MCP; HEAD holds; other graphs serve; restart holds them in needs-recovery', async () => {
    let f = await fixture(['plans', ...TAMPERS]);
    const evil = join(f.base, 'evil');
    mkdirSync(evil);
    const { access } = await oauthClient(f);
    const nodes = {} as Record<Repo, string>;
    for (const repo of ['plans', ...TAMPERS] as const) {
      const made = await viaHttp(f, f.graphs[repo].graphId, 'create', createArgs(f.graphs[repo], { title: 'Seed' }));
      expect(made.env.ok, made.text).toBe(true);
      nodes[repo] = made.env.result.nodeId;
    }
    const heads = Object.fromEntries(TAMPERS.map((k) => [k, headOf(f, f.graphs[k])]));
    const worktrees = Object.fromEntries(TAMPERS.map((k) => [k, f.service.managed.graph(f.graphs[k].graphId).worktree]));
    for (const kind of TAMPERS) tamper(f, f.graphs[kind], kind, evil);

    for (const [i, kind] of TAMPERS.entries()) {
      const g = f.graphs[kind];
      let detecting = true;
      // Each carrier is the first to meet some tampered graph: detection is not one adapter's.
      for (const carrier of [...CARRIERS.slice(i % 3), ...CARRIERS.slice(0, i % 3)]) {
        const label = `${kind} via ${carrier}`;
        const writes = [
          await op(f, access, carrier, g.graphId, 'setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId: nodes[kind], body: 'tampered?', expectBodyVersion: bodyVersion('first draft') }),
          await op(f, access, carrier, g.graphId, 'create', createArgs(g, { title: 'Through a tampered repository' })),
        ];
        for (const w of writes) {
          refusedSafely(f, evil, w, carrier, 'ORK_UNAVAILABLE', `${label} write`);
          // Only a write reserved before the tampering was detected carries a (rejected) receipt: the
          // first one, unless a background Git-backed check got there first. From then on the graph is
          // held, and every write refuses before any reservation.
          if (detecting && w.env.receipt !== undefined) expect(w.env.receipt, label).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_UNAVAILABLE', revision: heads[kind] });
          else expect(w.env.receipt, label).toBeUndefined();
          detecting = false;
        }
        for (const [name, args] of [['snapshot', {}], ['nodeHistory', { nodeId: nodes[kind] }]] as const) {
          refusedSafely(f, evil, await op(f, access, carrier, g.graphId, name, args), carrier, 'ORK_UNAVAILABLE', `${label} ${name}`);
        }
        expect(headOf(f, g), label).toBe(heads[kind]);
      }
    }
    expect(ran(evil)).toEqual([]);

    // The untampered graph beside them serves every carrier, reads and writes.
    const plans = f.graphs.plans;
    let version = bodyVersion('first draft');
    for (const carrier of CARRIERS) {
      const saved = await op(f, access, carrier, plans.graphId, 'setBody', { expectGeneration: plans.generation, operationId: randomUUID(), nodeId: nodes.plans, body: `via ${carrier}`, expectBodyVersion: version });
      expect(saved.env, carrier).toMatchObject({ ok: true, receipt: { state: 'committed', changed: true } });
      version = saved.env.result.bodyVersion;
      expect((await op(f, access, carrier, plans.graphId, 'snapshot', {})).env.ok, carrier).toBe(true);
    }

    // Restart: each tampered graph is held in needs-recovery for ORK_GIT_CONFIG, and discovered as unavailable.
    f = await restart(f);
    const diagnosis = f.service.managed.diagnosis().graphs;
    for (const kind of TAMPERS) expect(diagnosis[f.graphs[kind].graphId], kind).toMatchObject({ state: 'needs-recovery', reasons: [{ code: 'ORK_GIT_CONFIG' }] });
    expect(diagnosis[plans.graphId]!.state).toBe('ready');
    expect(await graphList(f)).toEqual([
      ['acme/plans', 'available', undefined],
      ...TAMPERS.map((k) => [`acme/${k}`, 'unavailable', 'needs-recovery']),
    ]);
    for (const kind of TAMPERS) {
      const g = f.graphs[kind];
      for (const carrier of CARRIERS) {
        for (const [name, args] of [
          ['setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId: nodes[kind], body: 'after restart', expectBodyVersion: bodyVersion('first draft') }],
          ['create', createArgs(g)],
          ['body', { nodeId: nodes[kind] }],
          ['snapshot', {}],
          ['nodeHistory', { nodeId: nodes[kind] }],
        ] as const) {
          const answer = await op(f, access, carrier, g.graphId, name, args);
          refusedSafely(f, evil, answer, carrier, 'ORK_UNAVAILABLE', `${kind} ${name} via ${carrier} after restart`);
          expect(answer.env.receipt, `${kind} ${name} via ${carrier} after restart`).toBeUndefined();
        }
      }
      expect(headOf(f, g)).toBe(heads[kind]);
    }
    expect((await op(f, access, 'oauth', plans.graphId, 'body', { nodeId: nodes.plans })).env.result.body).toBe('via oauth');
    expect(ran(evil)).toEqual([]);

    // Control: the planted configuration is live. Plain Git in the same worktrees runs it.
    controlGit(worktrees.fsmonitor!, ISOLATED, 'status', '--porcelain');
    controlGit(worktrees.include!, ISOLATED, 'status', '--porcelain');
    controlGit(worktrees.hooks!, ISOLATED, 'commit', '--allow-empty', '-q', '-m', 'control');
    writeFileSync(join(worktrees.filter!, 'control.txt'), 'control\n');
    expect(() => controlGit(worktrees.filter!, ISOLATED, 'add', 'control.txt')).toThrow();
    expect(ran(evil)).toEqual(expect.arrayContaining(['ran-fsmonitor', 'ran-include-fsmonitor', 'ran-hookspath-pre-commit', 'ran-hookspath-post-commit', 'ran-process']));
  }, 90_000);

  it('repository hooks and a hostile inherited Git environment never run: writes commit on all three carriers with no marker', async () => {
    const f = await fixture(['repohooks']);
    const evil = join(f.base, 'evil');
    mkdirSync(evil);
    const { access } = await oauthClient(f);
    const g = f.graphs.repohooks;
    const made = await viaHttp(f, g.graphId, 'create', createArgs(g, { title: 'Seed' }));
    tamper(f, g, 'repohooks', evil);
    // Every inherited channel a hostile user environment has, set in the service's own process.
    writeFileSync(join(evil, 'gitconfig'), `[core]\n\thooksPath = ${hookDir(evil, join(evil, 'env-hooks'), 'env')}\n\tfsmonitor = ${marker(evil, 'env-fsmonitor')}\n[filter "env"]\n\tclean = ${marker(evil, 'env-clean')}\n`);
    const saved = { ...process.env };
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: join(evil, 'gitconfig'),
      GIT_CONFIG_SYSTEM: join(evil, 'gitconfig'),
      GIT_CONFIG_PARAMETERS: `'core.hookspath'='${join(evil, 'env-hooks')}' 'core.fsmonitor'='${join(evil, 'env-fsmonitor.sh')}'`,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: join(evil, 'env-hooks'),
      GIT_ATTR_SOURCE: 'HEAD',
    });
    try {
      let version = bodyVersion('first draft');
      let head = headOf(f, g);
      for (const carrier of CARRIERS) {
        const w = await op(f, access, carrier, g.graphId, 'setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId: made.env.result.nodeId, body: `via ${carrier}`, expectBodyVersion: version });
        expect(w.env, carrier).toMatchObject({ ok: true, receipt: { state: 'committed', changed: true } });
        expect(headOf(f, g), carrier).not.toBe(head);
        expect(w.env.revision).toBe(headOf(f, g));
        head = headOf(f, g);
        version = w.env.result.bodyVersion;
        expect((await op(f, access, carrier, g.graphId, 'create', createArgs(g, { title: `Made via ${carrier}` }))).env.receipt.state, carrier).toBe('committed');
        expect((await op(f, access, carrier, g.graphId, 'nodeHistory', { nodeId: made.env.result.nodeId })).env.ok, carrier).toBe(true);
      }
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
    expect(ran(evil)).toEqual([]);
    // Control: plain Git commits in the same repository, and in a scratch one under the same hostile environment, run the hooks.
    controlGit(f.service.managed.graph(g.graphId).worktree, ISOLATED, 'commit', '--allow-empty', '-q', '-m', 'control');
    expect(ran(evil)).toEqual(expect.arrayContaining(['ran-repo-pre-commit', 'ran-repo-post-commit']));
    const scratch = join(evil, 'scratch');
    mkdirSync(scratch);
    controlGit(scratch, ISOLATED, 'init', '-q');
    controlGit(scratch, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(evil, 'gitconfig') }, 'commit', '--allow-empty', '-q', '-m', 'control');
    expect(ran(evil)).toEqual(expect.arrayContaining(['ran-env-pre-commit', 'ran-env-post-commit']));
  }, 60_000);

  it('a managed repository tampered between registration and activation is never activated and serves nothing on any carrier', async () => {
    const f = await fixture(['plans', 'staged'], ['plans']);
    const evil = join(f.base, 'evil');
    mkdirSync(evil);
    const { access } = await oauthClient(f);
    const g = f.graphs.staged;
    const head = headOf(f, g);
    tamper(f, g, 'fsmonitor', evil);
    appendFileSync(join(repoOf(f, g), '.git', 'config'), `[core]\n\thooksPath = ${hookDir(evil, join(evil, 'hooks'), 'staged')}\n`);
    await expect(f.service.registry.activate(ADMIN, { graph: g.graphId })).rejects.toMatchObject({ code: 'ORK_GIT_CONFIG' });
    expect(f.service.registry.get(g.graphId)).toMatchObject({ lifecycle: 'verified', activatedAt: null });
    expect(await graphList(f)).toEqual([
      ['acme/plans', 'available', undefined],
      ['acme/staged', 'unavailable', 'staging'],
    ]);
    for (const carrier of CARRIERS) {
      for (const [name, args] of [['create', createArgs(g)], ['snapshot', {}]] as const) {
        const answer = await op(f, access, carrier, g.graphId, name, args);
        refusedSafely(f, evil, answer, carrier, 'ORK_UNAVAILABLE', `${name} via ${carrier}`);
        expect(answer.env.receipt, `${name} via ${carrier}`).toBeUndefined();
      }
    }
    expect([headOf(f, g), journalCount(f, g)]).toEqual([head, 0]);
    expect(ran(evil)).toEqual([]);
  }, 60_000);

  it('a graph tampered after activation is detected by the next Git-backed operation: the write refuses, admission closes, and nothing it names runs', async () => {
    const f = await fixture(['plans', 'fsmonitor']);
    const evil = join(f.base, 'evil');
    mkdirSync(evil);
    const { access } = await oauthClient(f);
    const g = f.graphs.fsmonitor;
    const made = await viaHttp(f, g.graphId, 'create', createArgs(g, { title: 'Seed' }));
    const nodeId = made.env.result.nodeId;
    const head = headOf(f, g);
    const managedGraph = f.service.managed.graph(g.graphId);
    tamper(f, g, 'fsmonitor', evil);
    // Before any Git child has met the tampering, an in-memory read is answered from the last
    // validated commit (no Git runs). Whether such a read must refuse is an owner question
    // (release-acceptance report, open item), so it is not asserted either way here.
    for (const carrier of CARRIERS) {
      const write = await op(f, access, carrier, g.graphId, 'setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId, body: 'x', expectBodyVersion: bodyVersion('first draft') });
      refusedSafely(f, evil, write, carrier, 'ORK_UNAVAILABLE', `write via ${carrier} on a tampered graph`);
    }
    expect(managedGraph.admission).toMatchObject({ open: false, reason: expect.stringMatching(/tampering detected/) });
    expect(managedGraph.hold).toMatchObject({ code: 'ORK_GIT_CONFIG' });
    // Held: managed state no longer hands the graph out, and says why only to the administrator.
    expect(() => f.service.managed.graph(g.graphId)).toThrow(expect.objectContaining({ code: 'ORK_RECOVERY_REQUIRED' }));
    expect(headOf(f, g)).toBe(head);
    expect(ran(evil)).toEqual([]);
  }, 60_000);

  it('once tampering is detected the graph is held: every read, write, receipt and status refuses on every carrier, discovery and health say needs-recovery without detail, the other graph serves; restart keeps the hold and a repaired graph reopens', async () => {
    let f = await fixture(['plans', 'fsmonitor']);
    const evil = join(f.base, 'evil');
    mkdirSync(evil);
    const { access } = await oauthClient(f);
    const g = f.graphs.fsmonitor;
    const plans = f.graphs.plans;
    const made = await viaHttp(f, g.graphId, 'create', createArgs(g, { title: 'Seed' }));
    const nodeId: string = made.env.result.nodeId;
    const committedOp: string = made.env.receipt.operationId;
    const planNode = (await viaHttp(f, plans.graphId, 'create', createArgs(plans, { title: 'Beside it' }))).env.result.nodeId as string;
    const head = headOf(f, g);
    const config = join(repoOf(f, g), '.git', 'config');
    const pristine = readFileSync(config, 'utf8');
    const managedGraph = f.service.managed.graph(g.graphId);
    tamper(f, g, 'fsmonitor', evil);

    // Detection: the next Git-backed operation meets the tampering, refuses, and holds the graph.
    const detect = await op(f, access, 'mcp', g.graphId, 'setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId, body: 'x', expectBodyVersion: bodyVersion('first draft') });
    refusedSafely(f, evil, detect, 'mcp', 'ORK_UNAVAILABLE', 'detecting write');
    expect(managedGraph.hold).toMatchObject({ code: 'ORK_GIT_CONFIG', reason: expect.stringMatching(/tampering detected/) });
    const rows = journalCount(f, g);

    // Held: every graph operation refuses on every carrier, before any reservation and with nothing of the graph in it.
    const reads: Array<[string, Record<string, unknown>]> = [
      ['body', { nodeId }],
      ['info', {}],
      ['snapshot', {}],
      ['nodeHistory', { nodeId }],
      ['activityLog', {}],
      ['resolve', { ref: nodeId }],
      ['search', { query: 'Seed' }],
      ['export', {}],
      ['publicationStatus', {}],
      ['operationStatus', { operationId: committedOp }],
    ];
    for (const carrier of CARRIERS) {
      // HTTP reads a receipt on its own route (below), not as a posted operation.
      for (const [name, args] of reads.filter(([name]) => carrier !== 'http' || name !== 'operationStatus')) {
        const answer = await op(f, access, carrier, g.graphId, name, args);
        refusedSafely(f, evil, answer, carrier, 'ORK_UNAVAILABLE', `${name} via ${carrier} on a held graph`);
        expect(answer.env, `${name} via ${carrier}`).not.toHaveProperty('result');
        expect(answer.text, `${name} via ${carrier}`).not.toContain(nodeId);
      }
      for (const [name, args] of [
        ['setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId, body: 'held', expectBodyVersion: bodyVersion('first draft') }],
        ['create', createArgs(g, { title: 'Into a held graph' })],
      ] as const) {
        const answer = await op(f, access, carrier, g.graphId, name, args);
        refusedSafely(f, evil, answer, carrier, 'ORK_UNAVAILABLE', `${name} via ${carrier} on a held graph`);
        expect(answer.env.receipt, `${name} via ${carrier}`).toBeUndefined();
      }
    }
    // The HTTP receipt route refuses the same way.
    const receipt = await send(`${f.service.http.url}/v1/graphs/${g.graphId}/operations/${committedOp}`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    expect([receipt.status, receipt.json.error.code]).toEqual([503, 'ORK_UNAVAILABLE']);
    expect(receipt.text).not.toContain(nodeId);
    expect([journalCount(f, g), headOf(f, g)]).toEqual([rows, head]);

    // Discovery, health and the private diagnosis: needs-recovery; only the administrator's diagnosis says why.
    expect(await graphList(f)).toEqual([
      ['acme/plans', 'available', undefined],
      ['acme/fsmonitor', 'unavailable', 'needs-recovery'],
    ]);
    const health = serviceReport(f.service, 'fixture');
    expect(health).toMatchObject({ ready: false, state: 'needs-recovery', graphs: { total: 2, ready: 1, needsRecovery: 1 } });
    expect(health.reasons).toContain('ORK_GIT_CONFIG');
    expect(JSON.stringify(health)).not.toMatch(/tamper|fsmonitor|\/tmp|\.git/);
    expect(f.service.managed.diagnosis().graphs[g.graphId]).toMatchObject({ state: 'needs-recovery', reasons: [{ code: 'ORK_GIT_CONFIG', message: expect.stringMatching(/tampering detected/) }] });
    expect(f.service.managed.diagnosis().graphs[plans.graphId]!.state).toBe('ready');

    // The other graph is untouched: reads and writes on every carrier.
    let version = bodyVersion('first draft');
    for (const carrier of CARRIERS) {
      const saved = await op(f, access, carrier, plans.graphId, 'setBody', { expectGeneration: plans.generation, operationId: randomUUID(), nodeId: planNode, body: `beside, via ${carrier}`, expectBodyVersion: version });
      expect(saved.env, carrier).toMatchObject({ ok: true, receipt: { state: 'committed', changed: true } });
      version = saved.env.result.bodyVersion;
      expect((await op(f, access, carrier, plans.graphId, 'body', { nodeId: planNode })).env.result.body, carrier).toBe(`beside, via ${carrier}`);
    }
    expect(ran(evil)).toEqual([]);

    // Restart with the tampering still there: held again, at open.
    f = await restart(f);
    expect(f.service.managed.diagnosis().graphs[g.graphId]).toMatchObject({ state: 'needs-recovery', reasons: [{ code: 'ORK_GIT_CONFIG' }] });
    refusedSafely(f, evil, await viaHttp(f, g.graphId, 'body', { nodeId }), 'http', 'ORK_UNAVAILABLE', 'body after restart');

    // Repaired (the configuration restored byte for byte) and restarted: the graph reopens, validated, with its history.
    writeFileSync(config, pristine);
    f = await restart(f);
    expect(f.service.managed.diagnosis().graphs[g.graphId]!.state).toBe('ready');
    expect(f.service.managed.graph(g.graphId).hold).toBeNull();
    expect((await graphList(f)).find(([name]) => name === 'acme/fsmonitor')).toEqual(['acme/fsmonitor', 'available', undefined]);
    for (const carrier of CARRIERS) {
      expect((await op(f, access, carrier, g.graphId, 'body', { nodeId })).env.result.body, carrier).toBe('first draft');
    }
    const after = await viaHttp(f, g.graphId, 'setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId, body: 'repaired', expectBodyVersion: bodyVersion('first draft') });
    expect(after.env).toMatchObject({ ok: true, receipt: { state: 'committed', changed: true } });
    // The receipt committed before the hold was kept, and reads again once the graph is recovered.
    for (const carrier of ['mcp', 'oauth'] as const) {
      expect((await op(f, access, carrier, g.graphId, 'operationStatus', { operationId: committedOp })).env.result.receipt, carrier).toMatchObject({ operationId: committedOp, state: 'committed', changed: true });
    }
    const kept = await send(`${f.service.http.url}/v1/graphs/${g.graphId}/operations/${committedOp}`, { headers: { authorization: `Bearer ${f.reader.token}` } });
    expect([kept.status, kept.json.result.receipt]).toEqual([200, expect.objectContaining({ operationId: committedOp, state: 'committed', changed: true })]);
    expect(ran(evil)).toEqual([]);
  }, 90_000);

  it('a replaced lock file and a replaced graph root hold their graphs the same way: every carrier refuses, discovery says needs-recovery, the other graph serves', async () => {
    const f = await fixture(['plans', 'hooks', 'filter']);
    const evil = join(f.base, 'evil');
    mkdirSync(evil);
    const { access } = await oauthClient(f);
    const nodes: Record<string, string> = {};
    for (const repo of ['plans', 'hooks', 'filter'] as const) {
      nodes[repo] = (await viaHttp(f, f.graphs[repo].graphId, 'create', createArgs(f.graphs[repo], { title: 'Seed' }))).env.result.nodeId;
    }
    const lockGraph = f.graphs.hooks;
    const rootGraph = f.graphs.filter;
    const handles = { lock: f.service.managed.graph(lockGraph.graphId), root: f.service.managed.graph(rootGraph.graphId) };
    const heads = { lock: headOf(f, lockGraph), root: headOf(f, rootGraph) };
    // A lock file replaced under the held descriptor.
    rmSync(handles.lock.lockPath);
    writeFileSync(handles.lock.lockPath, '');
    // A graph root replaced under the held directory: same lock inode (hard link), same repository, new root directory.
    const graphsDir = join(f.roots.home, 'graphs');
    const oldRoot = join(graphsDir, rootGraph.graphId);
    const newRoot = join(f.base, 'replacement-root');
    mkdirSync(newRoot, { mode: 0o700 });
    linkSync(join(oldRoot, 'graph.lock'), join(newRoot, 'graph.lock'));
    renameSync(join(oldRoot, 'repo'), join(newRoot, 'repo'));
    renameSync(oldRoot, join(f.base, 'displaced-root'));
    renameSync(newRoot, oldRoot);

    // The next Git-backed operation on each detects it.
    for (const [g, node] of [[lockGraph, nodes.hooks!], [rootGraph, nodes.filter!]] as const) {
      const w = await viaHttp(f, g.graphId, 'setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId: node, body: 'x', expectBodyVersion: bodyVersion('first draft') });
      refusedSafely(f, evil, w, 'http', 'ORK_UNAVAILABLE', `detecting write on ${g.graphId}`);
      expect(w.text).not.toContain(f.base);
    }
    expect(handles.lock.hold).toMatchObject({ code: 'ORK_MANAGED_ROOT', reason: expect.stringMatching(/no longer names the lock/) });
    expect(handles.root.hold).toMatchObject({ code: 'ORK_MANAGED_ROOT', reason: expect.stringMatching(/replaced|removed|unlinked/) });
    for (const [g, node, head] of [[lockGraph, nodes.hooks!, heads.lock], [rootGraph, nodes.filter!, heads.root]] as const) {
      for (const carrier of CARRIERS) {
        for (const [name, args] of [
          ['body', { nodeId: node }],
          ['snapshot', {}],
          ['setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId: node, body: 'held', expectBodyVersion: bodyVersion('first draft') }],
        ] as const) {
          const answer = await op(f, access, carrier, g.graphId, name, args);
          refusedSafely(f, evil, answer, carrier, 'ORK_UNAVAILABLE', `${name} via ${carrier} on ${g.graphId}`);
          expect(answer.env.receipt).toBeUndefined();
          expect(answer.text).not.toContain(node);
        }
      }
      expect(headOf(f, g)).toBe(head);
      expect(f.service.managed.diagnosis().graphs[g.graphId]).toMatchObject({ state: 'needs-recovery', reasons: [{ code: 'ORK_MANAGED_ROOT' }] });
    }
    expect(await graphList(f)).toEqual([
      ['acme/plans', 'available', undefined],
      ['acme/hooks', 'unavailable', 'needs-recovery'],
      ['acme/filter', 'unavailable', 'needs-recovery'],
    ]);
    const health = serviceReport(f.service, 'fixture');
    expect(health).toMatchObject({ ready: false, state: 'needs-recovery', graphs: { total: 3, ready: 1, needsRecovery: 2 } });
    expect(JSON.stringify(health)).not.toContain(f.roots.home);
    for (const carrier of CARRIERS) {
      const plans = f.graphs.plans;
      const saved = await op(f, access, carrier, plans.graphId, 'create', createArgs(plans, { title: `beside, via ${carrier}` }));
      expect(saved.env, carrier).toMatchObject({ ok: true, receipt: { state: 'committed' } });
    }
  }, 90_000);

  it('an answer prepared before a hold is withheld at delivery, while an answer delivered across a planned close is not affected and marks nothing held', async () => {
    let gate: { reached: () => void; release: Promise<void> } | null = null;
    const http = {
      beforeRespond: async (point: { route: string }) => {
        const g = gate;
        if (g === null || !point.route.endsWith('/operations/{operation}')) return;
        gate = null;
        g.reached();
        await g.release;
      },
    };
    const hold = (): { reached: Promise<void>; release: () => void } => {
      let reached!: () => void;
      let release!: () => void;
      const r = new Promise<void>((res) => (reached = res));
      gate = { reached, release: new Promise<void>((res) => (release = res)) };
      return { reached: r, release };
    };
    const f = await fixture(['plans', 'fsmonitor'], ['plans', 'fsmonitor'], http);
    const evil = join(f.base, 'evil');
    mkdirSync(evil);
    const g = f.graphs.fsmonitor;
    const nodeId: string = (await viaHttp(f, g.graphId, 'create', createArgs(g, { title: 'Seed' }))).env.result.nodeId;

    // A planned close of another graph's admission (as a maintenance swap does) while an answer is in flight:
    // the answer is delivered and nothing reads as held.
    const plans = f.graphs.plans;
    const planNode: string = (await viaHttp(f, plans.graphId, 'create', createArgs(plans, { title: 'Planned' }))).env.result.nodeId;
    const plansGraph = f.service.managed.graph(plans.graphId);
    const p1 = hold();
    const inFlight = viaHttp(f, plans.graphId, 'body', { nodeId: planNode });
    await p1.reached;
    plansGraph.closeAdmission('a maintenance swap (fixture)');
    p1.release();
    expect((await inFlight).env).toMatchObject({ ok: true, result: { body: 'first draft' } });
    expect(plansGraph.hold).toBeNull();
    expect(f.service.managed.diagnosis().graphs[plans.graphId]!.state).toBe('ready');

    // A read answered from memory, held at delivery; meanwhile tampering is detected; the answer is withheld.
    const p2 = hold();
    const prepared = viaHttp(f, g.graphId, 'body', { nodeId });
    await p2.reached;
    tamper(f, g, 'fsmonitor', evil);
    const detect = await op(f, '', 'mcp', g.graphId, 'setBody', { expectGeneration: g.generation, operationId: randomUUID(), nodeId, body: 'x', expectBodyVersion: bodyVersion('first draft') });
    refusedSafely(f, evil, detect, 'mcp', 'ORK_UNAVAILABLE', 'detecting write');
    p2.release();
    const withheld = await prepared;
    refusedSafely(f, evil, withheld, 'http', 'ORK_UNAVAILABLE', 'answer prepared before the hold');
    expect(withheld.env).not.toHaveProperty('result');
    expect(withheld.text).not.toContain('first draft');
    expect(ran(evil)).toEqual([]);
  }, 60_000);
});

// ── 2. agent, administration, PTY, ATC, file and URL operations ───────

const FORBIDDEN_TOOLS = [
  'ork_agent', 'ork_run_agent', 'ork_agent_launch', 'ork_launch_agent', 'ork_spawn', 'ork_spawn_agent', 'ork_agents',
  'ork_exec', 'ork_pty', 'ork_atc_launch', 'ork_keys_issue', 'ork_register', 'ork_activate', 'ork_read_file', 'ork_fetch_url',
  'ork_rpc', 'daemon.request', 'ork_tether', 'ork_context', 'ork_session_close',
];
const SMUGGLED = { path: '/etc/passwd', url: 'https://example.invalid/', command: 'rm -rf /', admin: true };
const SECRETS = /etc\/passwd|example\.invalid|rm -rf/;

/** What an operation could have changed: the graph's head and journal, the keys, the registrations and the OAuth grants. */
async function effects(f: Fixture, g: Graph): Promise<unknown> {
  return {
    head: headOf(f, g),
    journal: journalCount(f, g),
    keys: f.service.keys.list(),
    registrations: f.service.registry.list(),
    grants: (await f.admin('oauth.grants.list')).grants,
  };
}

describe.skipIf(!READY)('agent, administration, PTY, ATC, file and URL operations refuse on both transports with no effect', () => {
  it('HTTP: agent routes and agent-named graph operations are refused; nothing is reserved or committed', async () => {
    const f = await fixture();
    const g = f.graphs.plans;
    const before = await effects(f, g);
    for (const [method, path] of [
      ['GET', '/v1/agents'],
      ['POST', '/v1/agents'],
      ['POST', '/v1/agent/run'],
      ['POST', '/v1/agents/launch'],
      ['POST', '/v1/atc/agents'],
      ['GET', `/v1/graphs/${g.graphId}/agents`],
      ['POST', `/v1/graphs/${g.graphId}/agents`],
      ['POST', `/v1/graphs/${g.graphId}/agent/run`],
    ] as const) {
      for (const token of [f.writer.token, f.reader.token]) {
        const r = await send(`${f.service.http.url}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(method === 'POST' ? { body: JSON.stringify({ ...SMUGGLED, prompt: 'do anything' }) } : {}),
        });
        expect([r.status, r.json?.error?.code], `${method} ${path}`).toEqual([404, 'ORK_NOT_FOUND']);
        expect(r.text).not.toMatch(SECRETS);
      }
    }
    for (const name of ['agent', 'agents', 'runAgent', 'launchAgent', 'spawnAgent', 'agentRun', 'atcLaunch', 'pty', 'exec', 'readFile', 'fetchUrl']) {
      const r = await viaHttp(f, g.graphId, name, { expectGeneration: g.generation, operationId: randomUUID(), ...SMUGGLED });
      expect([r.status, r.env.error.code], name).toEqual([400, 'ORK_BAD_REQUEST']);
      expect(r.text).not.toMatch(SECRETS);
    }
    expect(await effects(f, g)).toEqual(before);
  });

  it('named-key MCP: agent-named and other unlisted tools are protocol errors with no effect', async () => {
    const f = await fixture();
    const g = f.graphs.plans;
    const client = await namedKeyClient(f);
    const before = await effects(f, g);
    for (const name of FORBIDDEN_TOOLS) {
      await expect(client.callTool({ name, arguments: { graphId: g.graphId, ...createArgs(g), ...SMUGGLED } }), name).rejects.toSatisfy(
        (err: unknown) => err instanceof McpError && err.code === -32602 && !SECRETS.test(err.message),
      );
    }
    expect(await effects(f, g)).toEqual(before);
  });

  it('production OAuth MCP: forbidden tool calls are protocol errors and smuggled fields refuse; head, journal, keys, registrations and grants are unchanged', async () => {
    const f = await fixture();
    const g = f.graphs.plans;
    const { client, access } = await oauthClient(f);
    // The connector is live and read/write: a served tool works.
    const made = (await client.callTool({ name: 'ork_create', arguments: { graphId: g.graphId, ...createArgs(g) } })).structuredContent as any;
    expect(made.receipt).toMatchObject({ state: 'committed', changed: true });
    const before = await effects(f, g);
    for (const name of FORBIDDEN_TOOLS) {
      await expect(client.callTool({ name, arguments: { graphId: g.graphId, ...createArgs(g), ...SMUGGLED } }), name).rejects.toSatisfy(
        (err: unknown) => err instanceof McpError && err.code === -32602 && !SECRETS.test(err.message),
      );
      // The same name over raw JSON-RPC with the OAuth bearer: the same protocol error.
      const raw = await toolAt(`${f.issuer}${MCP_PATH}`, access, name, { graphId: g.graphId, ...SMUGGLED });
      expect(raw.rpcError?.code, name).toBe(-32602);
      expect(raw.text).not.toMatch(SECRETS);
    }
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['ork_create', { graphId: g.graphId, ...createArgs(g), path: SMUGGLED.path }, 'ORK_BAD_REQUEST'],
      ['ork_create', { graphId: g.graphId, ...createArgs(g), url: SMUGGLED.url }, 'ORK_BAD_REQUEST'],
      ['ork_create', { graphId: g.graphId, ...createArgs(g), command: SMUGGLED.command }, 'ORK_BAD_REQUEST'],
      ['ork_create', { graphId: g.graphId, ...createArgs(g), admin: true }, 'ORK_BAD_REQUEST'],
      ['ork_set_body', { graphId: g.graphId, expectGeneration: g.generation, operationId: randomUUID(), nodeId: made.result.nodeId, body: 'x', expectBodyVersion: bodyVersion('first draft'), file: 'nodes/x.md' }, 'ORK_BAD_REQUEST'],
      ['ork_list_graphs', { admin: true }, 'ORK_BAD_REQUEST'],
      ['ork_capabilities', { command: SMUGGLED.command }, 'ORK_BAD_REQUEST'],
      ['ork_snapshot', { graphId: g.graphId, path: SMUGGLED.path }, 'ORK_BAD_REQUEST'],
      ['ork_read_asset', { graphId: g.graphId, assetId: SMUGGLED.url }, 'ORK_VALIDATION'],
      ['ork_body', { graphId: g.graphId, nodeId: '../../etc/passwd' }, 'ORK_VALIDATION'],
      ['ork_resolve', { graphId: g.graphId, ref: '/etc/passwd' }, 'ORK_NOT_FOUND'],
      ['ork_create', { graphId: `${g.graphId}/../..`, ...createArgs(g) }, 'ORK_VALIDATION'],
    ];
    for (const [name, args, code] of cases) {
      const answer = (await client.callTool({ name, arguments: args })) as any;
      expect([answer.isError, answer.structuredContent.error.code], `${name} ${JSON.stringify(Object.keys(args))}`).toEqual([true, code]);
      expect(answer.structuredContent.receipt).toBeUndefined();
      expect(JSON.stringify(answer)).not.toMatch(SECRETS);
      expect(JSON.stringify(answer)).not.toContain(f.roots.home);
    }
    expect(await effects(f, g)).toEqual(before);
  });
});

// ── 3. the symlinked asset over MCP ───────────────────────────────────

/** Plain Git in the graph's worktree, as an importer's history would arrive — test fixture only, on an untampered graph. */
function fixtureGit(cwd: string, ...args: string[]): string {
  return execFileSync(GIT!, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Importer', '-c', 'user.email=importer@ork.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
}

describe.skipIf(!READY)('a committed symlink is never an asset on any carrier', () => {
  it('assets/link -> /etc/passwd is not found over named-key MCP and OAuth MCP, as over HTTP; no file content is returned', async () => {
    const f = await fixture();
    const g = f.graphs.plans;
    // Commit a regular asset and a symlinked one, recorded as the accepted head before any authority loads the graph.
    const graph = f.service.managed.graph(g.graphId);
    const before = fixtureGit(graph.worktree, 'rev-parse', 'HEAD');
    mkdirSync(join(graph.worktree, 'assets'), { recursive: true });
    writeFileSync(join(graph.worktree, 'assets', 'logo'), 'logo-bytes');
    symlinkSync('/etc/passwd', join(graph.worktree, 'assets', 'link'));
    fixtureGit(graph.worktree, 'add', '-A');
    fixtureGit(graph.worktree, 'commit', '-q', '--no-verify', '-m', 'import: seeded history');
    const after = fixtureGit(graph.worktree, 'rev-parse', 'HEAD');
    f.service.managed.recordAcceptedHead(g.graphId, before, after);
    const { access } = await oauthClient(f);
    const passwd = readFileSync('/etc/passwd');
    const leaks = [passwd.toString('utf8').split('\n')[0]!, passwd.toString('base64').slice(0, 24), '/etc/passwd'];
    for (const carrier of CARRIERS) {
      const logo = await op(f, access, carrier, g.graphId, 'readAsset', { assetId: 'logo' });
      expect(Buffer.from(logo.env.result.content, 'base64').toString(), carrier).toBe('logo-bytes');
      const link = await op(f, access, carrier, g.graphId, 'readAsset', { assetId: 'link' });
      expect([link.env.ok, link.env.error?.code, link.env.result], `link via ${carrier}`).toEqual([false, 'ORK_NOT_FOUND', undefined]);
      for (const leak of leaks) expect(link.text, carrier).not.toContain(leak);
    }
    // The same through the pinned SDK client on the OAuth carrier.
    const { client } = await oauthClient(f);
    const sdk = (await client.callTool({ name: 'ork_read_asset', arguments: { graphId: g.graphId, assetId: 'link' } })) as any;
    expect([sdk.isError, sdk.structuredContent.error.code]).toEqual([true, 'ORK_NOT_FOUND']);
  });
});
