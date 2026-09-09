import type { GraphSnapshot } from './snapshot.js';
import type { OrkConfig } from './config.js';
import type { BuildManifest, BuildMismatchDetails } from './build.js';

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
 * Ops the daemon answers **itself**, with no `OrkClient` method behind them.
 *
 * Every `ClientOp` is a question about the graph, which is why one list can
 * serve the store, the direct client and the socket client alike. `zoom` is
 * not: it asks the daemon to point the windows it is serving at a node, and
 * the store has no opinion about that. Putting it in `CLIENT_OPS` would oblige
 * `DirectClient` — the CLI's own in-process path, which has no windows and no
 * sockets — to implement a method it could only ever refuse.
 *
 * So it rides the same `/rpc` envelope and dispatches one branch earlier. The
 * split is the point: this list is "things only a daemon can do".
 */
export const DAEMON_OPS = ['zoom', 'tether', 'untether', 'tethers'] as const;
export type DaemonOp = (typeof DAEMON_OPS)[number];

/**
 * Every op name the wire can carry — the two tables above, concatenated.
 *
 * This is the protocol, and it is the whole of it. There is no version number
 * beside it on purpose: a number is a thing somebody has to remember to bump
 * after adding an op, and the incident this exists to prevent
 * (`unknown op 'tether'`) was exactly a forgotten step. A daemon that
 * advertises this list lets the CLI *compute* the mismatch instead.
 */
export const ALL_OPS: readonly RpcOp[] = [...CLIENT_OPS, ...DAEMON_OPS];

/**
 * What `GET /health` answers — the read-only control the CLI performs on every
 * connect, at no extra round trip (`SocketClient.connect` and the claim
 * liveness probe already make this call).
 *
 * Health is answered across build mismatches, deliberately: it and graceful
 * stop are the two controls that stay available when nothing else does
 * (specification `01M21RJYQP`, decision 4), because they are how a mismatch is
 * diagnosed and undone. Every *ordinary* request is refused instead.
 *
 * `build` is the daemon's build ID and `script` is `process.argv[1]` — which
 * installation the running daemon came from is the fact a user needs in order
 * to fix the drift. Both are optional on the reading side: a daemon built
 * before this handshake answers `{ ok, pid, branch }` and nothing else, and
 * that absence is itself a refusal (a daemon that names no build is not one a
 * client may work with).
 */
export interface HealthInfo {
  ok: true;
  pid: number;
  branch: string;
  /** The daemon's build ID — `BuildManifest.id`, and what a handshake compares. */
  build: string;
  /** The whole manifest, for readers that display the revision or the label. */
  manifest: BuildManifest;
  /** `process.argv[1]` — the daemon script this process is running. */
  script: string;
  /** Every op this daemon dispatches: its own `ALL_OPS`. */
  ops: string[];
  /**
   * The canonical Ork home this daemon belongs to.
   *
   * This is what an explicit `ORK_SOCKET` is checked against: an override that
   * answers is not thereby the right service, and comparing the home it
   * reports with the home the client selected is the only way to tell
   * (specification `01M21RJYQP`, decision 2). Always present — a
   * per-repository daemon has a home too; it simply does not own its lock yet.
   */
  home: string;
  /** The service state, as far as this slice observes it. */
  state: ServiceState;
}

/**
 * The states the shared service moves through (specification `01M21RJYQP`,
 * decision 2). `maintenance` arrives with local state (`01M21W8154`) and
 * `draining` with the lifecycle controls (`01M21W800G`); both are spelled now
 * so a `service.json` or a health reply from a later build parses in this one
 * rather than failing.
 *
 * `unresponsive` is never written by a service about itself — it is the
 * verdict an observer reaches about an owner that holds the lock and is not
 * answering. A slow health reply is not that verdict, and never authorizes
 * taking the home over: the lock is the only ownership proof.
 */
export type ServiceState =
  | 'starting'
  | 'ready'
  | 'maintenance'
  | 'draining'
  | 'stopped'
  | 'unresponsive';

/**
 * The atc connection as a daemon-lifetime fact: `lost` means atc was here and
 * went away; `never` means it has not been seen this daemon run. Spelled here
 * because it rides the wire in `TethersResult` (and later the presence event);
 * the daemon's listener carries the same union.
 */
export type AtcWireState = 'never' | 'connected' | 'lost';

/**
 * What `tether` answers with. `noop` is the re-tether of the node already
 * held — a success, so worker restarts are safe; `moved` is an explicit
 * `--retether` that re-pointed an existing tether.
 */
export interface TetherResult {
  node: string;
  agentSessionID: string;
  moved: boolean;
  noop: boolean;
}

/** What `untether` answers with: how many tethers the node held (0 or 1). */
export interface UntetherResult {
  node: string;
  cleared: number;
}

/**
 * One row of `ork tethers`. `state`/`lastMsg` are joined live from the atc
 * session map; both are null — and `verified` false — while the daemon's atc
 * connection is down, because a table nobody can check is kept, not trusted.
 */
export interface TetherListEntry {
  node: string;
  agentSessionID: string;
  createdAt: string;
  state: string | null;
  lastMsg: string | null;
  verified: boolean;
}

/** What `tethers` answers with: the whole table, plus the connection it was read under. */
export interface TethersResult {
  atc: AtcWireState;
  tethers: TetherListEntry[];
}

