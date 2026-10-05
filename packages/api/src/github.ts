import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { OrkError } from '@ork/core/types';
import type { PublicationAccess, PublicationCredentialSource } from './publication.js';

/**
 * The GitHub connector: stable repository identity and App access evidence
 * (specification `01M44SZ5ZZ` §2; rulings `01M439ZQ89`, `01M42P65JP`).
 *
 * The connector answers one question — does the GitHub App currently grant
 * this stable repository, with what access, under which installation — as
 * one of three kinds of evidence, and the registry acts on the kind:
 *
 * - **granted** — a successful, authenticated, complete answer naming the
 *   repository by its stable numeric ID. Positive evidence: the only kind
 *   registration and reconnect may proceed on, and the only kind that clears
 *   degraded health on an already connected graph. It never clears a
 *   confirmed suspension.
 * - **not-granted** — *authoritative* negative evidence: a successful
 *   authenticated enumeration of every installation and its repositories
 *   that does not contain the repository, or a grant lacking the required
 *   access. Only this (or a verified removal) suspends a connected graph.
 * - **degraded** — anything else: a timeout, DNS/TLS or transport failure, a
 *   rate limit, a provider 5xx, an installation token that cannot be minted
 *   or refreshed, a bare 401/403/404, a malformed answer. It never suspends
 *   and never registers; it marks verification health degraded and keeps the
 *   last confirmed access.
 *
 * A failed or partial list request is never turned into a negative grant.
 *
 * App access alone enrolls nothing: the connector only answers questions.
 * Registration is an explicit administrator operation (`registry.ts`).
 *
 * The App's private key is read by the caller from its owner-protected
 * location and handed only to this connector; installation tokens live in
 * memory, are never logged, persisted or exported, and are refreshed before
 * expiry or once after a 401.
 */

/** A repository as GitHub identifies it. Owner and name are display metadata; the ID is the identity. */
export interface GitHubRepository {
  /** GitHub's stable numeric repository ID, as a decimal string. */
  repositoryId: string;
  owner: string;
  name: string;
  private: boolean;
  fork: boolean;
  /** For a fork, the repository it was forked from (provenance only: a fork is its own repository). */
  parentRepositoryId: string | null;
}

/** What the App's installation grants on that repository. */
export interface RepositoryGrant {
  installationId: string;
  metadata: 'read' | 'none';
  contents: 'write' | 'read' | 'none';
}

export type DegradedReason = 'timeout' | 'transport' | 'rate-limited' | 'provider-error' | 'token-unavailable' | 'indeterminate';
export type NotGrantedReason = 'not-installed' | 'not-selected' | 'insufficient-access';

export type AccessEvidence =
  | { kind: 'granted'; repository: GitHubRepository; grant: RepositoryGrant }
  | { kind: 'not-granted'; reason: NotGrantedReason; repositoryId: string | null }
  | { kind: 'degraded'; reason: DegradedReason };

/** How an administrator names a repository: by stable ID, or by its current owner/name. */
export type RepositorySelector = { repositoryId: string } | { owner: string; name: string };

export interface GitHubConnector {
  /** Resolve a selector to evidence. Registration requires `granted`. */
  resolve(selector: RepositorySelector): Promise<AccessEvidence>;
  /**
   * Check a stable repository's current access, wherever the App grants it
   * now: the known installation first, then every installation (a transfer
   * may move it to another). Never assumes the old installation survived.
   */
  check(repositoryId: string, knownInstallationId?: string): Promise<AccessEvidence>;
  /**
   * Read one branch ref of a stable repository live, as the provider has it
   * now — the initial history import's check that GitHub holds nothing the
   * captured history lacks (specification `01M44SZ5ZZ` §10). Only a
   * successful, complete answer is evidence: `absent` or `present`; anything
   * else is `degraded`, and an import refuses on it. A connector without
   * this method cannot support a history import.
   */
  graphRef?(repositoryId: string, installationId: string, ref: string): Promise<RefEvidence>;
}

