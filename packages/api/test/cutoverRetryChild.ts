/**
 * The crash child for `cutoverRetry.test.ts`: starts the real API service on
 * a disposable home holding an abandoned local-history import, releases it,
 * then imports the same repository again from a fresh capture — and SIGKILLs
 * itself at exactly one named point, never on a timer:
 *
 * - `inside-release`: inside the release's protected transaction, after its
 *   writes, before the witness and the commit;
 * - `after-release`: the release committed and confirmed, before it answers;
 * - `after-retry-reservation`: the new attempt's reservation committed,
 *   before its staging starts.
 *
 * Each point is found by what the transaction did to the rows, read from the
 * same database — the child wraps the managed metadata's `transact` in this
 * test process; the product has no fault hook.
 *
 * Usage: `bun cutoverRetryChild.ts <config.json>`. Prints `KILL <point>` just
 * before the kill, `RELEASED <json>` and `IMPORTED <json>` for the answers,
 * `REFUSED <code>` if a step refused.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import { startApiService } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

export type RetryKillPoint = 'inside-release' | 'after-release' | 'after-retry-reservation';

export interface RetryChildConfig {
  home: string;
  hostState: string;
  runner: string;
  git: string;
  identity: { name: string; email: string };
  github: string;
  /** The abandoned import's graph. */
  graphId: string;
  /** The fresh capture for the new attempt. */
  capture: string;
  point: RetryKillPoint;
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as RetryChildConfig;

function at(point: RetryKillPoint): void {
  if (config.point !== point) return;
  process.stdout.write(`KILL ${point}\n`);
  process.kill(process.pid, 'SIGKILL');
}

const github = new FakeGitHub()
  .install('7001')
  .grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true })
  .serveRefs('1001', (ref) => {
    try {
      return execFileSync(config.git, ['--git-dir', config.github, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  });
const { service, diagnosis } = await startApiService({
  home: config.home,
  hostState: config.hostState,
  runner: config.runner,
  git: config.git,
  identity: config.identity,
  github,
  reconcileIntervalMs: 0,
});
if (service === null) {
  process.stdout.write(`NOT-STARTED ${JSON.stringify(diagnosis)}\n`);
  process.exit(3);
}

const metadata = service.managed.metadata;
const released = (db: Database): boolean =>
  db.query<{ released_at: string | null }, [string]>('select released_at from graph_registration where graph_id = ?').get(config.graphId)?.released_at != null;
const retried = (db: Database): boolean =>
  (db.query<{ n: number }, []>("select count(*) as n from graph_registration where repository_id = '1001' and released_at is null").get()?.n ?? 0) > 0;
const transact = metadata.transact.bind(metadata);
metadata.transact = <T>(fn: (db: Database) => T): T => {
  const wasReleased = metadata.read(released);
  const wasRetried = metadata.read(retried);
  const result = transact((db) => {
    const out = fn(db);
    if (!wasReleased && released(db)) at('inside-release');
    return out;
  });
  if (!wasReleased && metadata.read(released)) at('after-release');
  if (!wasRetried && metadata.read(retried)) at('after-retry-reservation');
  return result;
};

const admin = { uid: process.getuid!(), gid: 0, pid: process.pid, label: 'fixture administrator' };
try {
  const record = await service.registry.releaseAbandoned(admin, { graph: config.graphId, reason: 'crash rehearsal' });
  process.stdout.write(`RELEASED ${JSON.stringify(record)}\n`);
  const report = await service.registry.importHistory(admin, { repository: 'acme/plans', capture: config.capture });
  process.stdout.write(`IMPORTED ${JSON.stringify({ graphId: report.registration.graphId, importId: report.registration.importId })}\n`);
} catch (err) {
  process.stdout.write(`REFUSED ${(err as { code?: string }).code ?? 'unknown'} ${(err as Error).message}\n`);
}
await service.stop();
process.exit(0);
