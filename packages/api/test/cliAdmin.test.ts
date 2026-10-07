import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { startApiService, type ApiService } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * `ork admin keys …` end to end: the built CLI as its own process, talking to
 * a disposable API service's private socket. The secret appears once, in the
 * issuing command's output, and nowhere after.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../../cli/dist/main.js');
const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;

let box: string;
let service: ApiService | null = null;
let hostState: string;

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-cli-admin-'));
  if (!READY) return;
  const home = join(box, 'home');
  hostState = join(box, 'hs');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(hostState, { mode: 0o700 });
  initializeManagedService({ home, hostState });
  const started = await startApiService({
    home,
    hostState,
    runner: HOST!,
    git: GIT!,
    identity: { name: 'ork-test-service', email: 'service@ork.invalid' },
    github: new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' }),
    reconcileIntervalMs: 0,
  });
  service = started.service;
});

afterAll(async () => {
  await service?.stop();
  await rm(box, { recursive: true, force: true });
});

function ork(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { env: { PATH: process.env.PATH ?? '', HOME: box, ORK_HOME: join(box, 'ork-home'), ORK_ATC_EVENTS_SOCKET: join(box, 'no-atc.sock') } },
      (err, stdout, stderr) => done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

describe.skipIf(!READY)('ork admin keys', () => {
  it('issues, lists, rotates, narrows and revokes through the private socket, revealing each secret once', async () => {
    const issued = await ork('admin', 'keys', 'issue', 'desktop', '--tier', 'read-write', '--host-state', hostState);
    expect(issued.code).toBe(0);
    const token = /^(ork1\.[0-9A-Z]{26}\.[A-Za-z0-9_-]{43})$/m.exec(issued.stdout)![1]!;
    expect(issued.stdout).toContain('shown once');

    const list = await ork('admin', 'keys', 'list', '--host-state', hostState, '--json');
    expect(list.code).toBe(0);
    const keys = JSON.parse(list.stdout).keys;
    expect(keys).toEqual([expect.objectContaining({ name: 'desktop', tier: 'read-write', revokedAt: null })]);
    expect(list.stdout).not.toContain(token.split('.')[2]);
    const human = await ork('admin', 'keys', 'list', '--host-state', hostState);
    expect(human.stdout).toMatch(/^desktop\s+read-write\s+[0-9A-Z]{26}\s+active$/m);

    const broaden = await ork('admin', 'keys', 'rotate', 'desktop', '--tier', 'read-write', '--host-state', hostState, '--json');
    expect(broaden.code).toBe(0);
    const narrowed = await ork('admin', 'keys', 'rotate', 'desktop', '--tier', 'read', '--host-state', hostState, '--json');
    const view = JSON.parse(narrowed.stdout);
    expect(view).toMatchObject({ name: 'desktop', tier: 'read', actorId: keys[0].actorId });
    expect(view.revoked.revokedReason).toBe('narrowed');
    const widen = await ork('admin', 'keys', 'rotate', 'desktop', '--tier', 'read-write', '--host-state', hostState, '--json');
    expect(widen.code).toBe(1);
    expect(JSON.parse(widen.stdout).error.code).toBe('ORK_SCOPE_DENIED');

    const revoked = await ork('admin', 'keys', 'revoke', 'desktop', '--host-state', hostState);
    expect(revoked.code).toBe(0);
    expect(revoked.stdout).toMatch(/^revoked desktop\s+read\s+[0-9A-Z]{26}\s+revoked \(revoked\)$/m);
    expect(() => service!.keys.authenticate(view.token)).toThrow();
    expect(() => service!.keys.authenticate(token)).toThrow();

    const nowhere = await ork('admin', 'keys', 'list', '--host-state', join(box, 'missing'), '--json');
    expect(nowhere.code).toBe(1);
    expect(JSON.parse(nowhere.stdout).error.code).toBe('ORK_UNAVAILABLE');
  });
});

describe.skipIf(!READY)('ork admin graphs', () => {
  it('registers, activates, disconnects, verifies and reconnects through the private socket', async () => {
    expect((await ork('admin', 'graphs', 'list', '--host-state', hostState)).stdout).toBe('no registered graphs\n');
    const registered = await ork('admin', 'graphs', 'register', 'acme/plans', '--host-state', hostState, '--json');
    expect(registered.code).toBe(0);
    const report = JSON.parse(registered.stdout);
    const graphId = report.registration.graphId as string;
    expect(report.registration).toMatchObject({ repositoryId: '1001', lifecycle: 'verified', accessState: 'connected' });
    expect(report.keyCoverage.statement).toContain('future registered graphs');

    const duplicate = await ork('admin', 'graphs', 'register', '1001', '--host-state', hostState);
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toContain(`already registered as graph ${graphId}`);
    expect(duplicate.stderr).toContain('details: ');

    const activated = await ork('admin', 'graphs', 'activate', graphId, '--host-state', hostState);
    expect(activated.stdout).toMatch(new RegExp(`^activated ${graphId}  github:1001 acme/plans  active, connected$`, 'm'));
    const disconnected = await ork('admin', 'graphs', 'disconnect', graphId, '--host-state', hostState);
    expect(disconnected.stdout).toContain('suspended (disconnected)');
    const verified = await ork('admin', 'graphs', 'verify', '--host-state', hostState, '--json');
    expect(JSON.parse(verified.stdout).outcomes).toEqual([{ graphId, evidence: 'granted', changed: [] }]);
    expect(service!.registry.get(graphId)!.accessState).toBe('suspended');
    const reconnected = await ork('admin', 'graphs', 'reconnect', graphId, '--repository', 'acme/plans', '--host-state', hostState);
    expect(reconnected.code).toBe(0);
    expect((await ork('admin', 'graphs', 'list', '--host-state', hostState)).stdout).toMatch(new RegExp(`^${graphId}  github:1001 acme/plans  active, connected$`, 'm'));
  });
});

describe.skipIf(!READY)('ork admin graphs import-history', () => {
  it('passes a recovery target through to the service, which checks it before reading the capture', async () => {
    const help = await ork('admin', 'graphs', 'import-history', '--help');
    expect(help.stdout).toContain('--recovery-repository <repository>');
    expect(help.stdout).toContain('--recovery-ref <ref>');

    const capture = join(box, 'no-capture');
    const base = ['admin', 'graphs', 'import-history', 'acme/plans', '--capture', capture, '--host-state', hostState];
    const half = await ork(...base, '--recovery-repository', 'acme/ork-recovery');
    expect(half.code).toBe(1);
    expect(half.stderr).toContain('a recovery target names both its private repository and its ref');
    const badRef = await ork(...base, '--recovery-repository', 'acme/ork-recovery', '--recovery-ref', 'ork-recovery');
    expect(badRef.code).toBe(1);
    expect(badRef.stderr).toContain('recoveryRef must be a branch ref');
    const resume = await ork('admin', 'graphs', 'import-history', '--import-id', '01M4B0AV102JCSZ43JD7NGTTSN', '--capture', capture, '--host-state', hostState, '--recovery-repository', 'acme/ork-recovery', '--recovery-ref', 'refs/heads/ork-recovery');
    expect(resume.code).toBe(1);
    expect(resume.stderr).toContain('the recovery target is not changed by it');
  });
});
