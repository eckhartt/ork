import type { GraphSnapshot } from './snapshot.js';
import type { OrkConfig } from './config.js';

/**
 * Wire protocol for the daemon's data plane — the sole data plane for every
 * client (design decision 15). RPC rides POST /rpc; events ride WebSocket.
 */

/** What a client learns about the repo it just connected to. The `hello` payload. */
export interface OrkInfo {
  repoRoot: string;
  dataDir: string;
  branch: string;
  config: OrkConfig;
}

/**
 * Every RPC-able operation. The daemon dispatches exactly these names, and
 * `OrkClient` implements exactly these methods.
 *
 * It lives here rather than next to `OrkClient` so that a browser client can
 * name the ops it sends without importing the store — see `browser.ts`.
 */
export const CLIENT_OPS = [
  'info',
  'snapshot',
  'resolve',
  'create',
  'setStatus',
  'setTitle',
  'setParent',
  'retype',
  'addEdge',
  'removeEdge',
  'setBindings',
  'setMeta',
  'setBody',
  'archive',
  'restore',
  'readLayout',
  'writeLayout',
  'readPrompt',
  'sync',
  'nodeHistory',
] as const;
export type ClientOp = (typeof CLIENT_OPS)[number];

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
