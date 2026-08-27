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
  'addTypes',
  'adoptSeedTypes',
  'sync',
  'nodeHistory',
  'activityLog',
] as const;
export type ClientOp = (typeof CLIENT_OPS)[number];

/**
 * One commit in the data branch's recent history — the activity feed's raw
 * material. The subject is returned unparsed: the grammar it follows is the
 * store's commit-subject grammar, and the feed's derivation (drop `layout:`,
 * coalesce bursts, resolve titles) is presentation, which belongs to the
 * client that draws it.
 *
 * Declared here rather than in `git.ts` so a browser client can name the
 * shape without reaching the machinery that produces it.
 */
export interface ActivityCommit {
  /** Full commit hash. */
  hash: string;
  /** Author time, strict ISO 8601 with timezone (`%aI`). */
  timestamp: string;
  subject: string;
}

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
