/**
 * The crash child for `restore.test.ts`: runs one restore step — stage or
 * activate — against disposable homes and `file` fixture recovery remotes,
 * and SIGKILLs itself at exactly one named boundary of one protected
 * transaction: before its witness is written, or after the witness and
 * before the SQLite commit. Never on a timer.
 *
 * Usage: `bun restoreChild.ts <config.json>`. Prints `KILL <point>` just
 * before the kill, `DONE <report>` if the step finished, and `REFUSED
 * <code> <reason>` if it refused.
 */
import { readFileSync } from 'node:fs';
import { activateRestore, stageRestore, type FormerAuthority } from '../src/index.js';

export type RestoreKillPoint = 'stage-enroll-before-commit' | 'activate-before-witness' | 'activate-before-commit';

export interface RestoreChildConfig {
  step: 'stage' | 'activate';
  home: string;
  hostState: string;
  workspace?: string;
  runner: string;
  git: string;
  identity: { name: string; email: string };
  remoteRoot: string;
  former?: FormerAuthority;
  acceptLoss?: boolean;
  point: RestoreKillPoint;
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as RestoreChildConfig;

function kill(point: RestoreKillPoint): void {
  if (config.point !== point) return;
  process.stdout.write(`KILL ${point}\n`);
  process.kill(process.pid, 'SIGKILL');
}

const runtime = { runner: config.runner, git: config.git, identity: config.identity };
// A fixture-only grant: the file transport names the recovery repository by its stable ID.
const credentials = {
  access: async () => ({ kind: 'granted' as const, owner: 'acme', name: 'fixture', credential: { username: 'x-access-token', secret: 'fixture-child-token' }, private: true }),
};

try {
  if (config.step === 'stage') {
    // The first protected transaction of a stage after its initialization is the first graph's enrollment.
    const report = await stageRestore(
      { ...runtime, transport: { scheme: 'file', root: config.remoteRoot }, credentials },
      { home: config.home, hostState: config.hostState, workspace: config.workspace!, faults: { beforeCommit: () => kill('stage-enroll-before-commit') } },
    );
    process.stdout.write(`DONE ${JSON.stringify(report)}\n`);
  } else {
    // Activation's first protected transaction is the activation itself.
    const report = await activateRestore(runtime, {
      home: config.home,
      hostState: config.hostState,
      ...(config.former === undefined ? {} : { former: config.former }),
      acceptLoss: config.acceptLoss === true,
      faults: { beforeWitness: () => kill('activate-before-witness'), beforeCommit: () => kill('activate-before-commit') },
    });
    process.stdout.write(`DONE ${JSON.stringify(report)}\n`);
  }
  process.exit(0);
} catch (err) {
  process.stdout.write(`REFUSED ${(err as { code?: string }).code ?? 'ERROR'} ${(err as { reason?: string }).reason ?? (err as Error).message}\n`);
  process.exit(2);
}
