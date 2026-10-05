import type { GraphSnapshot, NodeSnapshot } from './snapshot.js';
import type { OrkConfig } from './config.js';
import type { BuildManifest, BuildMismatchDetails } from './build.js';

/**
 * What an acquisition answers with: the node it claimed, and the claim.
 *
 * "Acquisition returns the full node ID, owner, and token in human and JSON
 * output" (specification `01M21RJYQP`, decision 5) — the full ID because a
 * claim is taken by ref and a ref is a prefix, and the caller has to be able
 * to say afterwards, unambiguously, which node it holds.
 */
export interface ClaimResult {
  node: NodeSnapshot;
  owner: string;
  token: string;
}

/**
 * What claim inspection answers with. `owner` and `token` are null on a node
 * nothing holds; `token` alone is null on a legacy claim written by the
 * metadata idiom that preceded acquisition.
 */
export interface ClaimInfoResult {
  node: NodeSnapshot;
  owner: string | null;
  token: string | null;
}

/**
 * The machine-readable half of an `ORK_BODY_CONFLICT`, as it rides the RPC
 * error envelope's `details`.
 *
 * The refusal has to carry the current body: a caller that only learned it
 * lost would have to read again to find out what it nearly destroyed, and an
 * editor reconciling a draft needs the competing text in the same breath as
 * the refusal, not one round trip later.
 */
export interface BodyConflictDetails {
  id: string;
  /** The canonical body as it stands. */
  body: string;
  /** The version that body is at — what the next save must expect. */
  bodyVersion: string;
  /** The version the refused save named. */
  expected: string;
}

/**
 * The conflict details carried by an error, or null when it carries none.
 *
 * `details` rides the envelope as `unknown` — it is the machine-readable half
 * of *some* refusal and only the code says which — so the one caller that acts
 * on it rather than printing it needs the shape checked rather than asserted.
 * A draft reconciles against `body` and `bodyVersion` (`01M21W87H9`), and
 * reconciling against a cast that happened to be wrong would put whatever a
 * malformed envelope carried in front of the reader as their node's text.
 *
 * Deliberately structural and not gated on the code: a caller that has already
 * branched on `ORK_BODY_CONFLICT` is asking whether the payload it was
 * promised is really there. The two fields it reconciles against are required;
 * the two it only reports are defaulted rather than fatal.
 */
export function bodyConflictDetails(value: unknown): BodyConflictDetails | null {
  const details = (value as { details?: unknown } | null | undefined)?.details;
  if (details === null || typeof details !== 'object') return null;
  const { id, body, bodyVersion, expected } = details as Record<string, unknown>;
  if (typeof body !== 'string' || typeof bodyVersion !== 'string') return null;
  return {
    id: typeof id === 'string' ? id : '',
    body,
    bodyVersion,
    expected: typeof expected === 'string' ? expected : '',
  };
}

/** What a release answers with: the node, who held it, and whether it was forced. */
export interface ReleaseResult {
  node: NodeSnapshot;
  owner: string | null;
  forced: boolean;
}

/**
 * Wire protocol for the daemon's data plane — the sole data plane for every
 * client (design decision 15). RPC rides POST /rpc; events ride WebSocket.
 */

/** What a client learns about a repository it opened. Rides `repo.snapshot`. */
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
  // The four claim operations (`01M21W853G`). They are `ClientOp`s and not
  // daemon ops because they are questions about one graph and nothing else:
  // the store answers them, the elected service routes them by handle to the
  // one context that owns that graph's queue, and the in-process seam answers
  // them the same way for library and test callers.
  'claim',
  'claimInfo',
  'release',
  'forceRelease',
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
export const GLOBAL_OPS = [
  // The whole home's tether table, in one answer. It stays global while
  // `tether` and `untether` became repository-qualified, and that is the shape
  // of the thing: there is one atc listener for the home and one table under
  // it, so "which sessions are working what" is a question about the machine,
  // not about the repository the asker happens to stand in. Each row names its
  // registration, so a reader can still tell one clone's node from another's.
  'tethers',
  'ui.credentials',
  // The arrangement: what is open, which repository is selected, and the
  // window preferences every repository shares. Global, and global here means
  // something specific — "global preferences and application state use
  // distinct global operations and **reject** a repository handle instead of
  // interpreting it as current selection" (specification `01M21RJYQP`,
  // decision 4). A handle is a capability on one graph; the selection is a
  // fact about a window, and reading one as the other is how a preference ends
  // up stored against whichever repository happened to be in front.
  'state.read',
  'state.patch',
] as const;

/**
 * The per-repository arrangement: one repository's tabs and how its graph is
 * drawn.
 *
 * Daemon ops rather than `ClientOp`s, because there is no store behind them —
 * a repository view is a local-state row, not graph data, and `DirectClient`
 * has no SQLite to answer them from. They are the one daemon family that
 * *requires* a handle: a view belongs to a registration, and the handle is how
 * a session names one it is entitled to. The registration is taken from the
 * handle and never from an argument, so a session cannot write another
 * repository's tabs by naming its ID.
 */
export const VIEW_OPS = ['view.read', 'view.write'] as const;

/**
 * The tether surface that names a repository: acquiring one, and clearing one.
 *
 * Handle-requiring daemon ops, for exactly the reason the view ops are. A
 * tether is "a machine-local association of an ATC agent-session UUID with a
 * **repository-qualified** node" (specification `01M21RJYQP`, decision 1), and
 * the registration comes off the handle rather than out of an argument — two
 * independent clones hold nodes with identical IDs, and a tether op that
 * trusted an argument would be a way to bind one repository's worker to the
 * other repository's node.
 *
 * They are not `ClientOp`s: no store answers them, the table is local state,
 * and the resolution of an atc session id to its durable UUID needs the
 * daemon's one listener. They are not `GLOBAL_OPS` either, because a global op
 * *rejects* a handle and these two require one.
 */
export const TETHER_OPS = ['tether', 'untether'] as const;

/**
 * Explicit navigation: `ork zoom`, pointing the open window at a node.
 *
 * The third handle-requiring daemon family, and it became one with the
 * follow ticket (`01M21W893A`). "Explicit zoom carries the CLI's repository
 * handle and full resolved node ID" (specification `01M21RJYQP`, decision 8),
 * for the reason the tether ops carry one: a node ID is not an identity, two
 * clones hold matching IDs, and a window told to navigate to a bare ID would
 * have to guess which graph it belongs to. The registration comes off the
 * handle and never out of an argument.
 *
 * It was a `GLOBAL_OP` before, which was the shape of a daemon that served one
 * repository. A global op *rejects* a handle; this one requires one.
 */
