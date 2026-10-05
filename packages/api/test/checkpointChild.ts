/**
 * The crash child for `checkpoint.test.ts`: starts the real API service on a
 * disposable home with checkpoints over disposable `file` fixture remotes,
 * runs one checkpoint pass, and SIGKILLs itself at exactly one named
 * boundary of it — never on a timer.
 *
 * Usage: `bun checkpointChild.ts <config.json>`. Prints `KILL <point>` just
 * before the kill, `PASS <report>` if the pass finished, and `NOT-STARTED
 * <diagnosis>` if start refused.
 */
import { readFileSync } from 'node:fs';
import { startApiService, type CheckpointStep } from '../src/index.js';

export type CheckpointKillPoint = 'in-barrier' | 'after-capture' | CheckpointStep | 'completing';

export interface CheckpointChildConfig {
  home: string;
  hostState: string;
  runner: string;
  git: string;
  identity: { name: string; email: string };
  remoteRoot: string;
  point: CheckpointKillPoint;
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as CheckpointChildConfig;

function at(point: CheckpointKillPoint): void {
  if (config.point !== point) return;
  process.stdout.write(`KILL ${point}\n`);
  process.kill(process.pid, 'SIGKILL');
}

const { service, diagnosis } = await startApiService({
  home: config.home,
  hostState: config.hostState,
  runner: config.runner,
  git: config.git,
  identity: config.identity,
  reconcileIntervalMs: 0,
  publication: {
    transport: { scheme: 'file', root: config.remoteRoot },
    // A fixture-only grant: the file transport names the repository by its stable ID.
    credentials: { access: async () => ({ kind: 'granted', owner: 'acme', name: 'fixture', credential: { username: 'x-access-token', secret: 'fixture-child-token' }, private: true }) },
  },
  checkpoints: {
    scanMs: 0,
    hooks: {
      inBarrier: () => at('in-barrier'),
      afterCapture: () => at('after-capture'),
      before: (step) => at(step),
      completing: () => at('completing'),
    },
  },
});
if (service === null) {
  process.stdout.write(`NOT-STARTED ${JSON.stringify(diagnosis)}\n`);
  process.exit(3);
}
// Start already scheduled a pass for the outstanding obligations; join it.
const report = await service.checkpointer.runNow();
process.stdout.write(`PASS ${JSON.stringify(report)}\n`);
await service.stop();
process.exit(0);
