/**
 * The crash child for `cutoverActivation.test.ts`: starts the real API service
 * on a disposable home holding a verified local-history import, runs the
 * cutover's activation through the registry, and SIGKILLs itself at exactly
 * one named point around the activation transaction — never on a timer. The
 * point is reached by wrapping the managed state's `renewGeneration` (the one
 * protected transaction activation commits in) in this test process; the
 * product has no fault hook.
 *
 * Usage: `bun cutoverActivationChild.ts <config.json>`. Prints `KILL <point>`
 * just before the kill, `GENERATION <g>` once the transaction committed,
 * `ANSWER <json>` if activation answered, `REFUSED <code>` if it refused.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import { startApiService } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

export type ActivationKillPoint = 'before-activation' | 'after-activation';

export interface ActivationChildConfig {
  home: string;
  hostState: string;
  runner: string;
  git: string;
  identity: { name: string; email: string };
  github: string;
  graphId: string;
  capture: string;
  fence: unknown;
  point: ActivationKillPoint;
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as ActivationChildConfig;

function at(point: ActivationKillPoint): void {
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

const managed = service.managed;
const renew = managed.renewGeneration.bind(managed);
managed.renewGeneration = (graphId: string, alongside?: (db: Database, generation: string) => void) => {
  at('before-activation');
  const generation = renew(graphId, alongside);
  process.stdout.write(`GENERATION ${generation}\n`);
  at('after-activation');
  return generation;
};

const admin = { uid: process.getuid!(), gid: 0, pid: process.pid, label: 'fixture administrator' };
try {
  const report = await service.registry.activateImported(admin, { graph: config.graphId, capture: config.capture, fence: config.fence });
  process.stdout.write(`ANSWER ${JSON.stringify({ lifecycle: report.registration.lifecycle, generation: report.generation })}\n`);
} catch (err) {
  process.stdout.write(`REFUSED ${(err as { code?: string }).code ?? 'unknown'} ${(err as Error).message}\n`);
}
await service.stop();
process.exit(0);
