import http from 'node:http';
import { chmod, link, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Claiming the daemon socket path.
 *
 * A daemon that dies by SIGKILL — the chassis being torn down, a kernel OOM —
 * never runs stop(), so its socket file outlives it. The next daemon has to
 * take that name over, and it must do so without ever being able to (a) steal
 * a *live* daemon's name, or (b) race a second starting daemon into two live
 * daemons, one of them unreachable.
 *
 * The protocol is: bind a uniquely named socket first, then claim the public
 * name with link(2), which is atomic and fails EEXIST if the name is taken.
 * Listening *before* claiming is the load-bearing part — the instant one racer
 * wins the name, every other racer's health probe of that name genuinely
 * succeeds, so the loser reports a live daemon rather than a filesystem error.
 *
 * Removing a stale name is the same trick one level down: a cleaner is elected
 * by link(2)ing the stale inode to a grave name derived from its inode number,
 * so exactly one process ever unlinks the public path, and it unlinks it only
 * after proving by inode identity that the path still names the dead socket.
 */

/** How many passes at the claim before we call the contention pathological. */
const ATTEMPTS = 24;

/**
 * Capacity of `sun_path` in `struct sockaddr_un`: 104 bytes on darwin, 108 on
 * Linux. The last byte is reserved for the terminator — darwin's kernel does
 * accept a path filling the field exactly, since BSD carries the length in
 * `sun_len`, but libuv is not guaranteed to copy one in, so the portable bound
 * is the one worth holding the daemon to.
 */
const SUN_PATH_BYTES = process.platform === 'darwin' ? 104 : 108;
const MAX_SOCKET_BYTES = SUN_PATH_BYTES - 1;

/** Bytes in the scratch basename below. Hex, so two per random byte. */
const SCRATCH_BYTES = 8;

/** Pause between passes; a claim only ever loops when starts are racing. */
const RETRY_MS = 10;

/**
 * A live cleaner holds its election across two syscalls. A grave still standing
 * after this many passes belongs to a cleaner that was killed mid-election and
 * is never coming back, so it can be broken.
 */
const ABANDONED_AFTER = 12;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const inodeOf = async (path: string): Promise<number | null> => {
  try {
    return (await stat(path)).ino;
  } catch {
    return null;
  }
};

/** link(2), reporting whether we won the name rather than throwing EEXIST. */
const tryLink = async (from: string, to: string): Promise<boolean> => {
  try {
    await link(from, to);
    return true;
  } catch {
    return false;
  }
};

/**
 * The name a starting daemon binds before it claims the public one. Named
 * beside the real socket rather than derived from it, and a fixed width — the
 * same width as 'ork.sock' — so that a path the public name fits in is a path
 * this one fits in too. `assertSocketPathFits` measures rather than assumes
 * that, so widening this costs socket-path headroom, not correctness.
 */
function scratchPathFor(socketPath: string): string {
  return join(dirname(socketPath), randomBytes(SCRATCH_BYTES / 2).toString('hex'));
}

/**
 * Refuse a socket path too long for `sun_path` before anything tries to bind
 * it.
 *
 * libuv does not reject an over-length path — it silently truncates it, so the
 * daemon binds a name that is a *prefix* of the one it reports, and the next
 * daemon to start in the same repo truncates to that same prefix and fails
 * EADDRINUSE. That error reads exactly like "another ork daemon is already
 * serving this repo" while nothing is serving at all, and it names a path that
 * was never bound. Saying what is actually wrong costs one length comparison.
 *
 * The budget is measured against the longest name the claim can generate, not
 * against `socketPath` alone: a check the public name passes and the scratch
 * bind then dies on has only moved the misleading error one step deeper. The
 * grave names are deliberately not counted — they are only ever link(2),
 * stat(2) and unlink(2) targets, bounded by PATH_MAX rather than by sun_path.
 */
export function assertSocketPathFits(socketPath: string): void {
  const bytes = Buffer.byteLength(socketPath);
  // Measured from the generator itself rather than assumed, so changing the
  // scratch format cannot silently outgrow this check.
  const overhead = Buffer.byteLength(scratchPathFor(socketPath)) - bytes;
  const limit = MAX_SOCKET_BYTES - Math.max(overhead, 0);
  if (bytes <= limit) return;
  throw new Error(
    `socket path is ${bytes} bytes, over the ${limit}-byte limit for a unix socket on ` +
      `${process.platform} (sun_path holds ${SUN_PATH_BYTES}): ${socketPath} — ` +
      `move the repository to a shorter path`,
  );
}

/**
 * Is a daemon actually answering on this socket? A connect that succeeds only
 * proves a listener exists mid-shutdown; /health proves one that is serving.
 */
export async function daemonAlive(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const req = http.request({ socketPath, path: '/health', timeout: 500 }, (res) =>
      resolve(res.statusCode === 200),
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

/**
 * Listen on `socketPath`, taking the name over from a dead daemon if one left
 * it behind. Resolves with the inode now published at that path; throws if a
 * live daemon holds it.
 */
export async function listenClaimed(server: http.Server, socketPath: string): Promise<number> {
  // The one place this daemon binds, so the one place the length has to hold.
  assertSocketPathFits(socketPath);
  const scratch = scratchPathFor(socketPath);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(scratch, resolve);
  });
  // The full-privilege socket is owner-only, and is so before it is reachable
  // under the name anyone knows to connect to.
  await chmod(scratch, 0o600);

  try {
    const ino = await inodeOf(scratch);
    if (ino === null) throw new Error(`cannot stat the socket just bound at ${scratch}`);

    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (await tryLink(scratch, socketPath)) {
        await unlink(scratch).catch(() => {});
        return ino;
      }

      const stale = await inodeOf(socketPath);
      if (stale === null) continue; // vanished under us; claim it on the next pass
      if (await daemonAlive(socketPath)) {
        throw new Error(`another ork daemon is already serving ${socketPath}`);
      }

      const grave = `${socketPath}.dead.${stale}`;
      if (!(await tryLink(socketPath, grave))) {
        // Another starting daemon is cleaning this inode. Let it finish.
        if (attempt >= ABANDONED_AFTER) await unlink(grave).catch(() => {});
        await delay(RETRY_MS);
        continue;
      }
      try {
        // The grave is a hardlink to whatever the path named at link time. A
        // different inode means the name turned over while we were probing and
        // now belongs to a *live* daemon — the one thing we must not unlink.
        if ((await inodeOf(grave)) !== stale) continue;
        await unlink(socketPath).catch(() => {});
      } finally {
        await unlink(grave).catch(() => {});
      }
    }
    throw new Error(`could not claim ${socketPath}: too many daemons starting at once`);
  } catch (err) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(scratch).catch(() => {});
    throw err;
  }
}

/**
 * Drop our socket name on the way out — but only while it is still ours. A
 * daemon that has already been succeeded must not delete its successor's name.
 */
export async function unlinkClaimed(socketPath: string, ino: number): Promise<void> {
  if ((await inodeOf(socketPath)) !== ino) return;
  await unlink(socketPath).catch(() => {});
}
