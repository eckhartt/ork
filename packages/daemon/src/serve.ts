import { artifactBuild, canonicalHome, homeOf, recordStopMarker } from '@ork/core';
import { OrkDaemon } from './server.js';
import { failureCode, repoRootFrom } from './entry.js';

/**
 * The daemon proper. Reached only through `main.ts`, which gates the runtime
 * first — nothing here may be imported before that gate has passed, which is
 * why this is a separate module at all.
 *
 * Launched by the native service host on the user's own Bun (never
 * pkg-compiled), which is the only thing that launches it:
 *
 *   ork-daemon --home <dir> --home-lock-fd <n> [--repo <hint>] [--no-ui]
 *              [--supervised]
 *
 * `--home-lock-fd` is how the host hands over the election it won: the
 * descriptor in that slot holds a `flock` on `<home>/service.lock`, and
 * holding it is what makes this process the one owner of that home
 * (specification `01M21RJYQP`, decision 2). It is not optional — a daemon that
 * holds no home lock is the second writer this design exists to prevent, and
 * `OrkDaemon.start` refuses without one.
 *
 * `--repo` is a hint, recorded in the diagnostics so a reader of
 * `service.json` knows which checkout started the service. No repository is
 * opened from it; every graph this service serves arrives through `repo.open`.
 *
 * Prints exactly one JSON line on stdout either way: the hello once listening
 * ({ork:'daemon',pid,socket,build,home}), or the failure line
 * ({ork:'daemon',build,error:{code,message}}) before exiting 1.
 *
 * The hello carries no credentials. The host points this process's stdout at
 * `<home>/daemon.log` and walks away, so a bearer printed here would sit on
 * disk for as long as that log does; the chassis asks for the loopback
 * endpoint over the private socket instead, through the CLI's credentials mode
 * (`ork ui-credentials`).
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

/**
 * The session cadences, as declared environment seams.
 *
 * They exist because the rule they configure — expire a session after sixty
 * seconds of silence — cannot be proven end to end, through a real spawned
 * daemon and a real CLI, in less than sixty seconds any other way. In-process
 * suites inject a clock instead; a suite that has to spawn shortens the
 * window. Never set in production, where the specification's numbers stand.
 */
const millis = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

try {
  const daemon = await OrkDaemon.start({
    repoRoot,
    ui,
    home,
    homeLockFd,
    ...(millis('ORK_SESSION_EXPIRY_MS') === undefined
      ? {}
      : { sessionExpiryMs: millis('ORK_SESSION_EXPIRY_MS') }),
    ...(millis('ORK_SESSION_HEARTBEAT_MS') === undefined
      ? {}
      : { sessionHeartbeatMs: millis('ORK_SESSION_HEARTBEAT_MS') }),
    ...(millis('ORK_SESSION_SWEEP_MS') === undefined
      ? {}
      : { sessionSweepMs: millis('ORK_SESSION_SWEEP_MS') }),
    // The drain runs inside the daemon; ending the process is this entry's
    // job, because it is this entry that owns the process. An in-process test
    // daemon has no such hook and simply stops serving.
    onDrained: () => process.exit(0),
  });
  process.stdout.write(
    JSON.stringify({
      ork: 'daemon',
      pid: process.pid,
      socket: daemon.socketPath,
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
  const code = failureCode(err);
  // A service that cannot finish starting records a startup-failure marker
  // with its reason, releases its locks, and exits (specification
  // `01M21RJYQP`, decision 2). The marker is what stops an already-open UI
  // restarting it forever: the chassis treats it exactly like an intentional
  // stop, so the restart sequence is bounded and the reason is on screen.
  //
  // Best effort: a home that cannot be written is itself one of the failures
  // this records, and there is nothing further to do about it than say so on
  // stderr.
  try {
    recordStopMarker({
      home,
      kind: 'startup-failure',
      reason: `${code}: ${message}`,
      by: 'ork-daemon',
      patch: { state: 'stopped', pid: process.pid, home, build: artifactBuild().id },
    });
  } catch (marker) {
    process.stderr.write(`ork-daemon: could not record the startup failure: ${(marker as Error).message}\n`);
  }
  // Stdout gets the structured line the chassis parses; stderr keeps the
  // human-readable one it forwards to its own log.
  process.stdout.write(
    JSON.stringify({
      ork: 'daemon',
      build: artifactBuild().id,
      error: { code, message },
    }) + '\n',
  );
  process.stderr.write(`ork-daemon: ${message}\n`);
  process.exit(1);
}
