/**
 * The crash child for `cutoverInterruptions.test.ts`: runs the laptop
 * handover's fence or device-state conversion in a real process and SIGKILLs
 * itself at exactly one named durable boundary — never on a timer. The
 * boundary is the step's own observer (`onBoundary`); nothing about the step
 * depends on it.
 *
 * Usage: `bun cutoverKillChild.ts <config.json>`. Prints `KILL <point>` just
 * before the kill, `DONE <json>` when the step finished, `REFUSED <code>
 * <message>` when it refused.
 */
import { readFileSync } from 'node:fs';
import { deviceStateRoot, openClientPersistence } from '@ork/core/client-persistence';
import { convertDeviceState, fenceSource } from '@ork/core/handover';
import type { GraphAssociation } from '@ork/core/remote';

export interface KillChildConfig {
  mode: 'fence' | 'convert';
  /** The boundary to die at, or null to run to completion. */
  point: string | null;
  home: string;
  checkout: string;
  capture: string;
  authority: { serviceId: string; graphId: string };
  handoverId: string;
  git: string;
  associations?: GraphAssociation[];
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as KillChildConfig;

const at = (point: string): void => {
  if (point !== config.point) return;
  process.stdout.write(`KILL ${point}\n`);
  process.kill(process.pid, 'SIGKILL');
};

try {
  if (config.mode === 'fence') {
    const record = await fenceSource({
      home: config.home,
      checkout: config.checkout,
      capture: config.capture,
      authority: config.authority,
      handoverId: config.handoverId,
      git: config.git,
      onBoundary: at,
    });
    process.stdout.write(`DONE ${JSON.stringify({ fencedHead: record.fencedHead, sourceHead: record.sourceHead })}\n`);
  } else {
    const report = convertDeviceState({
      home: config.home,
      handoverId: config.handoverId,
      store: openClientPersistence(deviceStateRoot(config.home)),
      associations: config.associations ?? [],
      onBoundary: at,
    });
    process.stdout.write(`DONE ${JSON.stringify({ digest: report.digest, drafts: report.drafts, state: report.state })}\n`);
  }
} catch (err) {
  process.stdout.write(`REFUSED ${(err as { code?: string }).code ?? 'unknown'} ${(err as Error).message}\n`);
}
process.exit(0);
