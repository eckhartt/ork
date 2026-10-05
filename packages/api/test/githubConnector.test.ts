import { createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { GitHubAppConnector, parseRepositorySelector, startApiService, type AdministratorIdentity, type ApiService } from '../src/index.js';

/**
 * The GitHub App REST connector against a loopback stand-in for GitHub's API
 * (specification `01M44SZ5ZZ` §2): App JWTs signed with a test-only RSA key
 * and verified by the stand-in, installation tokens, pagination, transfer
 * between installations, and every way an answer can fail to be evidence.
 * Nothing leaves 127.0.0.1; no real App, installation, account or token.
 */

const APP_ID = '424242';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface Repo {
  id: number;
  name: string;
  owner: string;
  private: boolean;
  fork?: boolean;
  parent?: number;
}
interface Installation {
  repos: Repo[];
  permissions: Record<string, string>;
}

type Fault = { status: number; headers?: Record<string, string>; body?: string } | 'hang' | 'bad-json';

/** The stand-in's state and its record of what it was asked. */
const gh = {
  installations: new Map<number, Installation>(),
  tokens: new Map<string, { installation: number; valid: boolean }>(),
  faults: new Map<string, Fault>(),
  /** Faults that fire once, on the Nth matching request (1-based). */
  faultOnce: new Map<string, { at: number; seen: number; fault: Fault }>(),
  jwtIssuers: [] as string[],
  requests: [] as string[],
  /** Each repository's branch refs, for matching-refs. */
  refs: new Map<number, Array<{ ref: string; sha: string; type: string }>>(),
};

/** Every token issued so far expires now (answers 401); tokens minted afterwards are good. */
function expireIssuedTokens(): void {
  for (const t of gh.tokens.values()) t.valid = false;
}

let server: ReturnType<typeof Bun.serve>;
let base: string;

function verifyJwt(header: string | null): boolean {
  const token = header?.replace(/^Bearer /, '') ?? '';
  const [h, p, sig] = token.split('.');
  if (!h || !p || !sig) return false;
  const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url'));
  if (!ok) return false;
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss: string; exp: number; iat: number };
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp <= now || claims.iat > now + 1 || claims.exp - claims.iat > 600) return false;
  gh.jwtIssuers.push(claims.iss);
  return claims.iss === APP_ID;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function repoJson(r: Repo, full = false): unknown {
  return {
    id: r.id,
    name: r.name,
    full_name: `${r.owner}/${r.name}`,
    owner: { login: r.owner },
    private: r.private,
    fork: r.fork ?? false,
    ...(full && r.parent !== undefined ? { parent: { id: r.parent } } : {}),
  };
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const route = `${req.method} ${url.pathname}`;
  gh.requests.push(`${route}${url.search}`);
  for (const [prefix, entry] of gh.faultOnce) {
    if (route.startsWith(prefix) || `${route}${url.search}`.startsWith(prefix)) {
      entry.seen += 1;
      if (entry.seen === entry.at) {
        gh.faultOnce.delete(prefix);
        return fault(entry.fault);
      }
    }
  }
  for (const [prefix, f] of gh.faults) if (`${route}${url.search}`.startsWith(prefix)) return fault(f);
  const page = Number(url.searchParams.get('page') ?? '1');
  const perPage = Number(url.searchParams.get('per_page') ?? '30');
  const slice = <T>(all: T[]): T[] => all.slice((page - 1) * perPage, page * perPage);

  let m = /^POST \/app\/installations\/(\d+)\/access_tokens$/.exec(route);
  if (m) {
    if (!verifyJwt(req.headers.get('authorization'))) return json(401, { message: 'Bad credentials' });
    const installation = gh.installations.get(Number(m[1]));
    if (installation === undefined) return json(404, { message: 'Not Found' });
    const token = `ghs_${randomBytes(18).toString('hex')}`;
    gh.tokens.set(token, { installation: Number(m[1]), valid: true });
    return json(201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: installation.permissions });
  }
  if (route === 'GET /app/installations') {
    if (!verifyJwt(req.headers.get('authorization'))) return json(401, { message: 'Bad credentials' });
    return json(200, slice([...gh.installations.keys()].sort((a, b) => a - b)).map((id) => ({ id })));
  }
  m = /^GET \/repos\/([^/]+)\/([^/]+)\/installation$/.exec(route);
  if (m) {
    if (!verifyJwt(req.headers.get('authorization'))) return json(401, { message: 'Bad credentials' });
    for (const [id, inst] of gh.installations) {
      if (inst.repos.some((r) => r.owner.toLowerCase() === m![1]!.toLowerCase() && r.name.toLowerCase() === m![2]!.toLowerCase())) {
        return json(200, { id });
      }
    }
    return json(404, { message: 'Not Found' });
  }
  const bearer = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  const token = gh.tokens.get(bearer);
  if (token === undefined || !token.valid) return json(401, { message: 'Bad credentials' });
  const installation = gh.installations.get(token.installation)!;
  if (route === 'GET /installation/repositories') {
    return json(200, { total_count: installation.repos.length, repositories: slice(installation.repos).map((r) => repoJson(r)) });
  }
  m = /^GET \/repositories\/(\d+)\/git\/matching-refs\/(.+)$/.exec(route);
  if (m) {
    if (!installation.repos.some((r) => r.id === Number(m![1]))) return json(404, { message: 'Not Found' });
    const prefix = `refs/${decodeURIComponent(m[2]!)}`;
    return json(200, (gh.refs.get(Number(m[1])) ?? []).filter((r) => r.ref.startsWith(prefix)).map((r) => ({ ref: r.ref, object: { sha: r.sha, type: r.type } })));
  }
  m = /^GET \/repositories\/(\d+)$/.exec(route);
  if (m) {
    const repo = installation.repos.find((r) => r.id === Number(m![1]));
    return repo === undefined ? json(404, { message: 'Not Found' }) : json(200, repoJson(repo, true));
  }
  return json(404, { message: 'Not Found' });
}

