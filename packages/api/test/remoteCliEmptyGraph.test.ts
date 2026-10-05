import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '@ork/core';
import { initializeManagedService } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import { startApiService, type AdministratorIdentity, type ApiService, type IssuedKey } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';

/**
 * The empty graph, end to end (ticket `01M44WR3DT`; remote CLI base handoff
 * `a4a65d1`): the actual built `ork` CLI, as its own process with no daemon
 * and no checkout, over real HTTPS to the real managed API service — native
 * supervised runner, managed Git, protected metadata — on a graph that has
 * no node at all.
 *
 * A root create cannot name a generation it never observed, so before any
 * read it refuses with nothing sent. `ork info` is the graph-level read that
 * names the generation of a graph with no node; after it, the same create
 * commits exactly one Git commit, and the service's own snapshot shows the
 * new root. Nothing is guessed.
 *
 * TLS: a disposable self-signed certificate, trusted the ordinary way
 * (`NODE_EXTRA_CA_CERTS`), on a loopback TLS front that forwards to the
 * service's loopback listener with the service's own Host — the service's
 * Host allowlist is not widened. Keys: a real named key issued over the
 * private socket, handed to the CLI by a stand-in `secret-tool` on PATH. No
 * real credential store, key, profile or remote service is touched.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const CLI = join(import.meta.dirname, '..', '..', 'cli', 'dist', 'main.js');
const OPENSSL = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const READY = process.platform === 'linux' && HOST !== null && GIT !== null && OPENSSL && existsSync(CLI);
const ME = process.getuid!();
const ADMIN: AdministratorIdentity = { uid: ME, gid: 0, pid: process.pid, label: `uid ${ME} (fixture)` };

let box: string;
let service: ApiService | null = null;
let front: ReturnType<typeof Bun.serve> | null = null;

afterAll(async () => {
  front?.stop(true);
  await service?.stop().catch(() => {});
  if (box) rmSync(box, { recursive: true, force: true });
});

beforeAll(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-cli-empty-'));
});

interface Run {
  stdout: string;
  stderr: string;
  code: number;
}

describe.skipIf(!READY)('an empty migrated graph through the actual CLI and the real managed service', () => {
  it('refuses a root create before any read, reads the generation with ork info, then commits the first root', async () => {
    // The service: one registered, activated graph with no node.
    const roots = { home: join(box, 'home'), hostState: join(box, 'hs') };
    mkdirSync(roots.home, { mode: 0o700 });
    mkdirSync(roots.hostState, { mode: 0o700 });
    initializeManagedService(roots);
    const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans' });
    const started = await startApiService({ ...roots, runner: HOST!, git: GIT!, identity: { name: 'ork-test-service', email: 'service@ork.invalid' }, github: gh, reconcileIntervalMs: 0 });
    expect(started.service, JSON.stringify(started.diagnosis.reasons)).not.toBeNull();
    service = started.service!;
    const reg = await service.registry.register(ADMIN, { repository: 'acme/plans' });
    const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
    const graphId = reg.registration.graphId;
    const key = (await adminRequest(join(roots.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'cli', tier: 'read-write' })) as IssuedKey;
    const worktree = service.managed.graph(graphId).worktree;
    const commits = () => Number(execFileSync(GIT!, ['rev-list', '--count', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim());
    const journalled = () => service!.managed.metadata.read((db) => Number((db.query('select count(*) as n from operation_journal').get() as { n: number | bigint }).n));

    // HTTPS in front of the loopback listener, with the service's own Host.
    const cert = join(box, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(box, 'key.pem'), '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    const upstream = new URL(service.http.url);
    front = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(box, 'key.pem'), 'utf8') },
      async fetch(req) {
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set('host', upstream.host);
        const body = req.method === 'GET' ? undefined : await req.arrayBuffer();
        const res = await fetch(`${upstream.origin}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: 'manual' });
        return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
      },
    });

    // The client side: a stand-in credential store, a home with only device state, no daemon, no checkout.
    const bin = join(box, 'bin');
    mkdirSync(bin);
    mkdirSync(join(box, 'nowhere'));
    writeFileSync(join(box, 'key'), key.token);
    writeFileSync(
      join(bin, 'secret-tool'),
      `#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "lookup service ork account fixture-cli" ] && cat '${join(box, 'key')}' && exit 0\nexit 1\n`,
    );
    chmodSync(join(bin, 'secret-tool'), 0o755);
    const home = join(box, 'client-home');
    const ork = (args: string[]): Promise<Run> =>
      new Promise((resolve) => {
        const child = execFile(
          process.execPath,
          [CLI, ...args],
          {
            cwd: join(box, 'nowhere'),
            env: { ...process.env, ORK_HOME: home, ORK_SOCKET: join(box, 'no-daemon.sock'), ORK_REPO: '', PATH: `${bin}:${process.env.PATH}`, NODE_EXTRA_CA_CERTS: cert },
          },
          (err, stdout, stderr) => resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
        );
        child.stdin!.end();
      });
    const added = await ork(['remote', 'profile', 'add', 'htpc', '--origin', `https://localhost:${front.port}`, '--service-id', service.managed.serviceId, '--credential', 'fixture-cli', '--json']);
    expect(added.code, added.stdout + added.stderr).toBe(0);
    const g = ['--graph', `htpc:${graphId}`];
    const before = commits();

    // 1. No generation observed yet: the create refuses before sending anything.
    const early = await ork([...g, 'create', 'group', 'First root', '--json']);
    expect(early.code, early.stdout + early.stderr).toBe(1);
    expect(JSON.parse(early.stdout).error).toMatchObject({ code: 'ORK_PRECONDITION_REQUIRED', outcome: 'refused' });
    expect(JSON.parse(early.stdout).error.message).toContain('ork info');
    expect([commits(), journalled()]).toEqual([before, 0]);

    // 2. The graph-level read names the generation of a graph with no node.
    const info = await ork([...g, 'info', '--json']);
    expect(info.code, info.stdout + info.stderr).toBe(0);
    const read = JSON.parse(info.stdout);
    expect(read).toMatchObject({ serviceId: service.managed.serviceId, graphId, generation: act.generation });
    expect(read.revision).toBe(execFileSync(GIT!, ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim());
    expect(Object.keys(read.config.types)).toContain('group');
    expect(read.artifacts.prompts.length).toBeGreaterThan(0);
    expect(JSON.stringify(read)).not.toContain(worktree);
    const human = await ork([...g, 'info']);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(`graph:   ${service.managed.serviceId}/${graphId} @ ${read.revision.slice(0, 12)}`);
    expect(human.stdout).toMatch(/^types:$/m);

    // 3. The same create now names the observed generation and commits once.
    const created = await ork([...g, 'create', 'group', 'First root', '--json']);
    expect(created.code, created.stdout + created.stderr).toBe(0);
    const made = JSON.parse(created.stdout);
    expect(made).toMatchObject({ title: 'First root', parent: null, graphId, generation: act.generation });
    expect(made.receipt).toMatchObject({ state: 'committed', changed: true, generation: act.generation });
    expect(commits()).toBe(before + 1);
    const snapshot = await service.graphs.invoke(
      { actorId: 'probe', credentialId: 'probe', tier: 'read', label: 'probe' } as never,
      graphId,
      'snapshot',
      {},
    );
    expect((snapshot.result as { nodes: Array<{ fm: { id: string; parent?: string } }> }).nodes.map((n) => [n.fm.id, n.fm.parent ?? null])).toEqual([[made.id, null]]);
    expect(snapshot.revision).toBe(made.revision);

    // The client holds device state only: no daemon socket, no local graph.
    expect(existsSync(join(box, 'no-daemon.sock'))).toBe(false);
    expect(readdirSync(home).filter((f) => f !== 'device')).toEqual([]);
    expect(readdirSync(join(box, 'nowhere'))).toEqual([]);
  });
});
