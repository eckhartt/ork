import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DirectClient, git, socketPathFor, type OrkClient } from '@ork/core';
import { SocketClient } from './socket-client.js';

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
  try {
    const common = await git(cwd, 'rev-parse', '--git-common-dir');
    const socketPath = socketPathFor(isAbsolute(common) ? common : resolve(cwd, common));
    if (existsSync(socketPath)) {
      const client = await SocketClient.connect(socketPath);
      if (client) return client;
    }
  } catch {
    // not a repo — DirectClient.open will produce the real error message
  }
  return DirectClient.open(cwd);
}