/** What the provider holds at one branch ref right now. */
export type RefEvidence =
  | { kind: 'absent' }
  | { kind: 'present'; revision: string }
  | { kind: 'degraded'; reason: DegradedReason };

/** A branch ref a graph-ref read may name. */
export const BRANCH_REF_RE = /^refs\/heads\/(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)))[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}(?<![./])$/;

export const REPOSITORY_ID_RE = /^[1-9][0-9]{0,19}$/;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** `owner/name`, or a stable repository ID as decimal digits. Nothing else: no URL, no path. */
export function parseRepositorySelector(value: unknown): RepositorySelector {
  if (typeof value === 'string' && REPOSITORY_ID_RE.test(value)) return { repositoryId: value };
  if (typeof value === 'string') {
    const slash = value.indexOf('/');
    const owner = value.slice(0, slash);
    const name = value.slice(slash + 1);
    if (slash > 0 && OWNER_RE.test(owner) && NAME_RE.test(name) && name !== '.' && name !== '..') return { owner, name };
  }
  throw new OrkError('name a GitHub repository as owner/name or by its numeric repository ID', 'ORK_VALIDATION');
}

export const describeSelector = (s: RepositorySelector): string =>
  'repositoryId' in s ? `repository ${s.repositoryId}` : `${s.owner}/${s.name}`;

// ── the GitHub App REST connector ─────────────────────────────────────────

export interface GitHubAppConnectorOptions {
  /** The App's numeric ID. */
  appId: string;
  /** The App's private key (PEM), read by the caller from its owner-protected location. */
  privateKeyPem: string;
  /** The REST API base. Default `https://api.github.com`. */
  apiBase?: string;
  /** Per-request timeout. Default 10 s. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

const PAGE = 100;
/** Refresh an installation token this long before GitHub's stated expiry. */
const TOKEN_MARGIN_MS = 5 * 60_000;

class Degraded extends Error {
  constructor(readonly reason: DegradedReason) {
    super(reason);
  }
}

interface Token {
  token: string;
  expiresAt: number;
  metadata: RepositoryGrant['metadata'];
  contents: RepositoryGrant['contents'];
}

type Fetched = { status: number; headers: Headers; body: unknown };

const asPermission = <T extends string>(value: unknown, allowed: readonly T[]): T | 'none' =>
  allowed.includes(value as T) ? (value as T) : 'none';

/** Why a non-success answer is not evidence. A bare 401/403/404 is never a negative grant. */
function classify(response: Fetched): DegradedReason {
  if (response.status === 429) return 'rate-limited';
  if (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))) {
    return 'rate-limited';
  }
  if (response.status >= 500) return 'provider-error';
  if (response.status === 401) return 'token-unavailable';
  return 'indeterminate';
}

interface RepoJson {
  id?: unknown;
  name?: unknown;
  owner?: { login?: unknown };
  private?: unknown;
  fork?: unknown;
  parent?: { id?: unknown };
}

function toRepository(json: RepoJson): GitHubRepository | null {
  const id = typeof json.id === 'number' && Number.isSafeInteger(json.id) && json.id > 0 ? String(json.id) : null;
  const owner = json.owner?.login;
  if (id === null || typeof json.name !== 'string' || typeof owner !== 'string') return null;
  const parent = json.parent?.id;
  return {
    repositoryId: id,
    owner,
    name: json.name,
    private: json.private === true,
    fork: json.fork === true,
    parentRepositoryId: typeof parent === 'number' && Number.isSafeInteger(parent) ? String(parent) : null,
  };
}

/**
 * The connector over GitHub's REST API, authenticating as the App (an RS256
 * JWT) and as each installation (a short-lived installation token).
 */
export class GitHubAppConnector implements GitHubConnector, PublicationCredentialSource {
  private readonly key: KeyObject;
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly tokens = new Map<string, Token>();

