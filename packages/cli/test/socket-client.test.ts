import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ALL_OPS, CLIENT_OPS, artifactBuild } from '@ork/core';
import {
  BUILD_HEADER,
  BuildMismatchError,
  DEFAULT_TIMEOUT_MS,
  SocketClient,
  post,
  timeoutFor,
} from '../src/socket-client.js';

/**
 * A daemon that accepts the request and then says nothing, which is exactly
 * what a real one looks like from the CLI while it is mid-`git push`.
 */
let dir: string;
let socketPath: string;
let server: http.Server;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ork-rpc-'));
  socketPath = join(dir, 'silent.sock');
  server = http.createServer(() => {
    /* never answers */
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});

afterAll(async () => {
  // A request still waiting on its answer holds the connection open, which is
  // the point of the last test; close() alone would wait for it forever.
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

describe('rpc deadlines', () => {
  it('gives sync far longer than the default, and every op something', () => {
    // sync is pull --rebase then push: a network peer, a credential helper,
    // sometimes a hardware key waiting to be touched.
    expect(timeoutFor('sync')).toBeGreaterThan(DEFAULT_TIMEOUT_MS);
    expect(timeoutFor('sync')).toBeGreaterThanOrEqual(5 * 60_000);
    expect(timeoutFor('setStatus')).toBe(DEFAULT_TIMEOUT_MS);
    for (const op of CLIENT_OPS) {
      expect(timeoutFor(op), op).toBeGreaterThan(0);
      expect(Number.isFinite(timeoutFor(op)), op).toBe(true);
    }
  });

  it('says the daemon may still finish the op it stopped waiting for', async () => {
    // The old message was 'daemon rpc timeout', which reads as "it did not
    // happen" — the opposite of the truth for a sync the daemon completes.
    await expect(post(socketPath, { op: 'sync', args: [] }, 100)).rejects.toThrow(
      /may still be completing/,
    );
    await expect(post(socketPath, { op: 'sync', args: [] }, 100)).rejects.toThrow(/'sync'/);
  });

  it('does not hang up on a silent daemon within the old fixed deadline', async () => {
    // No explicit deadline: the call takes sync's, so a slow push outlives
    // what used to be a hard 30s failure for every op alike.
    // Left pending on purpose; afterAll cuts the connection under it.
    const pending = post(socketPath, { op: 'sync', args: [] }).then(
      () => 'answered' as const,
      () => 'hung up' as const,
    );
    const raced = await Promise.race([
      pending,
      new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 750)),
    ]);
    expect(raced).toBe('still waiting');
  });
});

/**
 * The build handshake, from the CLI's side.
 *
 * Every case here is a fake daemon: a real one always agrees with the CLI it
 * was built beside, and the whole feature exists for the machine where it does
 * not. `hits` is what proves the refusal is *pre-send* — a check that still
 * posted would be a slower way of getting the same bad answer.
 */