export const NAV_OPS = ['zoom'] as const;

/**
 * The two operations a repository below format 3 still answers.
 *
 * Handle-requiring daemon ops, like the view, tether and navigation families,
 * and for a reason peculiar to them: they are the operations whose *whole
 * point* is that the graph cannot be served yet. A `ClientOp` is a question
 * the store answers, and the store this addresses is one this build declines
 * to read as a graph at all — so these are answered by the daemon, off the
 * fence document and the branch's own stamp, and `DirectClient` never sees
 * them.
 *
 * `migration.status` says what the repository is and what has been done to it:
 * the observed format, the fence if there is one, and the migration ID it
 * names. `migration.start` runs the repository-scoped maintenance decision 9
 * describes, inside the already elected ready service, against the one
 * repository the handle names — and leaves every other repository serving.
 *
 * They are *not* refused by the migrate-required state, which is what makes
 * migrate-required an addressable condition rather than a dead end.
 */
export const MIGRATION_OPS = ['migration.status', 'migration.start'] as const;

/**
 * The whole-home cutover: the one-time conversion of this Ork home from
 * per-repository daemons and Git-stored presentation to the shared service.
 *
 * A daemon op with no handle at all, and it is the only op in the protocol
 * that is neither refused by whole-home maintenance nor able to run without
 * it. Both halves matter:
 *
 * - **No handle**, because its subject is the home. It opens the repositories
 *   it converts itself, under an internal session, so there is nothing for a
 *   caller to name and a handle offered here is rejected the way a global op
 *   rejects one.
 * - **Admitted during maintenance**, because a cutover interrupted between
 *   checkpoints leaves the home in maintenance across restarts, and the
 *   resume that finishes it is this same op. "Expose migration status, resume,
 *   and recovery inspection without normal graph admission" (decision 9) — an
 *   op refused by the state it exists to leave would be a home with no way out
 *   of it.
 *
 * `migration.start` beside it is the *later* import: one repository, inside an
 * already ready service. This one is the initial batch and it is a different
 * shape — it takes the whole home into maintenance, imports the legacy
 * application's state once, and admits nothing until every declared repository
 * has published.
 */
export const CUTOVER_OPS = ['cutover.start'] as const;

/**
 * The session surface: how a client becomes a client at all.
 *
 * `session.open` validates the exact build and answers with a cryptographically
 * random session ID and the daemon's epoch; every later request names that ID,
 * and the handles a session takes out die with it. `session.close` invalidates
 * it immediately rather than waiting for expiry (specification `01M21RJYQP`,
 * decision 4). `session.open` needs no session of its own, for the obvious
 * reason; the other two name the session they are about.
 *
 * `session.heartbeat` is the keep-alive: a session expires after
 * `SESSION_EXPIRY_MS` without authenticated RPC *or* heartbeat, so a client
 * that is doing nothing — a CLI awaiting a long operation, a window nobody is
 * typing in — says so every `SESSION_HEARTBEAT_MS` rather than being expired
 * out from under work it is still waiting for. Any authenticated request is a
 * heartbeat too; this op exists for the client that has none to send.
 */
export const SESSION_OPS = ['session.open', 'session.close', 'session.heartbeat'] as const;

/**
 * The repository surface: how a session reaches one graph.
 *
 * `repo.open` resolves the invoking checkout with Git, registers the
 * repository at a verified filesystem incarnation, takes the repository lock,
 * builds the context, and answers with an opaque handle bound to epoch,
 * session, registration and incarnation. `repo.close` gives one back.
 */
export const REPO_OPS = ['repo.open', 'repo.close'] as const;

/**
 * Ops the daemon answers **itself**: the global ones above, plus the session
 * and repository surfaces that make an ordinary graph op addressable at all.
 */
export const DAEMON_OPS = [
  ...GLOBAL_OPS,
  ...SESSION_OPS,
  ...REPO_OPS,
  ...VIEW_OPS,
  ...TETHER_OPS,
  ...NAV_OPS,
  ...MIGRATION_OPS,
  ...CUTOVER_OPS,
] as const;
export type DaemonOp = (typeof DAEMON_OPS)[number];
export type GlobalOp = (typeof GLOBAL_OPS)[number];
export type SessionOp = (typeof SESSION_OPS)[number];
export type RepoOp = (typeof REPO_OPS)[number];
export type ViewOp = (typeof VIEW_OPS)[number];
export type TetherOp = (typeof TETHER_OPS)[number];
export type NavOp = (typeof NAV_OPS)[number];
export type MigrationOp = (typeof MIGRATION_OPS)[number];
export type CutoverOp = (typeof CUTOVER_OPS)[number];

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

// ── the control surface ───────────────────────────────────────────────────
//
// Health and stop are the two controls that answer in every state that has a
// listener, and across an ordinary build mismatch (specification
// `01M21RJYQP`, decision 4). They are versioned separately from the ordinary
// protocol precisely because they are what a client of the *wrong* build uses
// to diagnose and undo the drift: the op table changes with a build, and
// these may not without saying so.

/** The control version this build speaks. */
export const CONTROL_VERSION = 1;

/** Where the controls live: `/control/v<version>/<name>`, on both transports. */
export const CONTROL_PREFIX = '/control';

export function controlRoute(name: 'health' | 'stop', version: number = CONTROL_VERSION): string {
  return `${CONTROL_PREFIX}/v${version}/${name}`;
}

/**
 * The version and name out of a control path, or null when it is not one.
 *
 * It answers for versions this build does not speak, which is the whole point:
 * an unknown control version must be refused *clearly*, and that means
 * recognizing it as a control request first rather than answering 404.
 */
export function controlVersionOf(pathname: string): { version: number; name: string } | null {
  const match = /^\/control\/v(\d+)\/([a-z-]+)$/.exec(pathname);
  if (match === null) return null;
  return { version: Number(match[1]), name: match[2]! };
}

/** Service draining; start again after the owner releases its locks. */
export const ORK_DRAINING = 'ORK_DRAINING';

/**
 * The home is in whole-home maintenance — fresh initialization of local
 * state, a schema-only upgrade, or the initial cutover — and ordinary requests
 * are not admitted until it is ready. Health and stop still answer.
 */
export const ORK_SERVICE_MAINTENANCE = 'ORK_SERVICE_MAINTENANCE';

/** The intentional-stop sequence could not be persisted. */
export const ORK_CONTROL_STORAGE = 'ORK_CONTROL_STORAGE';