  constructor(private readonly options: GitHubAppConnectorOptions) {
    if (!REPOSITORY_ID_RE.test(options.appId)) throw new OrkError('the GitHub App ID must be numeric', 'ORK_VALIDATION');
    this.key = createPrivateKey(options.privateKeyPem);
    this.apiBase = (options.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** An App JWT: issued a minute back for clock skew, valid nine minutes. */
  private appJwt(): string {
    const at = Math.floor(this.now() / 1000);
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: at - 60, exp: at + 540, iss: this.options.appId })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.key).toString('base64url');
    return `${unsigned}.${signature}`;
  }

  private async request(method: 'GET' | 'POST', path: string, bearer: string): Promise<Fetched> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBase}${path}`, {
        method,
        redirect: 'follow',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${bearer}`,
          'user-agent': 'ork-api',
          'x-github-api-version': '2022-11-28',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = (err as Error).name;
      throw new Degraded(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'transport');
    }
    let body: unknown = null;
    try {
      const text = await response.text();
      body = text === '' ? null : JSON.parse(text);
    } catch (err) {
      const name = (err as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new Degraded('timeout');
      if (response.ok) throw new Degraded('indeterminate');
    }
    return { status: response.status, headers: response.headers, body };
  }

  /** An installation token, cached until shortly before expiry. `null`: GitHub has no such installation (a 404 to the App). */
  private async installationToken(installationId: string, refresh = false): Promise<Token | null> {
    const cached = this.tokens.get(installationId);
    if (!refresh && cached !== undefined && cached.expiresAt - TOKEN_MARGIN_MS > this.now()) return cached;
    this.tokens.delete(installationId);
    const response = await this.request('POST', `/app/installations/${installationId}/access_tokens`, this.appJwt());
    if (response.status === 404) return null;
    if (response.status !== 201 && response.status !== 200) throw new Degraded(classify(response));
    const body = response.body as { token?: unknown; expires_at?: unknown; permissions?: Record<string, unknown> } | null;
    const expiresAt = typeof body?.expires_at === 'string' ? Date.parse(body.expires_at) : Number.NaN;
    if (typeof body?.token !== 'string' || !Number.isFinite(expiresAt)) throw new Degraded('indeterminate');
    const token: Token = {
      token: body.token,
      expiresAt,
      metadata: asPermission(body.permissions?.metadata, ['read'] as const),
      contents: asPermission(body.permissions?.contents, ['write', 'read'] as const),
    };
    this.tokens.set(installationId, token);
    return token;
  }

  /** A GET with an installation token; one refresh after a 401 (an expired token), then degraded. */
  private async asInstallation(installationId: string, path: string): Promise<{ fetched: Fetched; token: Token } | null> {
    let token = await this.installationToken(installationId);
    if (token === null) return null;
    let fetched = await this.request('GET', path, token.token);
    if (fetched.status === 401) {
      token = await this.installationToken(installationId, true);
      if (token === null) return null;
      fetched = await this.request('GET', path, token.token);
    }
    return { fetched, token };
  }

  /** Every repository an installation grants: all pages, or degraded. `null`: no such installation. */
  private async installationRepositories(installationId: string): Promise<{ repositories: GitHubRepository[]; token: Token } | null> {
    const repositories: GitHubRepository[] = [];
    let token: Token | null = null;
    for (let page = 1; page <= 1000; page += 1) {
      const answer = await this.asInstallation(installationId, `/installation/repositories?per_page=${PAGE}&page=${page}`);
      if (answer === null) return null;
      token = answer.token;
      if (answer.fetched.status !== 200) throw new Degraded(classify(answer.fetched));
      const body = answer.fetched.body as { total_count?: unknown; repositories?: unknown } | null;
      if (!Array.isArray(body?.repositories) || typeof body.total_count !== 'number') throw new Degraded('indeterminate');
      for (const raw of body.repositories) {
        const repository = toRepository(raw as RepoJson);
        if (repository === null) throw new Degraded('indeterminate');
        repositories.push(repository);
      }
      if (body.repositories.length < PAGE || repositories.length >= body.total_count) return { repositories, token };
    }
    throw new Degraded('indeterminate');
  }

  /** Every installation of the App: all pages, or degraded. */
  private async installations(): Promise<string[]> {
    const ids: string[] = [];
    for (let page = 1; page <= 1000; page += 1) {
      const response = await this.request('GET', `/app/installations?per_page=${PAGE}&page=${page}`, this.appJwt());
      if (response.status !== 200 || !Array.isArray(response.body)) {
        throw new Degraded(response.status === 200 ? 'indeterminate' : classify(response));
      }
      for (const raw of response.body as Array<{ id?: unknown }>) {
        if (typeof raw?.id !== 'number' || !Number.isSafeInteger(raw.id)) throw new Degraded('indeterminate');
        ids.push(String(raw.id));
      }
      if (response.body.length < PAGE) return ids;
    }
    throw new Degraded('indeterminate');
  }

  /** The full repository record, for a fork's parent. */
  private async withParent(repository: GitHubRepository, installationId: string): Promise<GitHubRepository> {
    if (!repository.fork) return repository;
    const answer = await this.asInstallation(installationId, `/repositories/${repository.repositoryId}`);
    if (answer === null || answer.fetched.status !== 200) throw new Degraded(answer === null ? 'indeterminate' : classify(answer.fetched));
    const full = toRepository(answer.fetched.body as RepoJson);
    if (full === null || full.repositoryId !== repository.repositoryId) throw new Degraded('indeterminate');
    return { ...repository, parentRepositoryId: full.parentRepositoryId };
  }

  private granted(repository: GitHubRepository, installationId: string, token: Token): AccessEvidence {
    return { kind: 'granted', repository, grant: { installationId, metadata: token.metadata, contents: token.contents } };
  }

  /** Look for the repository in one installation. `undefined`: not there, or no such installation. */
  private async findIn(
    installationId: string,
    match: (r: GitHubRepository) => boolean,
  ): Promise<{ repository: GitHubRepository; token: Token } | undefined> {
    const listed = await this.installationRepositories(installationId);
    if (listed === null) return undefined;
    const repository = listed.repositories.find(match);
    return repository === undefined ? undefined : { repository, token: listed.token };
  }

  private async locate(match: (r: GitHubRepository) => boolean, knownInstallationId?: string): Promise<AccessEvidence> {
    if (knownInstallationId !== undefined) {
      const found = await this.findIn(knownInstallationId, match);
      if (found !== undefined) {
        return this.granted(await this.withParent(found.repository, knownInstallationId), knownInstallationId, found.token);
      }
    }
    // Not under the known installation (or none known): a complete, successful
    // enumeration of every installation decides.
    const all = await this.installations();
    for (const installationId of all) {
      if (installationId === knownInstallationId) continue;
      const found = await this.findIn(installationId, match);
      if (found !== undefined) return this.granted(await this.withParent(found.repository, installationId), installationId, found.token);
    }
    const reason: NotGrantedReason =
      knownInstallationId !== undefined && !all.includes(knownInstallationId) ? 'not-installed' : all.length === 0 ? 'not-installed' : 'not-selected';
    return { kind: 'not-granted', reason, repositoryId: null };
  }

  async check(repositoryId: string, knownInstallationId?: string): Promise<AccessEvidence> {
    if (!REPOSITORY_ID_RE.test(repositoryId)) throw new OrkError('not a repository ID', 'ORK_VALIDATION');
    try {
      const evidence = await this.locate((r) => r.repositoryId === repositoryId, knownInstallationId);
      return evidence.kind === 'not-granted' ? { ...evidence, repositoryId } : evidence;
    } catch (err) {
      if (err instanceof Degraded) return { kind: 'degraded', reason: err.reason };
      throw err;
    }
  }

  /**
   * Publication's credentials (`PublicationCredentialSource`): fresh evidence
   * for the stable repository, then a short-lived installation token for it,
   * handed to one publication child through its environment and nowhere
   * else. Only contents write access is a grant; degraded evidence stays
   * degraded and a negative answer is never manufactured from a failure.
   */
  async access(repositoryId: string, installationId: string): Promise<PublicationAccess> {
    const evidence = await this.check(repositoryId, installationId);
    if (evidence.kind === 'degraded') return { kind: 'degraded', reason: evidence.reason };
    if (evidence.kind === 'not-granted') return { kind: 'not-granted', reason: evidence.reason };
    if (evidence.grant.contents !== 'write') return { kind: 'not-granted', reason: 'insufficient-access' };
    let token: Token | null;
    try {
      token = await this.installationToken(evidence.grant.installationId);
    } catch (err) {
      if (err instanceof Degraded) return { kind: 'degraded', reason: err.reason };
      throw err;
    }
    if (token === null) return { kind: 'degraded', reason: 'token-unavailable' };
    return {
      kind: 'granted',
      owner: evidence.repository.owner,
      name: evidence.repository.name,
      credential: { username: 'x-access-token', secret: token.token },
      private: evidence.repository.private,
    };
  }

  /**
   * `GET /repositories/{id}/git/matching-refs/{ref}` as the installation: by
   * stable ID, so a rename cannot point it elsewhere. A complete 200 list
   * decides — the exact ref present (a commit ID) or absent, never inferred
   * from a prefix match. A 404, 409 (an empty repository), any other status,
   * a malformed list or a non-commit target is degraded.
   */
  async graphRef(repositoryId: string, installationId: string, ref: string): Promise<RefEvidence> {
    if (!REPOSITORY_ID_RE.test(repositoryId) || !REPOSITORY_ID_RE.test(installationId) || !BRANCH_REF_RE.test(ref)) {
      throw new OrkError('a graph ref read names a repository ID, an installation ID and a refs/heads/ branch', 'ORK_VALIDATION');
    }
    try {
      const path = `/repositories/${repositoryId}/git/matching-refs/${ref.slice('refs/'.length).split('/').map(encodeURIComponent).join('/')}`;
      const answer = await this.asInstallation(installationId, path);
      if (answer === null) return { kind: 'degraded', reason: 'token-unavailable' };
      if (answer.fetched.status !== 200 || !Array.isArray(answer.fetched.body)) {
        return { kind: 'degraded', reason: answer.fetched.status === 200 ? 'indeterminate' : classify(answer.fetched) };
      }
      const exact = (answer.fetched.body as Array<{ ref?: unknown; object?: { sha?: unknown; type?: unknown } }>).filter((r) => r?.ref === ref);
      if (exact.length === 0) return { kind: 'absent' };
      const sha = exact[0]!.object?.sha;
      if (exact.length !== 1 || exact[0]!.object?.type !== 'commit' || typeof sha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
        return { kind: 'degraded', reason: 'indeterminate' };
      }
      return { kind: 'present', revision: sha };
    } catch (err) {
      if (err instanceof Degraded) return { kind: 'degraded', reason: err.reason };
      throw err;
    }
  }

  async resolve(selector: RepositorySelector): Promise<AccessEvidence> {
    if ('repositoryId' in selector) return this.check(selector.repositoryId);
    const owner = selector.owner.toLowerCase();
    const name = selector.name.toLowerCase();
    try {
      // The App's own lookup of the installation for owner/name (it follows a
      // rename's redirect); then the installation's own list names the stable ID.
      const response = await this.request('GET', `/repos/${encodeURIComponent(selector.owner)}/${encodeURIComponent(selector.name)}/installation`, this.appJwt());
      if (response.status === 404) return { kind: 'not-granted', reason: 'not-installed', repositoryId: null };
      if (response.status !== 200) return { kind: 'degraded', reason: classify(response) };
      const id = (response.body as { id?: unknown } | null)?.id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) return { kind: 'degraded', reason: 'indeterminate' };
      const installationId = String(id);
      const found = await this.findIn(installationId, (r) => r.owner.toLowerCase() === owner && r.name.toLowerCase() === name);
      if (found === undefined) return { kind: 'not-granted', reason: 'not-selected', repositoryId: null };
      return this.granted(await this.withParent(found.repository, installationId), installationId, found.token);
    } catch (err) {
      if (err instanceof Degraded) return { kind: 'degraded', reason: err.reason };
      throw err;
    }
  }
}
