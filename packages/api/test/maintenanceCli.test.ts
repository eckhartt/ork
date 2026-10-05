import { execFile } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { SERVICE_MIGRATIONS, initializeManagedService, startManagedState } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import { startApiService } from '../src/index.js';

/**
 * `ork-api maintenance` end to end, as its own process: a disposable home
 * initialized before the key migration existed is refused by ordinary start,
 * inspected, backed up and migrated, and then serves named keys — its graph
 * generation unchanged. Paths are the canonical ones; a symlinked root refuses.
 */

const ORK_API = join(dirname(fileURLToPath(import.meta.url)), '../dist/main.js');
const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };

let box: string;
beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-api-maint-'));
});
afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

function orkApi(...args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [ORK_API, ...args], { env: { PATH: process.env.PATH ?? '', HOME: box } }, (err, stdout) =>
      done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout }),
    );
  });
}

describe.skipIf(!READY)('ork-api maintenance', () => {
  it('migrates an older disposable home after a backup, then serves keys with its generations preserved', async () => {
    const home = join(box, 'home');
    const hostState = join(box, 'hs');
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(hostState, { mode: 0o700 });
    initializeManagedService({ home, hostState, migrations: SERVICE_MIGRATIONS.slice(0, 1) });
    const old = await startManagedState({ home, hostState, runner: HOST!, git: GIT!, identity: IDENTITY, migrations: SERVICE_MIGRATIONS.slice(0, 1) });
    const graph = await old.service!.enrollNewGraph();
    await old.service!.stop();

    const refused = await startApiService({ home, hostState, runner: HOST!, git: GIT!, identity: IDENTITY });
    expect([refused.service, refused.diagnosis.state]).toEqual([null, 'maintenance']);

    // A root reached through a symlink is not the canonical path the service was enrolled with.
    const link = join(box, 'home-link');
    symlinkSync(home, link);
    const viaLink = await orkApi('maintenance', 'inspect', '--home', link, '--host-state', hostState, '--json');
    expect(viaLink.code).toBe(1);
    expect(JSON.parse(viaLink.stdout).error.code).toBe('ORK_MANAGED_ROOT');

    const inspected = await orkApi('maintenance', 'inspect', '--home', home, '--host-state', hostState, '--json');
    expect(inspected.code).toBe(0);
    const report = JSON.parse(inspected.stdout);
    expect([report.classification, report.permits]).toEqual(['schema-behind', 'migrate-or-restore']);
    const { incarnation, sequence, digest } = report.database;

    const wrong = await orkApi('maintenance', 'migrate', '--home', home, '--host-state', hostState,
      '--expect-incarnation', incarnation, '--expect-sequence', String(sequence + 1), '--expect-digest', digest, '--json');
    expect(wrong.code).toBe(1);
    expect(JSON.parse(wrong.stdout).error.code).toBe('ORK_RECOVERY_REQUIRED');

    const migrated = await orkApi('maintenance', 'migrate', '--home', home, '--host-state', hostState,
      '--expect-incarnation', incarnation, '--expect-sequence', String(sequence), '--expect-digest', digest, '--json');
    expect(migrated.code).toBe(0);
    const result = JSON.parse(migrated.stdout);
    expect(result.applied).toEqual(SERVICE_MIGRATIONS.slice(1).map((m) => m.name));
    expect(result.backup).toMatchObject({ incarnation, sequence, digest });
    expect(result.database.incarnation).toBe(incarnation);

    const { service, diagnosis } = await startApiService({ home, hostState, runner: HOST!, git: GIT!, identity: IDENTITY });
    try {
      expect(diagnosis.state).toBe('ready');
      expect(service!.managed.generation(graph.graphId)).toBe(graph.generation);
      const key = (await adminRequest(join(hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'desktop', tier: 'read' })) as { token: string };
      expect(service!.keys.authenticate(key.token).name).toBe('desktop');
    } finally {
      await service?.stop();
    }
  });
});
