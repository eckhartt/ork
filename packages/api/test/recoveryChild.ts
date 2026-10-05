/**
 * The crash child for `recovery.test.ts`: starts the real API service on a
 * disposable home, runs one write through GraphService, and SIGKILLs itself
 * at exactly one named boundary of that write — never on a timer.
 *
 * Usage: `bun recoveryChild.ts <config.json>`. Prints `KILL <point>` just
 * before the kill, `ANSWER <receipt>` if the write answered, `REFUSED <code>`
 * if it was refused, and `NOT-STARTED <diagnosis>` if start refused.
 */
import { readFileSync } from 'node:fs';
import type { OperationName } from '@ork/core/remote';
import { startApiService } from '../src/index.js';

export type KillPoint =
  | 'gate:queued'
  | 'gate:checked'
  | 'gate:transitioned'
  | 'before-git-commit'
  | 'after-store-outcome'
  | 'finalize:before-sqlite-commit'
  | 'finalize:after-sqlite-commit'
  | 'after-finalization';

export interface ChildConfig {
  home: string;
  hostState: string;
  runner: string;
  git: string;
  identity: { name: string; email: string };
  token: string;
  graphId: string;
  operation: OperationName;
  args: Record<string, unknown>;
  point: KillPoint;
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as ChildConfig;

function at(point: KillPoint): void {
  if (config.point !== point) return;
  process.stdout.write(`KILL ${point}\n`);
  process.kill(process.pid, 'SIGKILL');
}

// The finalization faults apply to every protected transaction; they are armed only once the store has answered.
let finalizing = false;

const { service, diagnosis } = await startApiService({
  home: config.home,
  hostState: config.hostState,
  runner: config.runner,
  git: config.git,
  identity: config.identity,
  reconcileIntervalMs: 0,
  gateHooks: {
    at: (event) => {
      if (event.kind === 'commit') at(`gate:${event.point}` as KillPoint);
    },
  },
  authorityFaults: {
    beforeMutation: () => at('before-git-commit'),
    outcome: (_id, outcome) => {
      if (outcome.outcome === 'committed' || outcome.outcome === 'noop') {
        at('after-store-outcome');
        finalizing = true;
      }
      return outcome;
    },
  },
  faults: {
    beforeCommit: () => {
      if (finalizing) at('finalize:before-sqlite-commit');
    },
    afterCommit: () => {
      if (finalizing) at('finalize:after-sqlite-commit');
    },
  },
});
if (service === null) {
  process.stdout.write(`NOT-STARTED ${JSON.stringify(diagnosis)}\n`);
  process.exit(3);
}
const principal = service.keys.authenticate(config.token);
try {
  const answer = await service.graphs.invoke(principal, config.graphId, config.operation, config.args);
  process.stdout.write(`ANSWER ${JSON.stringify(answer.receipt)}\n`);
  at('after-finalization');
} catch (err) {
  process.stdout.write(`REFUSED ${(err as { code?: string }).code}\n`);
}
await service.stop();
process.exit(0);
