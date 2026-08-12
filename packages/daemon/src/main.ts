#!/usr/bin/env node
import { OrkDaemon } from './server.js';

/**
 * Daemon entry. Spawned by the Tauri chassis on system Node (never
 * pkg-compiled), or run by hand for headless use:
 *
 *   ork-daemon --repo /path/to/repo [--no-ui] [--supervised]
 *
 * Prints one JSON line on stdout once listening; the chassis parses it to
 * hand the webview its loopback endpoint.
 */
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at !== -1 ? args[at + 1] : undefined;
};

const repoRoot = flag('repo') ?? process.env.ORK_REPO ?? process.cwd();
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
  process.stderr.write(`ork-daemon: ${(err as Error).message}\n`);
  process.exit(1);
}
