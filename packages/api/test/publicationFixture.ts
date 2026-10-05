import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { initializeManagedService } from '@ork/core/managed-state';
import type {
  ApiService,
  ApiServiceOptions,
  AttemptOutcome,
  IssuedKey,
  PublicationAccess,
  PublicationClock,
  PublicationCredentialSource,
  PublicationHooks,
  PublicationLogRecord,
} from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';
import { ADMIN, GIT, admin, makeRoots, peek, startReady, switched, type Roots, type Switches } from './recoveryFixture.js';

/**
 * The publication tests' harness (ticket `01M44WRHC2`): a registered,
 * activated format-4 graph whose registration configures a graph
 * publication ref, a disposable local bare repository standing in for the
 * GitHub remote (`file` transport under a task-owned root), a fake
 * connector credential source over the fake GitHub App, and a manual clock
 * that only moves when a test moves it. No real remote, App, token or push.
 */

export const REF = 'refs/heads/ork-graph';
export const REPOSITORY_ID = '1001';
const remotesBox = mkdtempSync(join(tmpdir(), 'ork-pub-remotes-'));
afterAll(() => rmSync(remotesBox, { recursive: true, force: true }));

/** A clock that moves only when told; due timers fire in time order. */
export class ManualClock implements PublicationClock {
  t = Date.parse('2026-10-06T00:00:00.000Z');
  private next = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.t;
  }
  setTimer(fn: () => void, ms: number): unknown {
    const id = (this.next += 1);
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimer(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  /** Times timers are armed for, ascending. */
  due(): number[] {
    return [...this.timers.values()].map((t) => t.at).sort((a, b) => a - b);
  }
  /** Move time forward by `ms`, firing every timer that comes due, in order. */
  advance(ms: number): void {
    const until = this.t + ms;
    for (;;) {
      const first = [...this.timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (first === undefined || first[1].at > until) break;
      this.timers.delete(first[0]);
      this.t = first[1].at;
      first[1].fn();
    }
    this.t = until;
  }
}

/** The fake connector: fresh App evidence from the fake GitHub, a fixture-only short-lived credential, and switchable failure. */
export class FakeCredentials implements PublicationCredentialSource {
  /** When set, every answer is indeterminate with this reason (timeout, rate limit, provider outage). */
  degraded: 'timeout' | 'rate-limited' | 'provider-error' | null = null;
  calls = 0;
  readonly secret = `fixture-token-${randomUUID()}`;
  constructor(private readonly gh: FakeGitHub) {}
  async access(repositoryId: string, installationId: string): Promise<PublicationAccess> {
    this.calls += 1;
    if (this.degraded !== null) return { kind: 'degraded', reason: this.degraded };
    const evidence = await this.gh.check(repositoryId, installationId);
    if (evidence.kind === 'granted') {
      return {
        kind: 'granted',
        owner: evidence.repository.owner,
        name: evidence.repository.name,
        credential: { username: 'x-access-token', secret: this.secret },
        private: evidence.repository.private,
      };
    }
    if (evidence.kind === 'not-granted') return { kind: 'not-granted', reason: evidence.reason };
    return { kind: 'degraded', reason: evidence.reason };
  }
}

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync(GIT ?? 'git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();

export interface PubFixture {
  roots: Roots;
  service: ApiService;
  gh: FakeGitHub;
  credentials: FakeCredentials;
  clock: ManualClock;
  hooks: PublicationHooks;
  log: PublicationLogRecord[];
  switches: Switches;
  graphId: string;
  generation: string;
  writer: IssuedKey;
  reader: IssuedKey;
  /** The fixture remotes' root; the graph's remote is `<root>/1001.git`. */
  remoteRoot: string;
  remote: string;
  repo: string;
}

export function newRemoteRoot(): { root: string; remote: string } {
  const root = mkdtempSync(join(remotesBox, 'r'));
  const remote = join(root, `${REPOSITORY_ID}.git`);
  mkdirSync(remote);
  git(remote, 'init', '--quiet', '--bare', '--initial-branch=main');
  return { root, remote };
}

/** Start (or restart) the service with publication over the fixture remote. */
export async function startPublishing(
  f: Pick<PubFixture, 'roots' | 'gh' | 'credentials' | 'clock' | 'hooks' | 'log' | 'remoteRoot'>,
  extra: Partial<ApiServiceOptions> = {},
): Promise<ApiService> {
  return startReady(f.roots, f.gh, {
    publication: {
      transport: { scheme: 'file', root: f.remoteRoot },
      credentials: f.credentials,
      clock: f.clock,
      hooks: f.hooks,
      log: (r) => f.log.push(r),
    },
    ...extra,
  });
}

export async function pubFixture(): Promise<PubFixture> {
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: REPOSITORY_ID, owner: 'acme', name: 'plans', private: true });
  const roots = makeRoots();
  initializeManagedService(roots);
  const { root, remote } = newRemoteRoot();
  const clock = new ManualClock();
  const hooks: PublicationHooks = {};
  const log: PublicationLogRecord[] = [];
  const credentials = new FakeCredentials(gh);
  const { switches, faults, authorityFaults } = switched();
  const base = { roots, gh, credentials, clock, hooks, log, remoteRoot: root };
  const service = await startPublishing(base, { faults, authorityFaults });
  const reg = await service.registry.register(ADMIN, { repository: 'acme/plans', publicationRef: REF });
  const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const writer = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  const reader = (await admin(roots, 'keys.issue', { name: 'reader', tier: 'read' })) as IssuedKey;
  const graphId = reg.registration.graphId;
  return {
    ...base,
    service,
    switches,
    graphId,
    generation: act.generation,
    writer,
    reader,
    remote,
    repo: join(roots.home, 'graphs', graphId, 'repo'),
  };
}

/** The remote ref's commit, or null when absent — read straight from the bare repository. */
export function remoteHead(f: Pick<PubFixture, 'remote'>): string | null {
  try {
    return git(f.remote, 'rev-parse', '--verify', '--quiet', REF);
  } catch {
    return null;
  }
}

export const acceptedOf = (f: Pick<PubFixture, 'service' | 'graphId'>): string =>
  f.service.managed.metadata.read(
    (db) => (db.query('select accepted_head as h from graph_enrollment where graph_id = ?').get(f.graphId) as { h: string }).h,
  );

export interface PublicationRowView {
  target: string | null;
  published: string | null;
  failures: number;
  retryAt: string | null;
  reason: string | null;
  paused: string | null;
}

export function publicationRow(f: Pick<PubFixture, 'roots' | 'graphId'>): PublicationRowView | null {
  return peek(f.roots, (db) => {
    const row = db.query('select * from graph_publication where graph_id = ?').get(f.graphId) as Record<string, unknown> | null;
    if (row === null) return null;
    return {
      target: row.target_revision as string,
      published: (row.published_revision as string | null) ?? null,
      failures: Number(row.failures),
      retryAt: (row.retry_at as string | null) ?? null,
      reason: (row.failure_reason as string | null) ?? null,
      paused: (row.paused_reason as string | null) ?? null,
    };
  });
}

/** One accepted edit through the shared GraphService: a create. */
export async function edit(f: Pick<PubFixture, 'service' | 'graphId' | 'generation' | 'writer'>, title = `plan ${randomUUID().slice(0, 8)}`) {
  const answer = await f.service.graphs.invoke(f.service.keys.authenticate(f.writer.token), f.graphId, 'create', {
    expectGeneration: f.generation,
    operationId: randomUUID(),
    type: 'feature',
    title,
    body: 'drafted while publication runs',
  });
  return answer;
}

export async function sync(f: Pick<PubFixture, 'service' | 'graphId' | 'generation' | 'writer'>, extra: Record<string, unknown> = {}) {
  return f.service.graphs.invoke(f.service.keys.authenticate(f.writer.token), f.graphId, 'sync', {
    expectGeneration: f.generation,
    operationId: randomUUID(),
    ...extra,
  });
}

/** Let any attempt the clock started finish. */
export async function settle(f: Pick<PubFixture, 'service'>): Promise<void> {
  await f.service.publisher.settled();
}

/** Write an external commit to the fixture remote's ref, as someone outside the server would. */
export function externalCommit(f: Pick<PubFixture, 'remote'>, onto: string | null): string {
  const work = mkdtempSync(join(remotesBox, 'ext'));
  git(work, 'init', '--quiet', '--initial-branch=x');
  if (onto !== null) {
    git(work, 'fetch', '--quiet', f.remote, REF);
    git(work, 'reset', '--quiet', '--hard', 'FETCH_HEAD');
  }
  git(work, '-c', 'user.name=outsider', '-c', 'user.email=outsider@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'edited on GitHub');
  const head = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', '--quiet', '--force', f.remote, `HEAD:${REF}`);
  rmSync(work, { recursive: true, force: true });
  return head;
}

export const kinds = (log: PublicationLogRecord[]): string[] => log.map((r) => r.outcome);
export type { AttemptOutcome };
