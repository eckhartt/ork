import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * `ork device-state` (`01M44WRCFC`): a real-process restart round trip
 * through ClientPersistence with no Ork daemon anywhere — none running, none
 * elected, and an `ORK_SOCKET` pointing at nothing. Each `ork` below is a
 * separate process, so every read after a write is a restart.
 */

const CLI = join(import.meta.dirname, '..', 'dist', 'main.js');

let box: string;
let home: string;

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-device-cli-'));
  home = join(box, 'home');
});

afterEach(() => {
  try {
    chmodSync(join(home, 'device'), 0o700);
  } catch {
    /* not every case creates it */
  }
  rmSync(box, { recursive: true, force: true });
});

interface Run {
  stdout: string;
  stderr: string;
  code: number;
}

function ork(args: string[], input?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd: box,
        env: {
          ...process.env,
          ORK_HOME: home,
          // Anything that tried to reach a service would find nothing here.
          ORK_SOCKET: join(box, 'no-daemon.sock'),
          ORK_REPO: join(box, 'no-checkout'),
        },
      },
      (err, stdout, stderr) =>
        resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
    );
    if (input !== undefined) child.stdin!.end(input);
  });
}

const A = { serviceId: 'svc-1', graphId: 'G1' };
const B = { serviceId: 'svc-1', graphId: 'G2' };

describe('ork device-state, with no daemon', () => {
  it('survives a restart: patch in one process, read it back in another', async () => {
    const saved = await ork([
      'device-state',
      'patch',
      '--json',
      JSON.stringify({ open: [A, B], selected: B, preferences: { panelWidth: 480, railMode: 'collapsed' } }),
    ]);
    expect(saved.code).toBe(0);
    expect(JSON.parse(saved.stdout)).toMatchObject({ saved: true, state: { revision: 1 } });

    const shown = await ork(['device-state', 'show', '--json']);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toEqual({
      stored: true,
      state: {
        v: 1,
        revision: 1,
        open: [A, B],
        selected: B,
        preferences: {
          terminalWidth: 600,
          panelWidth: 480,
          railMode: 'collapsed',
          activityOpen: false,
          terminalShell: 'plain',
        },
      },
    });

    const human = await ork(['device-state', 'show']);
    expect(human.stdout).toContain('selected:  svc-1/G2');

    // Nothing but the private device directory was created: no service lock,
    // no socket, no daemon log, no legacy SQLite state.
    expect(readdirSync(home)).toEqual(['device']);
  }, 30_000);

  it('keeps the open-selection invariant and reports a refused patch as not saved', async () => {
    await ork(['device-state', 'patch', JSON.stringify({ open: [A, B], selected: B })]);
    const refused = await ork(['device-state', 'patch', '--json', JSON.stringify({ open: [A] })]);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({ error: { code: 'ORK_DEVICE_STATE_BAD_PATCH' } });
    const shown = JSON.parse((await ork(['device-state', 'show', '--json'])).stdout);
    expect(shown.state).toMatchObject({ revision: 1, open: [A, B], selected: B });
  }, 30_000);

  it('never says saved when the write could not be made durable', async () => {
    await ork(['device-state', 'patch', JSON.stringify({ open: [A], selected: A })]);
    chmodSync(join(home, 'device'), 0o500);
    const failed = await ork(['device-state', 'patch', JSON.stringify({ preferences: { panelWidth: 300 } })]);
    expect(failed.code).toBe(1);
    expect(failed.stdout).not.toContain('saved');
    expect(failed.stderr).toContain('nothing was saved');
    chmodSync(join(home, 'device'), 0o700);
    const shown = JSON.parse((await ork(['device-state', 'show', '--json'])).stdout);
    expect(shown.state.preferences.panelWidth).toBe(416);
  }, 30_000);

  it('preserves a document from a newer build rather than resetting it', async () => {
    await ork(['device-state', 'patch', JSON.stringify({ open: [A], selected: A })]);
    const path = join(home, 'device', 'state.json');
    const newer = JSON.stringify({ v: 2, revision: 9, graphs: 'something new' });
    writeFileSync(path, newer);
    const shown = await ork(['device-state', 'show', '--json']);
    expect(JSON.parse(shown.stdout)).toMatchObject({ error: { code: 'ORK_DEVICE_STATE_UNSUPPORTED' } });
    const patched = await ork(['device-state', 'patch', JSON.stringify({ selected: null })]);
    expect(patched.code).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(newer);
  }, 30_000);

  it('lets concurrent CLI writers patch different preferences without clobbering', async () => {
    await ork(['device-state', 'patch', JSON.stringify({ open: [A], selected: A })]);
    const writes = [
      { terminalWidth: 700 },
      { panelWidth: 350 },
      { activityOpen: true },
      { terminalShell: 'tmux' },
    ].map((preferences) => ork(['device-state', 'patch', JSON.stringify({ preferences })]));
    const results = await Promise.all(writes);
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0]);
    const shown = JSON.parse((await ork(['device-state', 'show', '--json'])).stdout);
    expect(shown.state).toMatchObject({
      revision: 5,
      open: [A],
      selected: A,
      preferences: { terminalWidth: 700, panelWidth: 350, activityOpen: true, terminalShell: 'tmux' },
    });
  }, 30_000);

  it('answers the chassis bridge one JSON line per request, allowlisted', async () => {
    const line = async (request: unknown) => {
      const run = await ork(['device-state', 'bridge'], JSON.stringify(request));
      return { code: run.code, answer: JSON.parse(run.stdout.trim().split('\n').pop()!) };
    };
    expect(await line({ op: 'patchState', patch: { open: [A], selected: A } })).toMatchObject({
      code: 0,
      answer: { ok: true, result: { revision: 1, selected: A } },
    });
    expect(await line({ op: 'readState' })).toMatchObject({ code: 0, answer: { ok: true, result: { open: [A] } } });
    expect(await line({ op: 'writeView', ref: A, patch: { presentation: { showArchived: true } } })).toMatchObject({
      code: 0,
      answer: { ok: true, result: { revision: 1 } },
    });
    expect(await line({ op: 'readView', ref: A })).toMatchObject({
      answer: { ok: true, result: { view: { presentation: { showArchived: true } }, refusal: null } },
    });
    for (const bad of [{ op: 'exec', cmd: 'rm' }, { op: 'readState', home: '/elsewhere' }, { op: 'readView' }]) {
      const refused = await line(bad);
      expect(refused.code).toBe(1);
      expect(refused.answer.ok).toBe(false);
    }
    expect(readdirSync(home)).toEqual(['device']);
  }, 30_000);
});
