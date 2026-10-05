import type { Command } from 'commander';
import {
  deviceStateRoot,
  openClientPersistence,
  type DeviceState,
  type GraphRef,
} from '@ork/core/client-persistence';
import { DEVICE_BRIDGE_OPS, answerBridgeRequest } from './deviceBridge.js';
import { orkHome } from './home.js';
import { fail, printJson } from './ui.js';

/**
 * `ork device-state`: this device's application state, read and patched
 * through ClientPersistence directly (`01M44WRCFC`).
 *
 * No daemon is elected, contacted or needed, and no checkout is resolved: the
 * state lives under the Ork home's private `device/` directory and every
 * write is durable before it is reported. A write that did not become durable
 * exits 1 with its `ORK_DEVICE_STATE_*` code and never says "saved".
 *
 * The legacy daemon's SQLite local state is not read, copied or converted
 * here; that one-time conversion belongs to the cutover.
 */

function refLabel(ref: GraphRef): string {
  return `${ref.serviceId}/${ref.graphId}`;
}

function renderState(state: DeviceState): void {
  const out = process.stdout;
  out.write(`revision:  ${state.revision}\n`);
  out.write(`selected:  ${state.selected === null ? '(none)' : refLabel(state.selected)}\n`);
  out.write(`open:      ${state.open.length === 0 ? '(none)' : state.open.map(refLabel).join(', ')}\n`);
  const p = state.preferences;
  out.write(
    `prefs:     terminalWidth=${p.terminalWidth} panelWidth=${p.panelWidth} railMode=${p.railMode} ` +
      `activityOpen=${p.activityOpen} terminalShell=${p.terminalShell}\n`,
  );
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function store() {
  return openClientPersistence(deviceStateRoot(orkHome()));
}

function codeOf(err: unknown): string {
  return (err as { code?: string }).code ?? 'ORK_ERROR';
}

export function registerDeviceState(program: Command): void {
  const device = program
    .command('device-state')
    .description("this device's open graphs, selection and preferences — no service needed");

  device
    .command('show')
    .description('print the stored application state')
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) => {
      const json = !!opts.json;
      let read;
      try {
        read = store().readState();
      } catch (err) {
        fail((err as Error).message, json, codeOf(err));
      }
      if (!read.ok) {
        const hint = read.previousAvailable ? ' — `ork device-state restore-previous` reinstates the last valid copy' : '';
        fail(`${read.reason}${hint}`, json, read.code);
      }
      if (json) printJson({ state: read.state, stored: read.stored });
      else renderState(read.state);
    });

  device
    .command('patch [patch]')
    .description('patch open graphs, selection and named preferences, as one JSON object')
    .option('--stdin', 'read the patch from stdin')
    .option('--json', 'machine-readable output')
    .action(async (text: string | undefined, opts: { stdin?: boolean; json?: boolean }) => {
      const json = !!opts.json;
      if ((text === undefined) === !opts.stdin) {
        fail('give the patch as one argument or with --stdin, not both or neither', json, 'ORK_BAD_REQUEST');
      }
      let patch: unknown;
      try {
        patch = JSON.parse(text ?? (await readStdin()));
      } catch {
        fail('the patch is not JSON', json, 'ORK_BAD_REQUEST');
      }
      let state: DeviceState;
      try {
        state = store().patchState(patch);
      } catch (err) {
        fail((err as Error).message, json, codeOf(err));
      }
      if (json) printJson({ saved: true, state });
      else process.stdout.write(`saved on this device (revision ${state.revision})\n`);
    });

  device
    .command('restore-previous')
    .description('set the current state document aside and reinstate the last valid one')
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) => {
      const json = !!opts.json;
      let state: DeviceState;
      try {
        state = store().restorePreviousState();
      } catch (err) {
        fail((err as Error).message, json, codeOf(err));
      }
      if (json) printJson({ restored: true, state });
      else process.stdout.write(`restored the previous state document (revision ${state.revision})\n`);
    });

  device
    .command('bridge')
    .description(
      `answer one native-bridge request from stdin as one JSON line (ops: ${DEVICE_BRIDGE_OPS.join(', ')})`,
    )
    .action(async () => {
      const answer = answerBridgeRequest(store(), await readStdin());
      process.stdout.write(`${JSON.stringify(answer)}\n`);
      if (!answer.ok) process.exitCode = 1;
    });
}
