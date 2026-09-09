import { artifactBuild, canonicalHome, homeOf } from '@ork/core';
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
 *              [--home <dir> --home-lock-fd <n>]
 *
 * `--home-lock-fd` is how the native service host hands over the election it
 * won: the descriptor in that slot holds a `flock` on `<home>/service.lock`,
 * and holding it is what makes this process the one owner of that home
 * (specification `01M21RJYQP`, decision 2). With it the daemon binds
 * `<home>/daemon.sock` and writes `<home>/service.json`; without it, it is the
 * per-repository daemon the chassis still spawns and claims a repository-
 * relative socket, which retires with `01M21W8639`.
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

/** A `--flag value` pair, or undefined when the flag is absent. */
const valueOf = (flag: string): string | undefined => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};

const lockSlot = valueOf('--home-lock-fd');
// Not validated here: a slot that is not a descriptor number fails inside
// `OrkDaemon.start`'s own check, which is inside the try below — so it comes
// out as the one structured JSON line this entry's contract promises rather
// than as an uncaught throw the chassis cannot parse.
const homeLockFd = lockSlot === undefined ? undefined : Number(lockSlot);
// The host passes the home it canonicalized, so the descriptor it locked and
// the directory this daemon binds in cannot drift apart. Run by hand, the
// daemon resolves the same home the shim and the chassis do.
const homeArg = valueOf('--home');
const home = homeArg === undefined ? homeOf() : canonicalHome(homeArg);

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
  const daemon = await OrkDaemon.start({ repoRoot, ui, home, homeLockFd });
  process.stdout.write(
    JSON.stringify({
      ork: 'daemon',
      pid: process.pid,
      socket: daemon.socketPath,
      ui: daemon.uiEndpoint,
      build: daemon.build.id,
      home: daemon.home,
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
