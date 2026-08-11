#!/usr/bin/env node
import { OrkDaemon } from './server.js';

/**
 * Daemon entry. Spawned by the Tauri chassis on system Node (never
 * pkg-compiled), or run by hand for headless use:
 *
 *   ork-daemon --repo /path/to/repo [--no-ui]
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
  const shutdown = () => {
    void daemon.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (err) {
  process.stderr.write(`ork-daemon: ${(err as Error).message}\n`);
  process.exit(1);
}