/**
 * Local state cannot be used: unopenable, corrupt, foreign, or holding a
 * ledger this build cannot make sense of.
 *
 * Named in the specification (`01M21RJYQP`, decision 6) for every local-state
 * refusal that is not a *newer* schema. It is also what a local-state failure
 * after ready answers with, and that one changes no service state: already
 * open repository contexts go on working and only local state is refused.
 */
export const ORK_LOCAL_STATE_UNAVAILABLE = 'ORK_LOCAL_STATE_UNAVAILABLE';

/**
 * The ledger holds a step name this build's ladder lacks: the database was
 * written by a later build.
 *
 * Distinct from ORK_LOCAL_STATE_UNAVAILABLE because the remedy is different
 * and an agent has to branch on it — nothing here is corrupt, and the fix is
 * to run the installation that wrote it rather than to recover anything.
 */
export const ORK_SQLITE_SCHEMA_UNSUPPORTED = 'ORK_SQLITE_SCHEMA_UNSUPPORTED';

/**
 * The data branch is older than format 3: it must be converted before this
 * build will serve ordinary graph operations on it.
 *
 * Not an error about the client and not corruption — the repository is intact
 * and the remedy is one command — so the message **names that command**
 * (`migrateCommandFor`), which is the whole difference between this and
 * `ORK_GRAPH_FORMAT_UNSUPPORTED`. An agent branches on the code; a human runs
 * the line it printed.
 *
 * A repository refusing with this still answers `info`, `migration.status`
 * and `migration.start` on the same handle (specification `01M21RJYQP`,
 * decision 2).
 */
export const ORK_MIGRATE_REQUIRED = 'ORK_MIGRATE_REQUIRED';

/**
 * The data branch is stamped past this build: it was written by a newer ork.
 *
 * The mirror image of `ORK_MIGRATE_REQUIRED` and deliberately a different
 * code, because there is no command that fixes it. Migrating backwards is the
 * one thing the format stamp exists to prevent, so the only remedy is running
 * the installation that wrote the data.
 */
export const ORK_GRAPH_FORMAT_UNSUPPORTED = 'ORK_GRAPH_FORMAT_UNSUPPORTED';

/**
 * The data branch is a server-authority graph (format 4, requiring the
 * `server-authority` capability): its one writer is an Ork API service, and a
 * local entrypoint must route to that service rather than open the branch.
 *
 * Distinct from `ORK_GRAPH_FORMAT_UNSUPPORTED` because the remedy differs: not
 * a newer build, but a remote route. Neither code claims that the stamp has
 * fenced any process — it only refuses the opener that reads it.
 */
export const ORK_SERVER_AUTHORITY_REQUIRED = 'ORK_SERVER_AUTHORITY_REQUIRED';

/**
 * A maintenance fence is present on the repository's common directory.
 *
 * "Its existence always denies ordinary repository admission, including when
 * the phase says publication complete. Only the maintenance owner named in the
 * fence may resume automatically; a different home reports migration-incomplete
 * and directs recovery through that home" (decision 9).
 *
 * So this is what *every* ordinary open of a fenced repository gets, from the
 * owning home and from any other, and the message is what differs: the owner
 * is named either way, and only the owner is told it may resume.
 */
export const ORK_MIGRATION_INCOMPLETE = 'ORK_MIGRATION_INCOMPLETE';

/**
 * Returned by the legacy endpoint responder while the cutover is running.
 *
 * The one code in this table that never comes from the ork service. It is
 * answered at a *retired* address — the per-repository socket an old daemon
 * bound, `<common>/ork/ork.sock` — by a responder the cutover stands up for
 * exactly as long as whole-home maintenance lasts (decision 9).
 *
 * It exists because an empty socket path is not a refusal: an inherited client
 * would read `ECONNREFUSED` as "no daemon here" and start the old one, which
 * is the single writer the cutover is in the middle of excluding. So the
 * address answers, and what it says is "upgrade" rather than "try again".
 *
 * Its window is bounded on both sides. Before it, quiescence: nothing may be
 * listening there or the cutover blocks. After it, the format gate: the branch
 * is at format 3 and a fresh old client refuses on its own, which is why the
 * responder is removed at `ready` and not one step earlier.
 */
export const ORK_UPGRADE_REQUIRED = 'ORK_UPGRADE_REQUIRED';

/**
 * An application-state patch whose references do not hold: an open-list entry
 * naming a registration or legacy recent that is not there, or a selected
 * entry that is not in the open list.
 *
 * "The local-state module validates the reference on every open-list write and
 * refuses a dangling one" (specification `01M21RJYQP`, decision 6). It is its
 * own code rather than ORK_BAD_REQUEST because the request was well formed:
 * what failed is a fact about this home's tables, and the remedy — reopen the
 * repository, or drop the entry — is different from fixing a typo.
 */
export const ORK_STATE_REFERENCE = 'ORK_STATE_REFERENCE';

/**
 * A tab snapshot in a shape this build cannot read.
 *
 * On the way in it means the caller sent one; on the way out it means the row
 * holds one a later build wrote. Either way the stored document is preserved —
 * "unknown shapes are preserved for diagnosis and refused rather than silently
 * erased" — and the refusal carries what was found so the shape can be
 * diagnosed rather than guessed at.
 */
export const ORK_VIEW_UNSUPPORTED = 'ORK_VIEW_UNSUPPORTED';

/**
 * This agent session already holds a tether to a different node.
 *
 * The session side of first-wins, and the guard that matters most in practice:
 * `$ATC_SESSION_ID` is inherited by subagents, so a stray subagent tethering
 * its own work would silently re-point its parent's tether. The refusal names
 * the repository and node currently held, and `--retether` is the explicit
 * escape (specification `01M21RJYQP`, decision 8).
 */
export const ORK_TETHERED = 'ORK_TETHERED';

/**
 * The target node already carries another session's tether.
 *
 * The node side of first-wins. It is a *different* refusal from
 * `ORK_TETHERED` because it has a different remedy: `--retether` does not help
 * — the node's holder must let it go (or be reconciled away when it exits)
 * before anyone else can take it. "A --retether to a node owned by another
 * session fails and preserves both existing bindings", which is why this is
 * raised inside the same transaction that would have written, and why nothing
 * is written when it is.
 */
export const ORK_TETHER_HELD = 'ORK_TETHER_HELD';

/**
 * A control version this build does not speak.
 *
 * Not in the specification's identifier table, which names the rejections
 * *ordinary operations* return; the refusal it fixes — "a future incompatible
 * control version must refuse clearly and direct the user to the running
 * installation's controls" — had no identifier of its own. It carries the
 * running installation, because that is the thing the caller must go and use.
 */