async function fault(f: Fault): Promise<Response> {
  if (f === 'hang') {
    await new Promise((r) => setTimeout(r, 3_000));
    return json(200, {});
  }
  if (f === 'bad-json') return new Response('{"not json', { status: 200, headers: { 'content-type': 'application/json' } });
  return new Response(f.body ?? '{"message":"fault"}', { status: f.status, headers: { 'content-type': 'application/json', ...f.headers } });
}

function seed(): void {
  gh.installations.clear();
  gh.tokens.clear();
  gh.faults.clear();
  gh.faultOnce.clear();
  gh.jwtIssuers.length = 0;
  gh.requests.length = 0;
  gh.refs.clear();
  gh.refs.set(5001, [
    { ref: 'refs/heads/orchestrator', sha: 'a'.repeat(40), type: 'commit' },
    { ref: 'refs/heads/orchestrator-old', sha: 'b'.repeat(40), type: 'commit' },
    { ref: 'refs/heads/tagged', sha: 'c'.repeat(40), type: 'tag' },
  ]);
  gh.installations.set(11, {
    permissions: { metadata: 'read', contents: 'write' },
    repos: [
      { id: 5001, owner: 'acme', name: 'plans', private: true },
      { id: 5003, owner: 'other', name: 'plans', private: false, fork: true, parent: 5001 },
    ],
  });
  // An installation with three pages of repositories; the one sought is on the last.
  gh.installations.set(12, {
    permissions: { metadata: 'read', contents: 'read' },
    repos: Array.from({ length: 230 }, (_, i) => ({ id: 9000 + i, owner: 'bulk', name: `r${i}`, private: true })),
  });
}

const connector = (extra: Partial<ConstructorParameters<typeof GitHubAppConnector>[0]> = {}) =>
  new GitHubAppConnector({ appId: APP_ID, privateKeyPem: PEM, apiBase: base, timeoutMs: 400, ...extra });

beforeAll(() => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handle });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

beforeEach(seed);