describe('the build handshake', () => {
  let fakes: http.Server[] = [];

  /** The build this CLI actually is, read off its own artifact manifest. */
  const MINE = artifactBuild().id;
  const THEIRS = '11111111-2222-4333-8444-555555555555';
  const DAEMON_SCRIPT = '/Applications/ork.app/Contents/Resources/resources/daemon/main.mjs';

  afterEach(async () => {
    for (const fake of fakes) {
      fake.closeAllConnections();
      await new Promise<void>((resolve) => fake.close(() => resolve()));
    }
    fakes = [];
  });

  /** A daemon that answers /health with `health` and every op with `reply`. */
  async function fakeDaemon(
    name: string,
    health: Record<string, unknown>,
    reply: (op: string) => unknown = () => ({ ok: true, result: null }),
  ): Promise<{ socketPath: string; hits: string[]; builds: (string | undefined)[] }> {
    const hits: string[] = [];
    const builds: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(health));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { op: string };
        hits.push(body.op);
        builds.push(req.headers[BUILD_HEADER] as string | undefined);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply(body.op)));
      });
    });
    fakes.push(server);
    const path = join(dir, `${name}.sock`);
    await new Promise<void>((resolve) => server.listen(path, resolve));
    return { socketPath: path, hits, builds };
  }

  const healthy = (over: Record<string, unknown>) => ({
    ok: true,
    pid: 42,
    branch: 'orchestrator',
    script: DAEMON_SCRIPT,
    ops: [...ALL_OPS],
    ...over,
  });

  it('refuses a daemon of another build at connect, before any op is composed', async () => {
    const { socketPath: path, hits } = await fakeDaemon(
      'other-build',
      healthy({ build: THEIRS, manifest: { id: THEIRS, label: 'ffffff0@2027-01-01T00:00:00Z' } }),
    );
    const err = await SocketClient.connect(path).then(
      () => null,
      (e: unknown) => e as BuildMismatchError,
    );
    // Nothing was sent: the verdict is reached from /health alone, which the
    // CLI already reads on every connect.
    expect(hits).toEqual([]);
    expect(err).toBeInstanceOf(BuildMismatchError);
    expect(err!.code).toBe('ORK_BUILD_MISMATCH');
    expect(err!.message).toContain('different builds');
    expect(err!.message).toContain(THEIRS);
    expect(err!.message).toContain(MINE);
    // The running installation, and the three steps out of it.
    expect(err!.message).toContain(DAEMON_SCRIPT);
    expect(err!.message).toContain('ork daemon stop');
    expect(err!.message).toContain('wait for the daemon to finish draining');
    expect(err!.message).toContain('ork daemon start');
  });

  it('carries both IDs, the installation and the recovery into --json', async () => {
    const { socketPath: path } = await fakeDaemon(
      'json',
      healthy({ build: THEIRS, pid: 50771 }),
    );
    const err = (await SocketClient.connect(path).catch((e: unknown) => e)) as BuildMismatchError;
    const json = err.toJSON();
    expect(json.code).toBe('ORK_BUILD_MISMATCH');
    expect(json.daemon).toEqual({ build: THEIRS, script: DAEMON_SCRIPT, pid: 50771 });
    expect((json.cli as { build: string }).build).toBe(MINE);
    expect(json.installation).toBe(DAEMON_SCRIPT);
    expect(json.recovery).toHaveLength(3);
    expect((json.recovery as string[])[0]).toBe('ork daemon stop');
  });

  it('refuses a daemon that names no build — a pre-handshake one included', async () => {
    // Exactly the daemon from the incident: /health answers, and says nothing
    // about builds or ops, because it was built before any of this existed.
    const { socketPath: path, hits } = await fakeDaemon('old', {
      ok: true,
      pid: 50771,
      branch: 'orchestrator',
    });
    const err = await SocketClient.connect(path).then(
      () => null,
      (e: unknown) => e as BuildMismatchError,
    );
    expect(hits).toEqual([]);
    expect(err).toBeInstanceOf(BuildMismatchError);
    expect(err!.message).toContain('names no build');
    expect(err!.message).toContain('pid 50771');
    expect(err!.toJSON().daemon).toEqual({ build: null, script: null, pid: 50771 });
  });

  it.each(['dev', 'unknown'])('refuses the literal %s as a build ID', async (literal) => {
    const { socketPath: path } = await fakeDaemon(`literal-${literal}`, healthy({ build: literal }));
    const err = await SocketClient.connect(path).then(
      () => null,
      (e: unknown) => e as BuildMismatchError,
    );
    expect(err).toBeInstanceOf(BuildMismatchError);
    expect(err!.code).toBe('ORK_BUILD_MISMATCH');
  });

  it('works with a daemon of its own build, and names that build on every op', async () => {
    const { socketPath: path, hits, builds } = await fakeDaemon(
      'same',
      healthy({ build: MINE, manifest: artifactBuild() }),
    );
    const client = await SocketClient.connect(path);
    expect(client).not.toBeNull();
    expect(client!.matchesBuild()).toBe(true);
    expect(client!.daemon.manifest?.id).toBe(MINE);
    for (const op of ALL_OPS) {
      await expect(client!.send(op, [])).resolves.toEqual({ ok: true, result: null });
    }
    expect(hits).toEqual([...ALL_OPS]);
    // Every ordinary request names the build that sent it — the daemon's own
    // guard is what that is for, and it can only work if the CLI sends it.
    expect(new Set(builds)).toEqual(new Set([MINE]));
  });

  it('describes a mismatch rather than refusing it when asked to probe', async () => {
    // `ork version` exists to report exactly this, so connecting for it must
    // not throw the error it is trying to print.
    const { socketPath: path } = await fakeDaemon('probe', healthy({ build: THEIRS }));
    const client = await SocketClient.connect(path, { probe: true });
    expect(client).not.toBeNull();
    expect(client!.matchesBuild()).toBe(false);
    expect(client!.daemon.build).toBe(THEIRS);
  });

  it('still returns null when nothing is listening at all', async () => {
    expect(await SocketClient.connect(join(dir, 'nobody-home.sock'))).toBeNull();
  });
});