export const ORK_CONTROL_VERSION = 'ORK_CONTROL_VERSION';

/**
 * A stop naming an epoch that is not the running service's.
 *
 * Also an addition to that table: "a control-v1 stop request names the epoch
 * and asks for graceful stop; stale epochs fail" needs a code an agent can
 * branch on, and answering ORK_BAD_REQUEST would make a stale epoch — which
 * means *the service you meant to stop has already been replaced* — read as a
 * typo.
 */
export const ORK_CONTROL_EPOCH = 'ORK_CONTROL_EPOCH';

/**
 * A missing, expired or closed logical session.
 *
 * Every ordinary request names a session (specification `01M21RJYQP`, decision
 * 4); one that names none, or names one this daemon has never issued or has
 * already invalidated, is refused before anything is dispatched. An
 * expired-session rejection *before admission* is definitive — nothing
 * happened — which is why it is a code of its own and not an unknown outcome.
 */
export const ORK_SESSION_INVALID = 'ORK_SESSION_INVALID';

/**
 * A missing, foreign, expired or invalidated repository handle.
 *
 * A handle is a capability, not an identity: it belongs to one session, one
 * registration, one incarnation and one daemon epoch, and it stops being valid
 * the moment any of those does. Reusing another session's handle is refused
 * with the same code as inventing one, because from the daemon's side they are
 * the same mistake.
 */
export const ORK_HANDLE_INVALID = 'ORK_HANDLE_INVALID';

/**
 * The client attached to an event stream that has since been replaced.
 *
 * A session permits one active event WebSocket generation: attaching a
 * replacement invalidates the older stream *before it can deliver* anything
 * else (specification `01M21RJYQP`, decision 4). The old stream is told in
 * these words and then closed, so a client that reconnected and is still
 * holding the first socket learns why rather than seeing an unexplained drop.
 */
export const ORK_STREAM_SUPERSEDED = 'ORK_STREAM_SUPERSEDED';

/**
 * A subscription command arrived on an event stream that has not attached.
 *
 * "The WebSocket begins with an authenticated `session.attach` exchange and
 * acknowledges its stream generation before accepting subscription commands."
 * Before that exchange the socket is authenticated to the transport and to
 * nothing else: it names no session, so nothing it asks for can be checked
 * against one.
 */
export const ORK_NOT_ATTACHED = 'ORK_NOT_ATTACHED';

/**
 * A mutation was sent and no answer came back: the outcome is unknown.
 *
 * The one class that is neither a rejection nor a completion. "Once sent, a
 * timeout or lost connection is unknown unless a definitive rejection was
 * received. Never automatically replay a mutation" — so the CLI exits 3, says
 * what to inspect, and sends nothing again. A request ID is correlation, not a
 * receipt: nothing deduplicates on it, and state equality is not proof that a
 * particular command ran.
 */
export const ORK_UNKNOWN_OUTCOME = 'ORK_UNKNOWN_OUTCOME';

/**
 * A navigation the daemon delivered and heard no result for within 5 seconds.
 *
 * The second unknown class, and the other exit status 3. Produced by the
 * navigation exchange (`01M21W893A`); declared here with its sibling because
 * the exit-status mapping is one rule about both.
 */
export const ORK_UNKNOWN_DELIVERY = 'ORK_UNKNOWN_DELIVERY';

/** No authenticated UI session to deliver to. */
export const ORK_NO_UI = 'ORK_NO_UI';

/**
 * The window took the navigation and declined to perform it, with a reason.
 *
 * Not in the specification's identifier table, and deliberately added beside
 * the two that are: the table names what the *daemon* answers, and decision 8
 * gives the UI three answers of its own — "navigated, refused with a reason,
 * or target invalid". A refusal that came back as a bare success would make
 * `ork zoom` report a move that did not happen, and one that came back as
 * `ORK_NO_UI` would send an agent to open a window that is already open.
 *
 * Refused is about the *repository*: it is unavailable, its Open was refused,
 * or this window cannot reach it. The remedy is the reason it carries.
 */
export const ORK_NAV_REFUSED = 'ORK_NAV_REFUSED';

/**
 * The window reached the target repository and its graph does not hold that
 * node — archived away, or gone in a sync since the ref was resolved.
 *
 * Distinct from `ORK_NAV_REFUSED` because the remedy differs: this one is a
 * stale ref, not an unavailable repository. Either way the view the reader is
 * looking at is left exactly as it was.
 */
export const ORK_NAV_TARGET_INVALID = 'ORK_NAV_TARGET_INVALID';

/**
 * This service opened no loopback listener, so it has no UI credentials to
 * hand over — it was started with `--no-ui`.
 *
 * Distinct from ORK_NO_UI, which is *nobody is watching*: this one is *there
 * is nowhere for anybody to watch from*, and the remedy is to start the
 * service without that flag rather than to open a window.
 */
export const ORK_NO_UI_LISTENER = 'ORK_NO_UI_LISTENER';

/**
 * The two unknown classes, as a predicate.
 *
 * "CLI process exit statuses: 0 for completed, 1 for every rejected or failed
 * outcome and for usage errors, and 3 for the two unknown classes. The
 * identifier, not the exit status, is the precise signal."
 */
export function isUnknownOutcome(code: string | null | undefined): boolean {
  return code === ORK_UNKNOWN_OUTCOME || code === ORK_UNKNOWN_DELIVERY;
}

/** Exit status for an outcome nobody can name: neither done nor refused. */
export const EXIT_UNKNOWN = 3;

/**
 * How often a client says it is still there, and how long the daemon waits
 * before it decides one is not (specification `01M21RJYQP`, decision 4).
 *
 * Four heartbeats' grace, deliberately: a client that misses one because the
 * machine slept or a Git child hogged the loop keeps its handles, and a client
 * that has actually gone away is reaped inside a minute.
 */
export const SESSION_HEARTBEAT_MS = 15_000;
export const SESSION_EXPIRY_MS = 60_000;

/**
 * The registration's identity is missing or no longer matches: the common
 * directory was replaced, moved, or removed under a running daemon.
 *
 * Nothing transfers. The registration is marked unavailable, its handles are
 * invalidated, and reaching the new directory takes an explicit Open, which
 * creates a *new* registration (specification `01M21RJYQP`, decision 3).
 */
export const ORK_REPO_UNAVAILABLE = 'ORK_REPO_UNAVAILABLE';