describe('the GitHub App REST connector', () => {
  it('resolves owner/name to the stable repository ID through a verified App JWT and an installation token', async () => {
    const evidence = await connector().resolve(parseRepositorySelector('ACME/plans'));
    expect(evidence).toEqual({
      kind: 'granted',
      repository: { repositoryId: '5001', owner: 'acme', name: 'plans', private: true, fork: false, parentRepositoryId: null },
      grant: { installationId: '11', metadata: 'read', contents: 'write' },
    });
    expect(gh.jwtIssuers.length).toBeGreaterThan(0);
    expect(gh.jwtIssuers.every((iss) => iss === APP_ID)).toBe(true);
    expect(JSON.stringify(evidence)).not.toMatch(/ghs_/);
  });

  it('names a fork’s parent as provenance; the fork keeps its own ID', async () => {
    const evidence = await connector().resolve({ owner: 'other', name: 'plans' });
    expect(evidence).toMatchObject({ kind: 'granted', repository: { repositoryId: '5003', fork: true, parentRepositoryId: '5001' } });
  });

  it('reads every page before deciding', async () => {
    const evidence = await connector().check('9229', '12');
    expect(evidence).toMatchObject({ kind: 'granted', repository: { repositoryId: '9229', name: 'r229' }, grant: { installationId: '12', contents: 'read' } });
    expect(gh.requests.filter((r) => r.startsWith('GET /installation/repositories'))).toEqual([
      'GET /installation/repositories?per_page=100&page=1',
      'GET /installation/repositories?per_page=100&page=2',
      'GET /installation/repositories?per_page=100&page=3',
    ]);
  });

  it('finds a transferred repository under the installation that grants it now', async () => {
    const moved = gh.installations.get(11)!.repos.shift()!;
    gh.installations.set(13, { permissions: { metadata: 'read', contents: 'write' }, repos: [{ ...moved, owner: 'acme-labs' }] });
    const evidence = await connector().check('5001', '11');
    expect(evidence).toMatchObject({ kind: 'granted', repository: { repositoryId: '5001', owner: 'acme-labs' }, grant: { installationId: '13' } });
  });

  it('says not-granted only after a complete, successful enumeration', async () => {
    gh.installations.get(11)!.repos.shift();
    expect(await connector().check('5001', '11')).toEqual({ kind: 'not-granted', reason: 'not-selected', repositoryId: '5001' });
    gh.installations.delete(11);
    expect(await connector().check('5001', '11')).toEqual({ kind: 'not-granted', reason: 'not-installed', repositoryId: '5001' });
  });

  const failures: Array<[string, string, Fault, string]> = [
    ['rate limit (429) on the repository list', 'GET /installation/repositories', { status: 429 }, 'rate-limited'],
    ['secondary rate limit (403 + remaining 0)', 'GET /installation/repositories', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }, 'rate-limited'],
    ['provider 5xx', 'GET /installation/repositories', { status: 502 }, 'provider-error'],
    ['a bare 403', 'GET /installation/repositories', { status: 403 }, 'indeterminate'],
    ['a bare 404 on the list', 'GET /installation/repositories', { status: 404 }, 'indeterminate'],
    ['a malformed answer', 'GET /installation/repositories', 'bad-json', 'indeterminate'],
    ['a timeout', 'GET /installation/repositories', 'hang', 'timeout'],
    ['the App JWT rejected (401) minting a token', 'POST /app/installations', { status: 401 }, 'token-unavailable'],
    ['5xx minting a token', 'POST /app/installations', { status: 503 }, 'provider-error'],
    ['5xx listing installations', 'GET /app/installations', { status: 500 }, 'provider-error'],
  ];
  for (const [name, prefix, f, reason] of failures) {
    it(`${name} is degraded, never a negative grant`, async () => {
      // The repository is genuinely absent, so a manufactured negative would show here.
      gh.installations.get(11)!.repos.shift();
      gh.faults.set(prefix, f);
      expect(await connector().check('5001', '11')).toEqual({ kind: 'degraded', reason });
    });
  }

  it('a failure on a later page of the installation list is degraded, not not-granted', async () => {
    for (let id = 100; id < 205; id += 1) gh.installations.set(id, { permissions: { metadata: 'read' }, repos: [] });
    gh.installations.get(11)!.repos.shift();
    gh.faults.set('GET /app/installations?per_page=100&page=2', { status: 500 });
    expect(await connector().check('5001', '11')).toEqual({ kind: 'degraded', reason: 'provider-error' });
  });

  it('transport failure is degraded', async () => {
    const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
    const port = closed.port;
    closed.stop(true);
    expect(await connector({ apiBase: `http://127.0.0.1:${port}` }).check('5001', '11')).toEqual({ kind: 'degraded', reason: 'transport' });
  });

  it('refreshes an expired installation token once, then answers', async () => {
    const c = connector();
    expect((await c.check('5001', '11')).kind).toBe('granted');
    const minted = gh.requests.filter((r) => r.startsWith('POST /app/installations/11/access_tokens')).length;
    expireIssuedTokens();
    expect((await c.check('5001', '11')).kind).toBe('granted');
    expect(gh.requests.filter((r) => r.startsWith('POST /app/installations/11/access_tokens')).length).toBe(minted + 1);
  });

  it('a 401 that persists after the refresh is degraded', async () => {
    const c = connector();
    await c.check('5001', '11');
    gh.faults.set('GET /installation/repositories', { status: 401 });
    expect(await c.check('5001', '11')).toEqual({ kind: 'degraded', reason: 'token-unavailable' });
  });

  it('reads one live branch ref exactly, by stable repository ID, and calls nothing else evidence', async () => {
    const c = connector();
    expect(await c.graphRef('5001', '11', 'refs/heads/orchestrator')).toEqual({ kind: 'present', revision: 'a'.repeat(40) });
    expect(gh.requests).toContain('GET /repositories/5001/git/matching-refs/heads/orchestrator');
    // A prefix match is not the ref; an empty list is a decided absence.
    expect(await c.graphRef('5001', '11', 'refs/heads/orch')).toEqual({ kind: 'absent' });
    expect(await c.graphRef('5001', '11', 'refs/heads/none')).toEqual({ kind: 'absent' });
    // Anything but a complete answer naming a commit is degraded, never absent.
    expect(await c.graphRef('5001', '11', 'refs/heads/tagged')).toEqual({ kind: 'degraded', reason: 'indeterminate' });
    expect(await c.graphRef('5002', '11', 'refs/heads/orchestrator')).toEqual({ kind: 'degraded', reason: 'indeterminate' });
    gh.faults.set('GET /repositories/5001/git', { status: 503 });
    expect(await c.graphRef('5001', '11', 'refs/heads/orchestrator')).toEqual({ kind: 'degraded', reason: 'provider-error' });
    gh.faults.set('GET /repositories/5001/git', { status: 409, body: '{"message":"Git Repository is empty."}' });
    expect(await c.graphRef('5001', '11', 'refs/heads/orchestrator')).toEqual({ kind: 'degraded', reason: 'indeterminate' });
    gh.faults.set('GET /repositories/5001/git', 'bad-json');
    expect(await c.graphRef('5001', '11', 'refs/heads/orchestrator')).toEqual({ kind: 'degraded', reason: 'indeterminate' });
    expect(await c.graphRef('5001', '99', 'refs/heads/orchestrator')).toEqual({ kind: 'degraded', reason: 'token-unavailable' });
    for (const ref of ['refs/tags/v1', 'orchestrator', 'refs/heads/../x', 'refs/heads/a b']) {
      await expect(c.graphRef('5001', '11', ref), ref).rejects.toMatchObject({ code: 'ORK_VALIDATION' });
    }
  });

  it('accepts only owner/name or a numeric repository ID as a selector', () => {
    expect(parseRepositorySelector('5001')).toEqual({ repositoryId: '5001' });
    expect(parseRepositorySelector('acme/plans')).toEqual({ owner: 'acme', name: 'plans' });
    for (const bad of ['https://github.com/acme/plans', 'git@github.com:acme/plans', '../x', 'acme/plans/extra', 'acme/..', '0123', '', '/plans', 'acme/']) {
      expect(() => parseRepositorySelector(bad), bad).toThrow(expect.objectContaining({ code: 'ORK_VALIDATION' }));
    }
  });
});

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };

