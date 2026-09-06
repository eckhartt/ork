import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ALL_OPS, CLIENT_OPS } from '@ork/core';
import {
  DEFAULT_TIMEOUT_MS,
  SocketClient,
  StaleDaemonError,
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
 * The version handshake, from the CLI's side.
 *
 * Every case here is a fake daemon: a real one always agrees with the CLI it
 * was built beside, and the whole feature exists for the machine where it does
 * not. `hits` is what proves the *pre-send* refusal is pre-send — a check that
 * still posted would be a slower way of getting the same bad answer.
 */
describe('stale-daemon handshake', () => {
  let fakes: http.Server[] = [];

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
    reply: (op: string) => unknown,
  ): Promise<{ socketPath: string; hits: string[] }> {
    const hits: string[] = [];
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
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply(body.op)));
      });
    });
    fakes.push(server);
    const path = join(dir, `${name}.sock`);
    await new Promise<void>((resolve) => server.listen(path, resolve));
    return { socketPath: path, hits };
  }

  const unknownOp = (op: string) => ({
    ok: false,
    error: { code: 'ORK_BAD_REQUEST', message: `unknown op '${op}'` },
  });

  it("translates a pre-handshake daemon's 'unknown op' into ORK_STALE_DAEMON", async () => {
    // Exactly the daemon from the incident: /health answers, and says nothing
    // about builds or ops, because it was built before this feature existed.
    const { socketPath: path, hits } = await fakeDaemon(
      'old',
      { ok: true, pid: 50771, branch: 'orchestrator' },
      unknownOp,
    );
    const client = await SocketClient.connect(path);
    expect(client).not.toBeNull();
    expect(client!.daemon.ops).toBeUndefined();

    const err = await client!.send('tether', ['x']).then(
      () => null,
      (e: unknown) => e as StaleDaemonError,
    );
    // It had to be sent: an old daemon's refusal is the only evidence there is.
    expect(hits).toEqual(['tether']);
    expect(err).toBeInstanceOf(StaleDaemonError);
    expect(err!.code).toBe('ORK_STALE_DAEMON');
    expect(err!.message).toContain("does not know 'tether'");
    expect(err!.message).toContain('unknown (pre-handshake build)');
    expect(err!.message).toContain('pid 50771');
    // Both sides named, which is the entire point of the error.
    expect(err!.toJSON().daemon).toEqual({ build: null, script: null, pid: 50771 });
    expect((err!.toJSON().cli as { build: string }).build).toBe('dev');
  });

  it('refuses before posting when the daemon advertised ops without this one', async () => {
    const { socketPath: path, hits } = await fakeDaemon(
      'partial',
      {
        ok: true,
        pid: 42,
        branch: 'orchestrator',
        build: '9ab12cd@2026-08-27T12:47:00Z',
        script: '/Applications/ork.app/Contents/Resources/resources/daemon/main.mjs',
        ops: ALL_OPS.filter((op) => op !== 'tether'),
      },
      unknownOp,
    );
    const client = await SocketClient.connect(path);
    const err = await client!.send('tether', ['x']).then(
      () => null,
      (e: unknown) => e as StaleDaemonError,
    );
    expect(hits).toEqual([]);
    expect(err).toBeInstanceOf(StaleDaemonError);
    expect(err!.message).toContain('9ab12cd@2026-08-27T12:47:00Z');
    expect(err!.message).toContain('/Applications/ork.app');
    // A known op on the same daemon is untouched by the guard.
    await expect(client!.send('snapshot', [])).resolves.toMatchObject({ ok: false });
    expect(hits).toEqual(['snapshot']);
  });

  it('posts every known op to a daemon that speaks more than this CLI', async () => {
    // The reverse mismatch is not an error: an older CLI on a newer daemon
    // works for every op it can name.
    const { socketPath: path, hits } = await fakeDaemon(
      'newer',
      {
        ok: true,
        pid: 7,
        branch: 'orchestrator',
        build: 'ffffff0@2027-01-01T00:00:00Z',
        script: '/Applications/ork.app/Contents/Resources/resources/daemon/main.mjs',
        ops: [...ALL_OPS, 'teleport'],
      },
      () => ({ ok: true, result: null }),
    );
    const client = await SocketClient.connect(path);
    expect(client!.daemon.build).toBe('ffffff0@2027-01-01T00:00:00Z');
    for (const op of ALL_OPS) {
      expect(client!.speaks(op), op).toBe(true);
      await expect(client!.send(op, [])).resolves.toEqual({ ok: true, result: null });
    }
    expect(hits).toEqual([...ALL_OPS]);
  });

  it('leaves a genuine bad request alone when the daemon advertised its ops', async () => {
    // 'unknown op' from a daemon that listed `tether` is not a stale daemon —
    // translating it would hide a real protocol bug behind a wrong diagnosis.
    const { socketPath: path } = await fakeDaemon(
      'liar',
      { ok: true, pid: 9, branch: 'orchestrator', build: 'x@y', script: '/s', ops: [...ALL_OPS] },
      unknownOp,
    );
    const client = await SocketClient.connect(path);
    await expect(client!.send('tether', [])).resolves.toMatchObject({
      ok: false,
      error: { code: 'ORK_BAD_REQUEST' },
    });
  });
});
