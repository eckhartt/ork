import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { daemonAlive, listenClaimed, unlinkClaimed } from '../src/claim.js';

/**
 * The claim protocol on its own. The process-level tests in lifecycle.test.ts
 * prove it works when daemons really race; these drive the interleavings that
 * are hard to provoke on demand from outside — several claims in flight at
 * once, and a daemon stopping after it has already been succeeded.
 */

let box: string;
let socketPath: string;
const open: http.Server[] = [];

/** A stand-in daemon: enough of one to pass the liveness probe. */
function server(): http.Server {
  const s = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  open.push(s);
  return s;
}

const close = (s: http.Server): Promise<void> =>
  new Promise((resolve) => (s.listening ? s.close(() => resolve()) : resolve()));

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'orkc')));
  socketPath = join(box, 'ork.sock');
});

afterEach(async () => {
  await Promise.all(open.splice(0).map(close));
  await rm(socketPath, { force: true });
});

describe('listenClaimed', () => {
  it('serves under the name it claims', async () => {
    const ino = await listenClaimed(server(), socketPath);
    expect(ino).toBe((await stat(socketPath)).ino);
    expect(await daemonAlive(socketPath)).toBe(true);
  });

  it('takes over a name whose listener is gone', async () => {
    // A socket file with nothing behind it is what SIGKILL leaves.
    await writeFile(socketPath, '');
    expect(await daemonAlive(socketPath)).toBe(false);

    await expect(listenClaimed(server(), socketPath)).resolves.toBeGreaterThan(0);
    expect(await daemonAlive(socketPath)).toBe(true);
  });

  it('refuses a name a daemon is still serving', async () => {
    await listenClaimed(server(), socketPath);
    const loser = server();
    await expect(listenClaimed(loser, socketPath)).rejects.toThrow(
      `another ork daemon is already serving ${socketPath}`,
    );
    // The loser takes its scratch socket with it rather than littering the dir.
    expect(loser.listening).toBe(false);
    expect(await daemonAlive(socketPath)).toBe(true);
  });

  it('leaves exactly one winner when claims are interleaved', async () => {
    await writeFile(socketPath, '');
    const claims = Array.from({ length: 8 }, () =>
      listenClaimed(server(), socketPath).then(
        (ino) => ({ ino, err: null as Error | null }),
        (err: Error) => ({ ino: 0, err }),
      ),
    );
    const results = await Promise.all(claims);

    const winners = results.filter((r) => r.err === null);
    expect(winners).toHaveLength(1);
    expect(winners[0].ino).toBe((await stat(socketPath)).ino);
    expect(await daemonAlive(socketPath)).toBe(true);
    // Losing is the graceful outcome, not a filesystem error escaping: every
    // loser reports the live daemon, which is only true because each of them
    // was already listening before it tried to claim the name.
    for (const loser of results.filter((r) => r.err !== null)) {
      expect(loser.err?.message).toBe(`another ork daemon is already serving ${socketPath}`);
    }
    // Nothing left behind but the socket itself.
    expect(await readdirNames()).toEqual(['ork.sock']);
  });
});

describe('socket path length', () => {
  /**
   * `sun_path` holds 104 bytes on darwin. The runtime binds and connects past
   * it (runtime ruling `01M21P31YA`, "Socket path length"), so the check that
   * used to refuse a long path is gone and this is what stands in its place:
   * proof that a path well over the field really does bind, really does serve,
   * and really is reachable by connect(2) from this same runtime.
   *
   * Both halves matter. A bind that silently truncated would leave the daemon
   * listening on a *prefix* of the name it reports, and `daemonAlive` — which
   * connects to the full name — would be the thing that noticed.
   */
  async function pathOfLength(bytes: number): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'orkl')));
    const room = bytes - dir.length - 1;
    expect(room).toBeGreaterThan(0);
    return join(dir, 'k'.repeat(room));
  }

  it('binds and serves a socket path well past 104 bytes', async () => {
    const socket = await pathOfLength(160);
    expect(Buffer.byteLength(socket)).toBeGreaterThan(104);

    await expect(listenClaimed(server(), socket)).resolves.toBeGreaterThan(0);
    expect(await daemonAlive(socket)).toBe(true);
    // Not a truncated prefix sitting beside the real name: exactly one entry,
    // and it is the one that was asked for.
    expect(await readdir(dirname(socket))).toEqual([basename(socket)]);
  });
});

describe('unlinkClaimed', () => {
  it('removes the name while it is still ours', async () => {
    const ino = await listenClaimed(server(), socketPath);
    await unlinkClaimed(socketPath, ino);
    expect(existsSync(socketPath)).toBe(false);
  });

  it('leaves a successor alone', async () => {
    const first = server();
    const mine = await listenClaimed(first, socketPath);
    // The successor case: we were killed, our socket went stale, someone else
    // took the name over — and only then do we get around to cleaning up.
    await close(first);
    await rm(socketPath, { force: true });
    const heir = await listenClaimed(server(), socketPath);

    await unlinkClaimed(socketPath, mine);

    expect(existsSync(socketPath)).toBe(true);
    expect((await stat(socketPath)).ino).toBe(heir);
    expect(await daemonAlive(socketPath)).toBe(true);
  });
});

async function readdirNames(): Promise<string[]> {
  return (await readdir(box)).sort();
}