/**
 * The repository lock at that common directory is held by another Ork home's
 * service, so this one may not open it.
 *
 * One lock at each common directory is what keeps two homes from becoming two
 * writers of one graph. It is never stolen and never waited on: the refusal
 * names the file, and the remedy is to stop the other home's service.
 */
export const ORK_REPO_OWNED_ELSEWHERE = 'ORK_REPO_OWNED_ELSEWHERE';

/**
 * The platform cannot supply the incarnation fingerprint's continuity fields.
 *
 * Registration fails rather than weakening validation to path equality: a
 * fingerprint that is only a path cannot tell a replaced directory from the
 * original, which is the one thing it exists to do (specification
 * `01M21RJYQP`, decision 3).
 */
export const ORK_REPO_IDENTITY_UNSUPPORTED = 'ORK_REPO_IDENTITY_UNSUPPORTED';

/**
 * The repository's graph could not be loaded, so ordinary operations on it are
 * refused until one can be.
 *
 * It is not `ORK_REPO_UNAVAILABLE`, and the difference is the whole point: the
 * directory is still the one that was registered, so **handles stay valid**,
 * the registration is untouched, and nothing has to be reopened. What failed
 * is reading the graph out of it — a store reload that threw, or a Git
 * operation that left the branch in a state this build cannot parse. The
 * message carries the recorded reason, subscribers are told, and the next
 * acquisition, watcher event or explicit Open retries the load: `failed` is
 * not sticky across a successful reload (specification `01M21RJYQP`,
 * decision 2's repository-state table, and decision 3).
 */
export const ORK_REPO_FAILED = 'ORK_REPO_FAILED';

/**
 * How long after its last pin a repository context is evicted.
 *
 * "An active operation, graph/count subscription, or verified live tether pins
 * its context. A handle alone does not. After the final pin ends, evict the
 * store/cache/watcher after 30 seconds" (specification `01M21RJYQP`,
 * decision 3). Thirty seconds is long enough that a burst of CLI commands
 * against one repository reuses one warm store, and short enough that a
 * repository nobody is using stops holding a lock another home may want.
 *
 * Eviction releases *resources*, never identity: the registration, its
 * local-state rows, the stable lock file and every handle's registration
 * binding all survive it.
 */
export const REPO_EVICTION_MS = 30_000;

/**
 * A repository's state, as far as the states an open context moves between go.
 *
 * Four of them now. `ready` and `failed` are the two a format-3 repository
 * moves between. `migrate-required` is the third, and it is a state rather
 * than a bare refusal because decision 2's table gives it a **handle**: "open
 * returns a handle usable only for info, migration status, and migration
 * start; ordinary operations are rejected". A condition that hands back a
 * handle and answers three operations is a context that exists, and a
 * subscriber watching a repository being converted is owed the transition.
 *
 * `maintenance` is the fourth, and it is the state a repository is in while
 * *this* home converts it: "the existing service owner runs maintenance inside
 * itself, closes admission for only the target batch, drains that batch, and
 * acquires its repository locks ... The service keeps unrelated ready
 * repositories available" (decision 9). It is a live context refusing, which
 * is exactly what closed admission for one target looks like from outside.
 *
 * The remaining rows of that table — `unopened`, `owned-elsewhere`,
 * `unavailable` — are conditions of a repository with no live context, and
 * they stay refusal codes.
 */
export type RepoState = 'ready' | 'failed' | 'migrate-required' | 'maintenance';

/**
 * Why a service stopped, as the durable marker records it.
 *
 * `graceful` and `force` are the two intentional stops; `startup-failure` is a
 * service that could not finish starting. The chassis treats all three the
 * same way — no automatic restart until an explicit Reconnect — which is why
 * they are one marker and not two (specification `01M21RJYQP`, decision 2).
 */
export type StopKind = 'graceful' | 'force' | 'startup-failure';

/**
 * The intentional-stop sequence, durably recorded in service diagnostics.
 *
 * `sequence` is the whole contract for a reader: an already-open UI remembers
 * the value it last saw and stays disconnected once it changes, including when
 * the notification was lost. It counts up across restarts — a fresh service
 * carries the marker forward untouched, because a marker that vanished on
 * restart would let a UI conclude nothing had happened.
 */
export interface StopMarker {
  sequence: number;
  kind: StopKind;
  /** ISO 8601: when the marker was recorded. */
  at: string;
  /** Why, for a startup failure; null for an ordinary stop. */
  reason: string | null;
  /** What asked for it — a control caller, or the native host. */
  by: string | null;
}

/**
 * What is still owed when the service is asked to stop: accepted operations
 * that have not answered, and local-state commits that have not landed.
 *
 * `commits` is zero until local state exists (`01M21W8154`); the field is
 * carried now because drain progress is reported against both.
 */
export interface PendingCounts {
  operations: number;
  commits: number;
}

/**
 * The control-v1 health reply: everything a client needs in order to say what
 * this service is and whether it may talk to it — answered in every state
 * that has a listener, and regardless of build.
 */
/** A local-state migration that failed, as control health reports it. */
export interface LocalStateMigrationHold {
  /** `fresh` for an initialization, `upgrade` for a schema-only upgrade. */
  kind: string;
  /** The migration ID, which is also its directory under `<home>/migrations/`. */
  migration: string;
  /** The phase it stopped in. */
  phase: string;
  /** Why it stopped. */
  error: string;
}

export interface ControlHealth {
  ok: true;
  /** The control version this reply speaks. */
  control: number;
  /** The service epoch: fresh on every start, and what a stop must name. */
  epoch: string;
  build: string;
  state: ServiceState;
  pid: number;
  /** ISO 8601 process start time, as the process reports itself. */
  startedAt: string;
  /**
   * The kernel's own process start time, `SECONDS.MICROSECONDS`, recorded at
   * election — what a force-stop compares against the PID so a reused number
   * is never signalled by mistake. Null where it could not be read.
   */
  startTime: string | null;
  /** The canonical Ork home this service owns. */
  home: string;
  /** Which installation this service is running from. */
  installation: string;
  /** The graph format this build serves. */
  graphFormat: number;
  /**
   * The local-state schema, as the set of ledger step names this build knows.
   * Empty until local state lands (`01M21W8154`); the field is the contract.
   */
  localStateSchema: string[];
  /**
   * The local-state migration holding this home in maintenance, and why.
   *
   * Null in the ordinary case, including while a migration is running: it is
   * set only where one *failed* and this home stays in maintenance until
   * explicit recovery (specification `01M21RJYQP`, decisions 2 and 6). It is
   * how an operator learns which phase stopped and what stopped it without
   * reading the record out of Ork home by hand.
   */
  localStateMigration: LocalStateMigrationHold | null;
  /** The intentional-stop sequence, or null where this home has never stopped. */
  stop: StopMarker | null;
  pending: PendingCounts;
  socket: string;
  repo: string | null;
}

