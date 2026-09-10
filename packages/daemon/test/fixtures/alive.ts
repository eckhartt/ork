import http from 'node:http';

/**
 * Is a daemon actually answering on this socket?
 *
 * A connect that succeeds only proves a listener exists — possibly one
 * mid-shutdown; `/health` proves one that is serving. Suites use it to wait for
 * a spawned service to come up, and to assert that a socket file left behind by
 * a killed owner answers nothing.
 *
 * It lived in `packages/daemon/src/claim.ts`, where it was the liveness probe
 * of the link(2) claim protocol: a starting per-repository daemon asked it
 * before it dared unlink a socket somebody might still be serving. The elected
 * daemon holds the home lock instead, so a `daemon.sock` it finds is a
 * leftover *by construction* and there is nothing to probe. The protocol went
 * with the daemon that needed it (`01M21W8639`); the probe is only ever a test
 * fixture now, and lives here so nothing in production can grow a caller.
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
