import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DirectClient, git, socketPathFor, type OrkClient } from '@ork/core';
import { SocketClient } from './socket-client.js';

/**
 * Where this repo's daemon would be listening, or null if there is nowhere to
 * look. Says nothing about whether anything answers there.
 *
 * Split out of `openClient` for `ork version`, which has to be able to report
 * "no daemon running for this repo" without falling back to a DirectClient —
 * opening the store is exactly what a version check must not need.
 */
export async function daemonSocketPath(cwd: string): Promise<string | null> {
  const explicit = process.env.ORK_SOCKET;
  if (explicit) return explicit;
  try {
    const common = await git(cwd, 'rev-parse', '--git-common-dir');
    const socketPath = socketPathFor(isAbsolute(common) ? common : resolve(cwd, common));
    return existsSync(socketPath) ? socketPath : null;
  } catch {
    // not a repo
    return null;
  }
}

/**
 * Pick the transport. ORK_SOCKET (exported into worker sessions) or a live
 * daemon on the repo's default socket means thin client; otherwise the CLI
 * embeds the library directly and is itself the single writer.
 */
export async function openClient(cwd: string): Promise<OrkClient> {
  const explicit = process.env.ORK_SOCKET;
  if (explicit) {
    const client = await SocketClient.connect(explicit);
    if (client) return client;
    // An exported ORK_SOCKET that doesn't answer is an error, not a fallback:
    // worker sessions must never become second writers.
    throw new Error(`ORK_SOCKET=${explicit} is set but no daemon answered`);
  }
  const socketPath = await daemonSocketPath(cwd);
  if (socketPath) {
    const client = await SocketClient.connect(socketPath);
    if (client) return client;
  }
  return DirectClient.open(cwd);
}
