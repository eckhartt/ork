import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLIENT_OPS } from '@ork/core';
import { DEFAULT_TIMEOUT_MS, post, timeoutFor } from '../src/socket-client.js';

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