/** A control-v1 stop: name the epoch you mean to stop. */
export interface ControlStopRequest {
  epoch: string;
  /** Who is asking, for the marker. */
  by?: string;
}

/** What a control-v1 stop answers with, once the marker is durable. */
export interface ControlStopResult {
  ok: true;
  control: number;
  /** False when the service was already draining: idempotent, not a refusal. */
  accepted: boolean;
  epoch: string;
  state: ServiceState;
  stop: StopMarker;
  pending: PendingCounts;
}

/** How both controls shape a refusal. */
export interface ControlError {
  ok: false;
  control: number;
  error: { code: string; message: string; details?: unknown };
}

/**
 * The atc connection as a daemon-lifetime fact: `lost` means atc was here and
 * went away; `never` means it has not been seen this daemon run. Spelled here
 * because it rides the wire in `TethersResult` (and later the presence event);
 * the daemon's listener carries the same union.
 */
export type AtcWireState = 'never' | 'connected' | 'lost';

/**
 * What `tether` answers with. `noop` is the re-tether of the binding already
 * held — a success, so worker restarts are safe; `moved` is an explicit
 * `--retether` that re-pointed an existing tether.
 *
 * `registration` is the repository the binding is qualified by, taken off the
 * handle the request carried and never out of an argument.
 */
export interface TetherResult {
  node: string;
  registration: string;
  agentSessionID: string;
  moved: boolean;
  noop: boolean;
  /**
   * Whether a settled atc snapshot has confirmed the session behind this
   * tether. A tether acquired against a connected listener starts verified —
   * the acquisition resolved the session against atc's current map, which is
   * exactly what verification means — and every tether read back after a
   * restart starts unverified until the next settled snapshot.
   */
  verified: boolean;
}

/** What `untether` answers with: how many tethers that repository's node held (0 or 1). */
export interface UntetherResult {
  node: string;
  registration: string;
  cleared: number;
}

/**
 * One row of `ork tethers`. `state`/`lastMsg` are joined live from the atc
 * session map; both are null — and `verified` false — while the daemon's atc
 * connection is down, because a table nobody can check is kept, not trusted.
 *
 * The rows span every registration this home knows, so each names its own:
 * `registration` is the identity, `repo` its display name, and `node` is only
 * unique beside the two of them. `unusable` is why this tether cannot be
 * followed — the repository was replaced, or its directory is gone — and null
 * when nothing is wrong; a tether with one is retained, never deleted, because
 * retargeting it is the reader's call.
 */
export interface TetherListEntry {
  node: string;
  registration: string;
  repo: string;
  agentSessionID: string;
  createdAt: string;
  state: string | null;
  lastMsg: string | null;
  verified: boolean;
  unusable: string | null;
}

/** What `tethers` answers with: the whole home's table, plus the connection it was read under. */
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
  /**
   * The registration the tether is qualified by.
   *
   * A node ID alone does not name a node: two independent clones hold matching
   * IDs, and a window drawing a dot on every node whose ID appears in this
   * table would light up the wrong canvas ("so that matching node IDs do not
   * alias drafts or tethers", decision 3). The window matches this against the
   * repository it has selected and ignores the rest.
   */
  registration: string;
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
  /**
   * The request correlation ID. Correlation only, never a durable receipt: a
   * lost reply is unknown whether or not the daemon saw this ID, and nothing
   * deduplicates on it (specification `01M21RJYQP`, decision 4).
   */
  id?: string;
  /**
   * The logical session this request belongs to, from `session.open`. A
   * session credential: never logged, on either side.
   */
  session?: string;
  /**
   * The repository handle an ordinary graph operation is addressed to, from
   * `repo.open`. Global operations reject one instead of reading it as a
   * current selection.
   */
  handle?: string;
}

/** What `session.open` answers with. */
export interface SessionOpenResult {
  /** Cryptographically random, and treated as a credential. */
  session: string;
  /** The daemon epoch this session — and every handle it takes — is bound to. */
  epoch: string;
  build: string;
  /**
   * How often to heartbeat, and how long silence is tolerated for.
   *
   * Handed over at open rather than hard-coded on both sides: a client
   * heartbeats what the service it is actually talking to asked for, so the
   * two cannot drift.
   */
  heartbeatMs: number;
  expiryMs: number;
}

/**
 * What `session.heartbeat` answers with: the session is still this service's,
 * and here is how long it has if it says nothing further.
 *
 * The cadence rides on the reply rather than being a number both sides
 * hard-code, so a client that heartbeats what it is told cannot drift from a
 * daemon that changed its mind.
 */
export interface SessionHeartbeatResult {
  session: string;
  epoch: string;
  /** How often to say this. */
  heartbeatMs: number;
  /** How long without a word before this session is expired. */
  expiryMs: number;
}

/** What `session.close` answers with: whether it was there, and what went with it. */
export interface SessionCloseResult {
  closed: boolean;
  handles: number;
}

/**
 * The UI's loopback endpoint, as `ui.credentials` hands it over.
 *
 * Both fields are credentials. The bearer never appears in health output, in a
 * log line, or in any URL a client displays; it crosses the private socket
 * once, to the process that is about to open the window (specification
 * `01M21RJYQP`, decisions 2 and 4).
 */
export interface UiCredentials {
  port: number;
  token: string;
  /** The build the caller must match to use them. */
  build: string;
  /** The canonical Ork home this service owns. */
  home: string;
}

/**
 * A repository's incarnation fingerprint: the filesystem continuity fields
 * that distinguish *this* directory from another one at the same path.
 *
 * Text, all three. They are identifiers, they exceed what a double holds on
 * some filesystems, and nothing ever does arithmetic on them.
 */
export interface RepoIncarnation {
  device: string;
  inode: string;
  /** High-resolution birth time, in nanoseconds since the epoch. */
  birth: string;
}

/** Who a registration says a repository is. */
export interface RepoRegistration {
  /** The random registration ID local state keys everything on. */
  id: string;
  /** The canonical, symlink-resolved Git common directory. */
  commonDir: string;
  incarnation: RepoIncarnation;
  /** The checkout that last resolved to this registration. */
  checkout: string;
  displayName: string;
  availability: 'available' | 'unavailable';
}

