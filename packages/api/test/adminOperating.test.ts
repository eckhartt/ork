import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADMIN_SOCKET_NAME, adminRequest, AdminError } from '@ork/core/service-admin';
import { acceptedOf, edit, externalCommit, publicationRow, pubFixture, remoteHead, settle, sync } from './publicationFixture.js';
import { READY, peek } from './recoveryFixture.js';

/**
 * Operating the running service over the private administrator socket
 * (ticket `01M44WR00B`; the publication slice's pilot obligation "owner-only
 * audited Publisher.resume IPC after manual divergence reconciliation"):
 * `service.status`, `publication.status` and `publication.resume`, through
 * the socket's kernel peer check and through the `ork admin` CLI itself.
 * Disposable homes, a local bare remote and the fake App only.
 */

const CLI = resolve(__dirname, '../../cli/dist/main.js');

/** The CLI as a separate process; asynchronous, because the socket it calls is served by this test's own event loop. */
async function cli(hostState: string, ...args: string[]): Promise<{ code: number; out: any; err: string }> {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [CLI, 'admin', ...args, '--host-state', hostState, '--json'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, ORK_HOME: process.env.ORK_HOME, ORK_ATC_EVENTS_SOCKET: process.env.ORK_ATC_EVENTS_SOCKET },
    });
    return { code: 0, out: JSON.parse(stdout), err: '' };
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string };
    return { code: e.code, out: e.stdout === '' ? null : JSON.parse(e.stdout), err: e.stderr };
  }
}

const audits = (f: Parameters<typeof peek>[0] extends infer R ? { roots: R } : never, action: string) =>
  peek(f.roots, (db) => db.query('select outcome, administrator, error_code as code from audit_event where action = ? order by position').all(action)) as Array<{
    outcome: string;
    administrator: string | null;
    code: string | null;
  }>;
const needed = (f: { roots: Parameters<typeof peek>[0]; graphId: string }): number =>
  peek(f.roots, (db) => Number((db.query('select needed from recovery_sequence where scope = ?').get(`graph:${f.graphId}`) as { needed: number }).needed));

describe.skipIf(!READY)('operating the service over its private socket', () => {
  it('a divergence pause is visible to the owner, resumed only by the owner, audited, and adopts nothing', async () => {
    const f = await pubFixture();
    const socket = join(f.roots.hostState, ADMIN_SOCKET_NAME);
    await edit(f);
    await sync(f);
    await settle(f);
    expect(remoteHead(f)).toBe(acceptedOf(f));
    // Someone writes the GitHub ref outside the server: the next attempt pauses.
    const outsider = externalCommit(f, null);
    await edit(f);
    await sync(f);
    await settle(f);
    expect(publicationRow(f)).toMatchObject({ paused: 'remote-unexpected' });

    const viaSocket = (await adminRequest(socket, 'publication.status', { graph: f.graphId })) as { status: Record<string, unknown> };
    expect(viaSocket.status).toMatchObject({ state: 'paused', reason: 'remote-unexpected', pausedRemote: outsider, upToDate: false });
    const viaCli = await cli(f.roots.hostState, 'publication', 'status', f.graphId);
    expect([viaCli.code, viaCli.out?.status], viaCli.err).toEqual([0, viaSocket.status]);
    const full = await cli(f.roots.hostState, 'service', 'status');
    expect(full.code).toBe(0);
    expect(full.out.publication[f.graphId]).toMatchObject({ state: 'paused' });
    expect(full.out.readiness).toMatchObject({ live: true, ready: true, state: 'ready' });
    expect(JSON.stringify(full.out)).not.toContain(f.writer.token);
    expect(JSON.stringify(full.out)).not.toContain(f.credentials.secret);

    // Malformed and misdirected requests refuse, audited, and resume nothing.
    await expect(adminRequest(socket, 'publication.resume', { graph: 'not-a-graph' })).rejects.toMatchObject({ code: 'ORK_VALIDATION' });
    await expect(adminRequest(socket, 'publication.resume', { graph: f.graphId, force: true })).rejects.toBeInstanceOf(AdminError);
    expect(audits(f, 'graph.publication.resume').map((a) => a.outcome)).toEqual(['refused', 'refused']);
    expect(publicationRow(f)).toMatchObject({ paused: 'remote-unexpected' });

    // The owner resumes after reconciling by hand: audited with the checked OS identity, recovery-needed advanced.
    const before = needed(f);
    const resumed = await cli(f.roots.hostState, 'publication', 'resume', f.graphId);
    expect(resumed.code, resumed.err).toBe(0);
    await settle(f);
    const done = audits(f, 'graph.publication.resume');
    expect(done.at(-1)).toMatchObject({ outcome: 'succeeded' });
    expect(done.at(-1)!.administrator).toMatch(/^uid \d+ /);
    expect(needed(f)).toBe(before + 1);
    // Resume adopts nothing: the remote still holds history the server never had, so it pauses again.
    expect(publicationRow(f)).toMatchObject({ paused: 'remote-unexpected' });
    expect(remoteHead(f)).toBe(outsider);
  });

  it('resuming a graph that is not paused refuses with a conflict', async () => {
    const f = await pubFixture();
    await expect(adminRequest(join(f.roots.hostState, ADMIN_SOCKET_NAME), 'publication.resume', { graph: f.graphId })).rejects.toMatchObject({
      code: 'ORK_OBJECT_CONFLICT',
    });
  });
});
