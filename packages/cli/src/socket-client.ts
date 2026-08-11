import type { OrkClient } from './client.js';

/**
 * Thin-client transport over the daemon's Unix-socket API.
 * Placeholder until build step 3 lands the daemon; connect() declines so
 * openClient() falls back to the embedded library.
 */
export class SocketClient {
  static async connect(_socketPath: string): Promise<OrkClient | null> {
    return null;
  }
}