/**
 * One row of the `presence` server event: a tethered node and the live state
 * of the session working it. `state` is atc's raw vocabulary
 * (`running | needs_you | done | …`), passed through rather than collapsed —
 * the three-way display collapse is the window's ruling, and a daemon that
 * pre-collapsed would be a second place to change when it moves. `lastMsg` is
 * the session's last message line, verbatim from atc; both are shown as text
 * only in the node menu's chip.
 */
export interface PresenceTether {
  node: string;
  state: string;
  lastMsg: string;
}

/** Anything nameable in an `RpcRequest` — the store's ops plus the daemon's own. */
export type RpcOp = ClientOp | DaemonOp;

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
  op: RpcOp;
  /** Positional arguments, matching the OrkClient method signature. */
  args: unknown[];
}

/** What `zoom` answers with: how many windows were pointed at the node. */
export interface ZoomResult {
  delivered: number;
}

/**
 * `details` carries the machine-readable body of a refusal that has one — the
 * build mismatch's two IDs, the running installation and the recovery steps.
 * The message says the same thing in prose; `details` is what an agent
 * branches on without parsing it.
 */
export type RpcResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string; details?: unknown } };

export type ServerEvent =
  /**
   * First frame on every connection that is allowed to have one. `build` is
   * the daemon's build ID, the same one `/health` advertises, and `manifest`
   * is the whole document, so a webview can name the build it is talking to
   * without a second call.
   *
   * A client whose own build differs never receives this frame: it gets
   * `mismatch` and the socket closes.
   */
  | {
      type: 'hello';
      info: OrkInfo;
      snapshot: GraphSnapshot;
      build: string;
      manifest: BuildManifest;
    }
  /**
   * The refusal, in place of `hello`: this client is not the build the daemon
   * is, so it may not attach. The socket closes immediately after.
   *
   * It is a frame rather than a rejected upgrade because a browser WebSocket
   * cannot read the status code of a refused handshake — the page would see an
   * ordinary drop and retry forever with nothing to show the reader. The
   * details are the same ones `/rpc` returns, so both transports refuse with
   * one vocabulary.
   */
  | {
      type: 'mismatch';
      code: BuildMismatchDetails['code'];
      message: string;
      details: BuildMismatchDetails;
    }
  | { type: 'graph'; snapshot: GraphSnapshot }
  /**
   * Point the window at a node: frame it and select it. Raised by `ork zoom`,
   * so an agent holding a ref can put it in front of whoever is watching.
   *
   * It carries an id and a flag, and no description of a camera move. HOW a
   * node gets framed is the canvas's own ruling — the `menu-zoom` camera
   * event — and this event asks for that same move rather than inventing one.
   * It is addressed to webviews only; the daemon does not send it down the
   * unix socket, where nothing draws.
   *
   * `newTab` is `ork zoom --new-tab`: open a fresh tab on the node's
   * neighbourhood and frame it THERE, rather than in the tab on screen
   * (decision `01m12qxf1r` §6). It is here rather than in a second event type
   * because both are the same request — *put this node in front of the
   * reader* — differing only in which canvas answers it, and a daemon that
   * had to choose between two event names would be deciding something that is
   * the webview's to decide. What a neighbourhood is, how deep it goes and
   * where the new tab is rooted are all app-side; the wire carries the ask.
   *
   * Always present, never optional: the flag is what the webview branches on,
   * and an absent one would make "the CLI did not say" indistinguishable from
   * "the CLI said no" at the exact place that distinction stops mattering.
   * The daemon supplies `false` for a caller that omitted it.
   */
  | { type: 'zoom'; id: string; newTab: boolean }
  /**
   * atc-driven follow: the user attached to a tethered session in atc, and
   * every window should show the tab anchored at that session's node —
   * raising it if it exists, spawning it if not.
   *
   * A sibling of `zoom`, not a reuse of it, because the two ask for different
   * things: `zoom` is *frame this node where the reader is* (or in a tab of
   * its own, on the flag), and a follow must NOT frame an existing tab — the
   * reader's camera stays exactly where they left it, and only a freshly
   * spawned tab gets framed. The zoom event cannot express frame-only-if-new,
   * and a flag bent to mean it would make one event carry two contracts.
   *
   * The daemon debounces attaches (filter-then-debounce, trailing) before
   * broadcasting, so a burst of session-cycling lands as one of these. Like
   * `zoom` it is addressed to webviews only; each window applies its own
   * follow toggle, which is why the event carries no opinion about it.
   */
  | { type: 'follow'; id: string }
  /**
   * The whole presence picture: tri-state atc health plus the full tether
   * table. Always the full table, never deltas — it is tiny — and it is
   * transmitted in EVERY state, disconnection included: the window, not the
   * daemon, decides what renders (nothing while `atc` is not `connected`,
   * because a table nobody can check is kept, not trusted).
   *
   * `atc` is a daemon-lifetime fact the windows cannot derive for themselves:
   * `lost` means atc was here and went away, `never` that it has not been
   * seen this daemon run — which is what lets a user who does not run atc see
   * no warning, ever. Broadcast on change, throttled (atc emits
   * `SessionState` on every lastMsg update), and sent once to each window on
   * connect so a late window starts current. Never a graph mutation; nothing
   * about presence ever lands in node files.
   */
  | { type: 'presence'; atc: AtcWireState; tethers: PresenceTether[] }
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
