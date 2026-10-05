import type { AccessEvidence, DegradedReason, GitHubConnector, GitHubRepository, RefEvidence, RepositorySelector } from '../src/index.js';

/**
 * A disposable GitHub: installations and the repositories each grants, held
 * in memory, answering through the `GitHubConnector` interface exactly as the
 * REST connector's evidence rules do (`github.ts`): complete enumeration
 * decides `not-granted`; `degrade` makes every answer indeterminate evidence.
 * No real account, App, installation or repository is involved.
 */

export interface FakeRepository {
  repositoryId: string;
  owner: string;
  name: string;
  private?: boolean;
  fork?: boolean;
  parentRepositoryId?: string | null;
}

interface FakeInstallation {
  metadata: 'read' | 'none';
  contents: 'write' | 'read' | 'none';
  repositories: Map<string, FakeRepository>;
}

export class FakeGitHub implements GitHubConnector {
  readonly installations = new Map<string, FakeInstallation>();
  /** When set, every call answers degraded with this reason. */
  degraded: DegradedReason | null = null;
  readonly calls: Array<{ kind: 'resolve' | 'check' | 'graphRef'; arg: string }> = [];
  /** Live branch refs per repository: a function reading a disposable bare repository, typically. Unset: graph-ref reads are degraded. */
  readonly refs = new Map<string, (ref: string) => string | null>();
  /** When set, graph-ref reads alone answer degraded with this reason. */
  refsDegraded: DegradedReason | null = null;

  /** Serve this repository's live branch refs from `read` (null: absent). */
  serveRefs(repositoryId: string, read: (ref: string) => string | null): this {
    this.refs.set(repositoryId, read);
    return this;
  }

  install(installationId: string, access: { metadata?: 'read' | 'none'; contents?: 'write' | 'read' | 'none' } = {}): this {
    this.installations.set(installationId, {
      metadata: access.metadata ?? 'read',
      contents: access.contents ?? 'write',
      repositories: new Map(),
    });
    return this;
  }

  grant(installationId: string, repository: FakeRepository): this {
    this.installations.get(installationId)!.repositories.set(repository.repositoryId, { ...repository });
    return this;
  }

  revoke(installationId: string, repositoryId: string): this {
    this.installations.get(installationId)!.repositories.delete(repositoryId);
    return this;
  }

  uninstall(installationId: string): this {
    this.installations.delete(installationId);
    return this;
  }

  /** Rename (same owner) or transfer (new owner, possibly to another installation). */
  move(repositoryId: string, to: { owner?: string; name?: string; installationId?: string }): this {
    for (const [id, installation] of this.installations) {
      const repo = installation.repositories.get(repositoryId);
      if (repo === undefined) continue;
      const moved = { ...repo, owner: to.owner ?? repo.owner, name: to.name ?? repo.name };
      if (to.installationId !== undefined && to.installationId !== id) {
        installation.repositories.delete(repositoryId);
        this.installations.get(to.installationId)!.repositories.set(repositoryId, moved);
      } else {
        installation.repositories.set(repositoryId, moved);
      }
      return this;
    }
    throw new Error(`no repository ${repositoryId}`);
  }

  private find(match: (r: FakeRepository) => boolean, prefer?: string): AccessEvidence {
    const order = [...this.installations.keys()].sort((a, b) => (a === prefer ? -1 : b === prefer ? 1 : 0));
    for (const installationId of order) {
      const installation = this.installations.get(installationId)!;
      const repo = [...installation.repositories.values()].find(match);
      if (repo === undefined) continue;
      const repository: GitHubRepository = {
        repositoryId: repo.repositoryId,
        owner: repo.owner,
        name: repo.name,
        private: repo.private ?? true,
        fork: repo.fork ?? false,
        parentRepositoryId: repo.parentRepositoryId ?? null,
      };
      return { kind: 'granted', repository, grant: { installationId, metadata: installation.metadata, contents: installation.contents } };
    }
    return {
      kind: 'not-granted',
      reason: prefer !== undefined && !this.installations.has(prefer) ? 'not-installed' : 'not-selected',
      repositoryId: null,
    };
  }

  async resolve(selector: RepositorySelector): Promise<AccessEvidence> {
    this.calls.push({ kind: 'resolve', arg: 'repositoryId' in selector ? selector.repositoryId : `${selector.owner}/${selector.name}` });
    if (this.degraded !== null) return { kind: 'degraded', reason: this.degraded };
    if ('repositoryId' in selector) return this.find((r) => r.repositoryId === selector.repositoryId);
    return this.find((r) => r.owner.toLowerCase() === selector.owner.toLowerCase() && r.name.toLowerCase() === selector.name.toLowerCase());
  }

  async graphRef(repositoryId: string, installationId: string, ref: string): Promise<RefEvidence> {
    this.calls.push({ kind: 'graphRef', arg: `${repositoryId} ${ref}` });
    if (this.degraded !== null) return { kind: 'degraded', reason: this.degraded };
    if (this.refsDegraded !== null) return { kind: 'degraded', reason: this.refsDegraded };
    const read = this.refs.get(repositoryId);
    const evidence = this.find((r) => r.repositoryId === repositoryId, installationId);
    if (read === undefined || evidence.kind !== 'granted' || evidence.grant.installationId !== installationId) return { kind: 'degraded', reason: 'indeterminate' };
    const revision = read(ref);
    return revision === null ? { kind: 'absent' } : { kind: 'present', revision };
  }

  async check(repositoryId: string, knownInstallationId?: string): Promise<AccessEvidence> {
    this.calls.push({ kind: 'check', arg: repositoryId });
    if (this.degraded !== null) return { kind: 'degraded', reason: this.degraded };
    const evidence = this.find((r) => r.repositoryId === repositoryId, knownInstallationId);
    return evidence.kind === 'not-granted' ? { ...evidence, repositoryId } : evidence;
  }
}