describe.skipIf(!READY)('the REST connector driving a real registry', () => {
  let box: string;
  let service: ApiService | null = null;
  beforeAll(async () => {
    box = await mkdtemp(join(tmpdir(), 'ork-gh-rest-'));
  });
  afterAll(async () => {
    await service?.stop();
    await rm(box, { recursive: true, force: true });
  });

  it('registers, activates, degrades on an outage, then suspends on verified removal and stays suspended when access returns', async () => {
    const roots = { home: join(box, 'home'), hostState: join(box, 'hs') };
    mkdirSync(roots.home, { mode: 0o700 });
    mkdirSync(roots.hostState, { mode: 0o700 });
    initializeManagedService(roots);
    const started = await startApiService({
      ...roots,
      runner: HOST!,
      git: GIT!,
      identity: { name: 'ork-test-service', email: 'service@ork.invalid' },
      github: connector(),
      reconcileIntervalMs: 0,
    });
    service = started.service!;
    const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
    const graphId = reg.registration.graphId;
    expect(reg.registration).toMatchObject({ repositoryId: '5001', installationId: '11', displayOwner: 'acme', displayName: 'plans' });
    await service.registry.activate(ADMIN, { graph: graphId });

    gh.faults.set('GET /installation/repositories', { status: 503 });
    expect(await service.registry.reconcile()).toEqual([{ graphId, evidence: 'degraded', reason: 'provider-error', changed: ['health'] }]);
    expect(service.directory.availability(graphId)).toEqual({ available: true });
    gh.faults.clear();

    const repo = gh.installations.get(11)!.repos.shift()!;
    expect(await service.registry.reconcile()).toEqual([{ graphId, evidence: 'not-granted', reason: 'not-selected', changed: ['suspended'] }]);
    gh.installations.get(11)!.repos.unshift(repo);
    expect(await service.registry.reconcile()).toEqual([{ graphId, evidence: 'granted', changed: ['health'] }]);
    expect(service.registry.get(graphId)).toMatchObject({ accessState: 'suspended', verificationHealth: 'healthy' });
    expect((await service.registry.reconnect(ADMIN, { graph: graphId })).accessState).toBe('connected');
    expect(JSON.stringify(service.keys.audit())).not.toMatch(/ghs_/);
  });
});