/** What `repo.open` answers with. */
export interface RepoOpenResult {
  /** The daemon-issued opaque handle: epoch, session, registration, incarnation. */
  handle: string;
  session: string;
  epoch: string;
  registration: RepoRegistration;
  info: OrkInfo;
  availability: RepoRegistration['availability'];
  /**
   * Whether this repository's graph can be served right now.
   *
   * An Open of a repository whose graph will not load still answers with a
   * handle — handles stay valid in `failed`, and a client with none could not
   * ask for the retry that clears it — so the state has to be on the reply.
   * `reason` carries what the load said, and is null while it is `ready`.
   */
  state: RepoState;
  reason: string | null;
}

/**
 * Which canvas a navigation asks for: the one on screen, or a tab of its own.
 *
 * "Navigation commands … carry a daemon-issued navigation ID, registration,
 * full node ID, and the form (plain or new-tab)" (specification `01M21RJYQP`,
 * decision 4). `plain` selects and frames the node in the target tab through
 * the existing camera intent; `new-tab` uses the anchored-tab rule — reuse the
 * first tab in strip order anchored at the node, otherwise create one.
 */
export type NavigationForm = 'plain' | 'new-tab';

/**
 * What the window did with a navigation, in its own words.
 *
 * "The UI replies with a navigation result naming that ID: navigated, refused
 * with a reason, or target invalid" (decision 4). Three answers rather than a
 * boolean, because the two failures have different remedies: `refused` is
 * about the repository (unavailable, replaced, its Open refused) and `invalid`
 * is about the node (the graph does not hold it). A window that answers either
 * has left the reader's view exactly as it found it.
 */
export type NavigationOutcome = 'navigated' | 'refused' | 'invalid';

/**
 * What `zoom` answers with: the navigation it issued, and what the window did.
 *
 * Not a delivery count any more. A count could only ever say how many windows
 * were *told* — "reporting how many were told is honest; reporting how many
 * obeyed would not be" — and the navigation result is the window saying what
 * it did, which is the thing the count was standing in for.
 */
export interface ZoomResult {
  /** The daemon-issued ID this navigation was carried under. */
  navigation: string;
  outcome: NavigationOutcome;
  /** Why, for the two outcomes that are not `navigated`. Null otherwise. */
  reason: string | null;
}

/**
 * `details` carries the machine-readable body of a refusal that has one — the
 * build mismatch's two IDs, the running installation and the recovery steps.
 * The message says the same thing in prose; `details` is what an agent
 * branches on without parsing it.
 */
export type RpcResponse =
  /**
   * `sequence` is the repository graph sequence this answer was served at,
   * present on every reply routed to a repository context.
   *
   * A read "may use the last completed graph while a write is running and must
   * advertise their sequence" (specification `01M21RJYQP`, decision 3): this
   * is that advertisement. A client holding a subscription can therefore tell
   * whether the read it just made is older than the last event it saw, without
   * the daemon having to make reads queue behind writes to keep them ordered.
   */
  | { ok: true; result: unknown; id?: string; sequence?: number }
  | { ok: false; error: { code: string; message: string; details?: unknown }; id?: string; sequence?: number };

