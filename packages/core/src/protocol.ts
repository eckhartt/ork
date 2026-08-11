import type { GraphSnapshot } from './snapshot.js';
import type { OrkInfo, ClientOp } from './client.js';

/**
 * Wire protocol for the daemon's data plane — the sole data plane for every
 * client (design decision 15). RPC rides POST /rpc; events ride WebSocket.
 */

export interface RpcRequest {
  op: ClientOp;
  /** Positional arguments, matching the OrkClient method signature. */
  args: unknown[];
}

export type RpcResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };

export type ServerEvent =
  | { type: 'hello'; info: OrkInfo; snapshot: GraphSnapshot }
  | { type: 'graph'; snapshot: GraphSnapshot }
  /** Structured Agent SDK session events (build step 5). */
  | { type: 'session'; sessionId: string; event: unknown }
  /** PTY output for embedded terminals (build step 6). */
  | { type: 'pty'; ptyId: string; data: string }
  | { type: 'pty-exit'; ptyId: string; exitCode: number };

/** Client → server frames on the WebSocket (PTY input and control). */
export type ClientEvent =
  | { type: 'pty-input'; ptyId: string; data: string }
  | { type: 'pty-resize'; ptyId: string; cols: number; rows: number };

/** Default socket location, derived from the repo's git common dir. */
export function socketPathFor(gitCommonDir: string): string {
  return `${gitCommonDir}/ork/ork.sock`;
}
