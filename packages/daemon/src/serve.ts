import { artifactBuild } from '@ork/core';
import { OrkDaemon } from './server.js';
import { failureCode, repoRootFrom } from './entry.js';

/**
 * The daemon proper. Reached only through `main.ts`, which gates the runtime
 * first — nothing here may be imported before that gate has passed, which is
 * why this is a separate module at all.
 *
 * Spawned by the Tauri chassis on the user's own Bun (never pkg-compiled), or
 * run by hand for headless use:
 *
 *   ork-daemon --repo /path/to/repo [--no-ui] [--supervised]
 *
 * Prints exactly one JSON line on stdout either way: the hello once listening
 * ({ork:'daemon',pid,socket,ui,build}), which the chassis parses to hand the
 * webview its loopback endpoint, or the failure line ({ork:'daemon',build,
 * error:{code,message}}) before exiting 1, which tells it *why* — an
 * ORK_NOT_INITIALIZED is an init away from working, an ORK_NO_REPO is not.
 *
 * `build` is this artifact's own build ID, from its manifest. Additive to the
 * line the chassis already parses, and the same value /health advertises.
 */
const args = process.argv.slice(2);
const repoRoot = repoRootFrom(args);
const ui = !args.includes('--no-ui');

/**
 * Bind our lifetime to whoever spawned us: they hold our stdin open, so EOF on
 * it means they are gone. That is the one notice that survives every way a
 * parent can die, SIGKILL of the whole process tree included — which is exactly
 * how `tauri dev` goes down, leaving the daemon orphaned on the socket.
 *
 * Opt-in, and it has to be: run by hand or from a service manager, stdin is
 * routinely /dev/null or a closed pipe, and exiting on that would be absurd.
 */
const supervised = args.includes('--supervised') || process.env.ORK_SUPERVISED === '1';

/** How long a shutdown gets to be graceful before it stops being optional. */
const SHUTDOWN_GRACE = 1000;

try {
  const daemon = await OrkDaemon.start({ repoRoot, ui });
  process.stdout.write(
    JSON.stringify({
      ork: 'daemon',
      pid: process.pid,
      socket: daemon.socketPath,
      ui: daemon.uiEndpoint,
      build: daemon.build.id,
    }) + '\n',
  );
  let leaving = false;
  const shutdown = () => {
    if (leaving) return;
    leaving = true;
    // Draining the write queue is worth waiting for; it is not worth hanging
    // on. A stop() that wedges is one more way to end up an orphan holding the
    // socket, so the exit happens on the deadline either way.
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE).unref();
    void daemon.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (supervised) {
    process.stdin.resume();
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.on('error', shutdown);
  }
} catch (err) {
  const message = (err as Error).message;
  // Stdout gets the structured line the chassis parses; stderr keeps the
  // human-readable one it forwards to its own log.
  process.stdout.write(
    JSON.stringify({
      ork: 'daemon',
      build: artifactBuild().id,
      error: { code: failureCode(err), message },
    }) + '\n',
  );
  process.stderr.write(`ork-daemon: ${message}\n`);
  process.exit(1);
}