export type ServerEvent =
  /**
   * The refusal, in place of an acknowledged attach: this client is not the
   * build the daemon is, so it may not attach. The socket closes immediately
   * after.
   *
   * There is no `hello` frame beside it any more. The daemon that greeted a
   * socket with its one graph is gone: this service serves many repositories
   * and says nothing about one until a client names a session and a handle
   * (specification `01M21RJYQP`, decision 4).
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
  /**
   * A navigation command: point the window at one repository's node.
   *
   * "Navigation commands, whether a follow target from a real attachment or an
   * explicit zoom, carry a daemon-issued navigation ID, registration, full
   * node ID, and the form (plain or new-tab). The UI replies with a navigation
   * result naming that ID" (specification `01M21RJYQP`, decision 4). After the
   * follow ticket (`01M21W893A`) the only issuer is `ork zoom`: a follow is
   * the window's own answer to an `attach` event, because the window owns
   * Follow and its debounce and the daemon cannot know when that window
   * closes. The two paths perform the *same* navigation in the app, which is
   * what keeps them one behaviour rather than two.
   *
   * The registration is why this replaced a bare id. One service serves every
   * repository, two clones hold matching node IDs, and a window told to
   * navigate to an ID alone would have to guess the graph. `checkout` rides
   * with it so a window that does not have that repository open can open it:
   * `repo.open` takes a path, and the registration alone names none.
   *
   * `form` carries what the `newTab` flag carried, in the vocabulary decision
   * 4 names. What a neighbourhood is, how deep it goes and where a tab is
   * rooted stay app-side; the wire carries the ask.
   *
   * Delivered to ONE stream — the UI session whose stream attached most
   * recently and is not expired — never broadcast: a navigation has a caller
   * waiting on its result, and two windows answering one ID would be two
   * answers to one question.
   */
  | {
      type: 'navigate';
      navigation: string;
      registration: string;
      checkout: string;
      id: string;
      form: NavigationForm;
    }
  /**
   * A real ATC attachment on a tethered session: the fleet moved, and a window
   * that is following should move with it.
   *
   * An event *about atc*, not a command. "Only a real live attachment event may
   * trigger automatic navigation. Events carry registration and node plus
   * listener connection generation and sequence" (decision 8) — and the
   * decision about what to do with it is the window's: Follow is
   * application-wide UI state, the 300 ms debounce moved here with it, and the
   * daemon keeps none of either any more.
   *
   * Nothing synthesizes one. Not a reconnect snapshot, not a tether appearing,
   * not Follow being switched on — the listener only ever emits an attach it
   * was told about (`atc.ts`), and this only ever carries one that a tether
   * matched.
   *
   * It shares the presence generation and sequence, because a reader has to be
   * able to detect a gap across both: they are one stream of facts about one
   * listener, and two counters would make a lost attach invisible. `checkout`
   * rides along for the same reason it does on a navigation.
   */
  | {
      type: 'attach';
      registration: string;
      checkout: string;
      node: string;
      generation: number;
      sequence: number;
    }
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
  | {
      type: 'presence';
      atc: AtcWireState;
      tethers: PresenceTether[];
      /**
       * The atc listener's connection generation, and a strictly increasing
       * sequence within it (specification `01M21RJYQP`, decision 4).
       *
       * Presence is not a repository event and carries no repository
       * sequence: it is the fleet, which is one machine-wide fact. The
       * generation counts atc connections — a reconnect mints a new one and
       * restarts the sequence at 1 — so a reader can tell "I missed a
       * presence event" (a gap in the sequence) from "atc went away and came
       * back" (a new generation), and refresh from the next settled snapshot
       * either way rather than synthesizing anything.
       *
       * ONE counter, shared with the `attach` events: they are two families of
       * fact about one listener, and separate counters would make a lost
       * attach undetectable in a presence stream that had no gap in it. A
       * stream attaching mid-generation is sent the current picture at
       * whatever number the last broadcast reached, so the first sequence a
       * late window sees is a baseline rather than 1 — a reader detects a gap
       * from the second event of a generation onward, never from the first.
       *
       * A daemon serving no session streams still numbers them, because the
       * generation is a fact about the listener rather than about who is
       * watching it.
       */
      generation: number;
      sequence: number;
    }
  /**
   * The service accepted an intentional stop and is draining: ordinary
   * admission is closed, accepted work is being completed, and this listener
   * is going away when it is done.
   *
   * Broadcast to every connection, not only webviews — a CLI holding a
   * subscription is as entitled to know the endpoint it is on is leaving as a
   * window is. It repeats on the drain's progress cadence with the counts
   * falling, so a client that missed the first frame still learns, and it
   * carries the marker so a UI can remember the sequence it must not restart
   * across (specification `01M21RJYQP`, decision 2).
   */
  | {
      type: 'draining';
      epoch: string;
      stop: StopMarker;
      pending: PendingCounts;
      /** Milliseconds since the drain was accepted. */
      waitedMs: number;
    }
  /**
   * The event stream is attached: this socket carries session `session` at
   * stream generation `generation`, and will accept subscription commands.
   *
   * The acknowledgement is the gate ("acknowledges its stream generation
   * before accepting subscription commands"), and the generation is what the
   * client tags its callbacks with — an event that arrives on an abandoned
   * generation is ignored rather than applied.
   */
  | {
      type: 'session.attached';
      session: string;
      generation: number;
      epoch: string;
      build: string;
      heartbeatMs: number;
      expiryMs: number;
    }
  /**
   * This stream may not carry what was asked of it, and — where the code is
   * ORK_STREAM_SUPERSEDED or ORK_SESSION_INVALID — will carry nothing else.
   *
   * A refusal rather than a silence because the client has to be able to tell
   * "the daemon replaced me" from "the socket dropped": the first means a
   * newer generation of this same session is live and this one must stop
   * applying anything, the second means reconnect.
   */
  | {
      type: 'stream.invalid';
      code: string;
      message: string;
      /** The generation being refused, or null when none was ever assigned. */
      generation: number | null;
      /** The subscription the refusal is about, where it is about one. */
      subscription: string | null;
    }
  /**
   * A repository subscription's initial state: the full snapshot and the
   * sequence it was captured at, in one repository-lane boundary.
   *
   * It is delivered on the stream the subscription was made on, ahead of
   * every event of that subscription, and never split onto an independently
   * ordered HTTP response. Every event after it carries a strictly greater
   * sequence, so a subscriber that sees `sequence <= snapshot.sequence`, or a
   * gap, resubscribes rather than applying part of a picture.
   */
  | {
      type: 'repo.snapshot';
      session: string;
      generation: number;
      handle: string;
      subscription: string;
      registration: string;
      sequence: number;
      info: OrkInfo;
      snapshot: GraphSnapshot;
    }
  /** One repository change, after the snapshot and in sequence order. */
  | {
      type: 'repo.event';
      session: string;
      generation: number;
      handle: string;
      subscription: string;
      registration: string;
      sequence: number;
      snapshot: GraphSnapshot;
    }
  /**
   * This repository's state changed, on every subscription that follows it.
   *
   * It is a repository frame — it names the subscription, the handle and the
   * registration like the other two — but it is **not a graph event**: it
   * carries the sequence the graph has reached rather than a new one, because
   * no node changed. A subscriber therefore never reads it as a gap, and a
   * subscriber that does not understand it ignores it and stays correct.
   *
   * `failed` means ordinary operations on this repository are answering
   * ORK_REPO_FAILED with `reason`; `ready` after a `failed` means a reload
   * succeeded and they are being served again (specification `01M21RJYQP`,
   * decision 2's repository-state table).
   */
  | {
      type: 'repo.state';
      session: string;
      generation: number;
      handle: string;
      subscription: string;
      registration: string;
      state: RepoState;
      /** Why, where the state has a reason. Null for `ready`. */
      reason: string | null;
      /** Where the graph sequence stands; this frame does not advance it. */
      sequence: number;
    }
  /** Structured Agent SDK session events (build step 5). */
  | { type: 'session'; sessionId: string; event: unknown }
  /** PTY output for embedded terminals (build step 6). */
  | { type: 'pty'; ptyId: string; data: string }
  | { type: 'pty-exit'; ptyId: string; exitCode: number };

/**
 * Client → server frames on the WebSocket.
 *
 * The first frame on an elected service's stream is `session.attach` and
 * nothing else is accepted before its acknowledgement: a socket that has not
 * attached names no session, so nothing it asks for could be checked against
 * one (specification `01M21RJYQP`, decision 4).
 */
export type ClientEvent =
  /** Bind this socket to a logical session, and start a stream generation. */
  | { type: 'session.attach'; session: string }
  /**
   * Subscribe to a repository this session holds a handle for. The daemon
   * answers with `repo.snapshot` on this stream, then `repo.event`s after it.
   * `id` is the client's own subscription ID, echoed on every frame.
   */
  | { type: 'subscribe'; id: string; handle: string }
  /** Give one subscription back. Idempotent. */
  | { type: 'unsubscribe'; id: string }
  /**
   * What this window did with a navigation command, naming its ID.
   *
   * The other half of the navigation exchange: the daemon waits 5 seconds for
   * this frame and then answers its caller `ORK_UNKNOWN_DELIVERY` instead
   * (specification `01M21RJYQP`, decision 4). It names the navigation rather
   * than being positional because a window may be answering the second of two
   * commands first — the first may be waiting on a repository Open — and a
   * result matched by arrival order would credit the wrong caller.
   *
   * A result for a navigation this daemon is not waiting on is dropped in
   * silence: a duplicate, or one for a command whose caller already gave up.
   */
  | {
      type: 'navigation.result';
      navigation: string;
      outcome: NavigationOutcome;
      /** Why, for `refused` and `invalid`. Null for `navigated`. */
      reason: string | null;
    }
  | { type: 'pty-input'; ptyId: string; data: string }
  | { type: 'pty-resize'; ptyId: string; cols: number; rows: number };