describe('the App as publication’s credential source (the production PublicationCredentialSource)', () => {
  it('a write grant gives fresh evidence and a short-lived installation token for that repository, as the publication child’s credential', async () => {
    const access = await connector().access('5001', '11');
    expect(access).toMatchObject({ kind: 'granted', owner: 'acme', name: 'plans', credential: { username: 'x-access-token' } });
    const secret = (access as { credential: { secret: string } }).credential.secret;
    expect(secret).toMatch(/^ghs_/);
    expect(gh.tokens.get(secret)).toEqual({ installation: 11, valid: true });
  });

  it('read-only contents is not a grant; an unknown repository is not granted; a provider failure is degraded, never negative', async () => {
    expect(await connector().access('9229', '12')).toEqual({ kind: 'not-granted', reason: 'insufficient-access' });
    expect(await connector().access('7777', '11')).toMatchObject({ kind: 'not-granted' });
    gh.faults.set('GET /installation/repositories', { status: 502 });
    expect(await connector().access('5001', '11')).toEqual({ kind: 'degraded', reason: 'provider-error' });
    gh.faults.clear();
    gh.faults.set('POST /app/installations/11/access_tokens', { status: 503 });
    expect(await connector().access('5001', '11')).toEqual({ kind: 'degraded', reason: 'provider-error' });
  });

  it('follows a transferred repository to its new installation', async () => {
    const moved = gh.installations.get(11)!.repos.find((r) => r.id === 5001)!;
    gh.installations.get(11)!.repos = gh.installations.get(11)!.repos.filter((r) => r.id !== 5001);
    gh.installations.set(13, { permissions: { metadata: 'read', contents: 'write' }, repos: [{ ...moved, owner: 'newco' }] });
    const access = await connector().access('5001', '11');
    expect(access).toMatchObject({ kind: 'granted', owner: 'newco', name: 'plans' });
    expect(gh.tokens.get((access as { credential: { secret: string } }).credential.secret)?.installation).toBe(13);
  });
});
