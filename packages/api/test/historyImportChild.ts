/**
 * The crash child for `historyImport.test.ts`: starts the real API service on
 * a disposable home with a disposable GitHub, runs one initial history import
 * through the registry, and SIGKILLs itself at exactly one named point of the
 * staging — never on a timer. The points are reached by wrapping the managed
 * state's graph objects in this test process; the product has no fault hook.
 *
 * Usage: `bun historyImportChild.ts <config.json>`. Prints `KILL <point>` just
 * before the kill, `ANSWER <json>` if the import answered, `REFUSED <code>`
 * if it was refused.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { ImportRequest, ManagedGraph } from '@ork/core/supervised';
import type { EnrollImportedGraphOptions, ManagedStateService } from '@ork/core/managed-state';
import { startApiService } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

export type ImportKillPoint =
  | 'after-bundle-copy'
  | 'after-unbundle'
  | 'after-first-ref'
  | 'before-conversion-commit'
  | 'after-conversion-commit'
  | 'after-enrollment'
  | 'during-smoke';

export interface ImportChildConfig {
  home: string;
  hostState: string;
  runner: string;
  git: string;
  identity: { name: string; email: string };
  capture: string;
  /** The disposable bare "GitHub" whose refs the fake App serves live. */
  github: string;
  point: ImportKillPoint;
  /** A new import of this repository, or a resume of this import ID. */
  repository?: string;
  importId?: string;
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as ImportChildConfig;

function at(point: ImportKillPoint): void {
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

/** Wrap one managed graph so each import step can be a kill point. */
function watched(graph: ManagedGraph, smoke: boolean): ManagedGraph {
  let refs = 0;
  return new Proxy(graph, {
    get(target, key, receiver) {
      if (key === 'importHistory') {
        return async (request: ImportRequest) => {
          if (!smoke && request.kind === 'bundle-verify') at('after-bundle-copy');
          const result = await target.importHistory(request);
          if (smoke && request.kind === 'unbundle') at('during-smoke');
          if (!smoke && request.kind === 'unbundle') at('after-unbundle');
          if (!smoke && request.kind === 'create-ref' && (refs += 1) === 1) at('after-first-ref');
          return result;
        };
      }
      if (key === 'seam') {
        const seam = target.seam;
        return {
          ...seam,
          git: async (cwd: string, ...args: string[]) => {
            if (!smoke && args[0] === 'commit') at('before-conversion-commit');
            const result = await seam.git(cwd, ...args);
            if (!smoke && args[0] === 'commit') at('after-conversion-commit');
            return result;
          },
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const managed: ManagedStateService = service.managed;
const enroll = managed.enrollImportedGraph.bind(managed);
managed.enrollImportedGraph = (options: EnrollImportedGraphOptions) =>
  enroll({ ...options, populate: (graph, authority) => options.populate(watched(graph, false), authority) });
const graphOf = managed.graph.bind(managed);
let enrolled = false;
managed.graph = (graphId: string) => {
  if (!enrolled && managed.diagnosis().graphs[graphId] !== undefined) {
    enrolled = true;
    at('after-enrollment');
  }
  return graphOf(graphId);
};
const openDisposable = managed.openDisposableGraph.bind(managed);
managed.openDisposableGraph = async (graphId: string) => watched(await openDisposable(graphId), true);

const admin = { uid: process.getuid!(), gid: 0, pid: process.pid, label: 'fixture administrator' };
try {
  const report = await service.registry.importHistory(admin, {
    capture: config.capture,
    ...(config.repository === undefined ? {} : { repository: config.repository }),
    ...(config.importId === undefined ? {} : { importId: config.importId }),
  });
  process.stdout.write(`ANSWER ${JSON.stringify({ graphId: report.registration.graphId, importId: report.registration.importId })}\n`);
} catch (err) {
  process.stdout.write(`REFUSED ${(err as { code?: string }).code ?? 'unknown'} ${(err as Error).message}\n`);
}
await service.stop();
process.exit(0);
