import http from 'node:http';
import { chmod, mkdir, stat, unlink } from 'node:fs/promises';
import { fstatSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  assertDaemonNotRetired,
  homeOf,
  homeLockPath,
  homeSocketPath,
  processStartedAt,
  readServiceDiagnostics,
  recordStopMarker,
  writeServiceDiagnostics,
  laterMarker,
  ALL_OPS,
  CLIENT_OPS,
  CONTROL_VERSION,
  DAEMON_OPS,
  MANIFEST_FORMAT,
  NOTHING_PENDING,
  OrkError,
  ORK_BUILD_MISMATCH,
  ORK_CONTROL_EPOCH,
  ORK_CONTROL_STORAGE,
  ORK_CONTROL_VERSION,
  ORK_DRAINING,
  ORK_NO_UI,
  ORK_NO_UI_LISTENER,
  ORK_UNKNOWN_DELIVERY,
  ORK_SERVICE_MAINTENANCE,
  ORK_SERVICE_STARTING,
  ORK_SESSION_INVALID,
  SESSION_EXPIRY_MS,
  SESSION_HEARTBEAT_MS,
  GLOBAL_OPS,
  ORK_LOCAL_STATE_UNAVAILABLE,
  VIEW_OPS,
  TETHER_OPS,
  NAV_OPS,
  MIGRATION_OPS,
  CUTOVER_OPS,
  fenceRefusal,
  readFence,
  type MigrationOp,
  type NavOp,
  type NavigationForm,
  type NavigationOutcome,
  type ZoomResult,
  artifactBuild,
  buildMismatchDetails,
  buildMismatchMessage,
  buildsMatch,
  controlVersionOf,
  type BuildParty,
  type ClientOp,
  type ControlError,
  type ControlHealth,
  type ControlStopResult,
  type DaemonOp,
  type HealthInfo,
  type LocalStateMigrationHold,
  type PendingCounts,
  type RpcRequest,
  type RpcResponse,
  type ServerEvent,
  type ClientEvent,
  type ServiceDiagnostics,
  type SessionOpenResult,
  type ServiceState,
  type StopMarker,
  type UiCredentials,
  type ApplicationStatePatch,
  type RepositoryViewPatch,
  type ViewOp,
  type TetherOp,
  type TetherResult,
  type TetherListEntry,
  type TethersResult,
  type UntetherResult,
} from '@ork/core';
import { RepositoryRegistry, type Session } from './repo/registry.js';
import type { RepositoryContext } from './repo/context.js';
import { migrationStatus, runRepositoryMigration } from './repo/migration.js';
import { interruptedCutover, runInitialCutover, type CutoverResult } from './cutover.js';
import { supervisionFor, type Supervision } from './repo/runner.js';
import { STREAM_NOT_ATTACHED, STREAM_SESSION_INVALID, type EventStream } from './repo/stream.js';
import { AtcListener, atcEventsSocketPath, type AtcSession } from './atc.js';
import { kernelStartTime } from './identity.js';
import { Tethers } from './tethers.js';
import { TetherHeldError, TetheredError } from './state/tethers.js';
import { LocalState, LocalStateHeldError } from './state/localState.js';
import { noteControlHealth } from './state/progress.js';

export interface DaemonOptions {
  /**
   * The checkout that started this service — a **hint**, and nothing else.
   *
   * The service opens repositories through `repo.open`, one context per
   * registration, so it needs no repository at start and opens none from this:
   * a store opened here would be a second `OrkStore` on a graph a
   * handle-addressed context also owns, which is two write queues on one
   * repository — the exact thing the design exists to prevent. It is kept, and
   * recorded in the diagnostics, because the native host passes it and because
   * a reader of `service.json` is entitled to know which checkout started the
   * service (specification `01M21RJYQP`, decision 3).
   */
  repoRoot?: string;
  socketPath?: string;
  /**
   * The canonical Ork home this daemon belongs to. Defaults to the one this
   * process's environment selects; the native service host passes the home it
   * canonicalized and locked, so the two can never disagree.
   */
  home?: string;
  /**
   * The descriptor slot the elected home lock arrived in.
   *
   * Present means this process **is** the elected owner of `home`: the native
   * service host won a nonblocking `flock` on `<home>/service.lock`, spawned
   * this daemon with that descriptor duplicated into an explicit slot, and
   * exited. `flock` locks belong to the open file description, not the
   * process, so the host's own copy going away with it changes nothing — this
   * descriptor is the lock, and it is held for as long as this process lives
   * (specification `01M21RJYQP`, decision 2; runtime ruling `01M21P31YA`,
   * "Locks").
   *
   * It is required. A daemon that holds no home lock is the second writer this
   * whole design exists to prevent, and `start` refuses without one. The
   * optional type is what a JSON argument list can express, not a shape this
   * service has two of.
   */
  homeLockFd?: number;
  /**
   * Loopback TCP listener for the webview client. The Unix socket carries
   * the full API for processes (CLI, workers, planner); WKWebView cannot
   * open Unix sockets, so the desktop UI rides 127.0.0.1 behind a bearer
   * token minted per daemon run. Mutation surface is identical — this is
   * NOT the deferred read-only share listener.
   */
  ui?: boolean;
  /**
   * Test seams for tether resolution polling (see the `tether` op). Production
   * keeps the spec's numbers: poll atc every 500ms for up to 15s waiting for a
   * known session's `agentSessionID` to be reported by its SessionStart hook.
   */
  atcResolvePollMs?: number;
  atcResolveDeadlineMs?: number;
  /**
   * How long after a tether removal that storage refused the daemon tries it
   * again. Production keeps `TETHER_RECONCILE_RETRY_MS`; a suite proving
   * "reconciles after storage recovery" shortens it rather than waiting it out.
   */
  tetherRetryMs?: number;
  /**
   * Extra synthetic whole-home batches during local-state initialization: a
   * declared test seam, like the two above. Whole-home work in this build is
   * one ladder step long, which is far too short for a test to queue a control
   * request inside one — and "a health request queued mid-batch is answered
   * before the next batch begins" is a rule about batch boundaries, not about
   * ladders. Never set in production.
   */
  localStateBatches?: number;
  /** Test seam for the navigation result deadline; production keeps 5s. */
  navigationTimeoutMs?: number;
  /** Test seam for the presence broadcast throttle; production keeps 250ms. */
  presenceThrottleMs?: number;
  /**
   * How often a drain reports progress. Production keeps the specification's
   * five seconds; a suite proving the cadence without spending them passes a
   * shorter one. There is no deadline seam, because there is no deadline: a
   * drain waits for the work it accepted, however long that takes.
   */
  drainProgressMs?: number;
  /**
   * Session cadences and the clock they are measured on — declared test seams,
   * like `atcResolvePollMs`. Production keeps the specification's 15 seconds
   * and 60 seconds and the wall clock; a suite proving expiry either injects a
   * clock it controls or shortens the window and spends real milliseconds
   * (specification `01M21RJYQP`, decision 4; testing gate 4).
   */
  now?: () => number;
  sessionHeartbeatMs?: number;
  sessionExpiryMs?: number;
  /** How often expired sessions are swept up. Zero disables the timer. */
  sessionSweepMs?: number;
  /**
   * The repository eviction clock and how it is scheduled — declared test
   * seams, like the session cadences above.
   *
   * Production keeps the specification's 30 seconds on `setTimeout`. A suite
   * proving that a pin arriving at the eviction instant wins passes its own
   * scheduler and fires the timer by hand, which is what "controlled time, not
   * wall-clock sleeps" means (specification `01M21RJYQP`, testing gate 2).
   */
  evictionMs?: number;
  evictionSchedule?: (run: () => void, ms: number) => () => void;
  /**
   * The repository-local maintenance fence, consulted before every
   * acquisition. The fence itself is `01M21W88E2`'s; this is where it plugs
   * in, and a suite uses it to prove that an acquisition asks.
   */
  repoFence?: (commonDir: string) => { code: string; message: string } | null;
  /**
   * What to do when the drain is finished and the listeners are down.
   *
   * The daemon does not exit its own process — an in-process test daemon that
   * did would take the suite with it — so the entry point that owns the
   * process lifetime supplies this, and it is `process.exit(0)`.
   */
  onDrained?: () => void;
}

/** Resolution polling defaults — the spec's numbers. */
export const ATC_RESOLVE_POLL_MS = 500;
export const ATC_RESOLVE_DEADLINE_MS = 15_000;

/**
 * How long the daemon waits for a window's navigation result before telling
 * its caller it does not know.
 *
 * "The daemon waits 5 seconds for the result; after that an explicit zoom
 * returns unknown delivery" (specification `01M21RJYQP`, decision 4). It is a
 * deadline on an *answer*, not on the move: a window that is opening a
 * repository to reach the node may take longer than the reader is willing to
 * wait for a shell prompt, and the honest report of that is unknown delivery
 * rather than a failure.
 *
 * The follow debounce that used to live beside this is gone. It moved to the
 * window at its existing value (`app/src/nav/follow.ts`), because the window
 * now owns Follow and a debounce whose cancel condition lives in another
 * process is a debounce that cannot be cancelled.
 */
export const NAVIGATION_TIMEOUT_MS = 5_000;

/**
 * The presence throttle: at most one `presence` broadcast per window. atc
 * emits `SessionState` on every lastMsg update and beside every attach, so a
 * chatty session would otherwise turn into a broadcast per keystroke of
 * output. Leading edge sends immediately — a state change the reader is
 * waiting on should not wait a quarter second — and anything that changed
 * inside the window goes out once, at its close, so the latest picture always
 * lands.
 */
export const PRESENCE_THROTTLE_MS = 250;

/**
 * How often expired sessions are swept up.
 *
 * A session is expired the moment it is asked about — `requireSession` looks
 * it up and a swept-away session is not there — so the sweep is housekeeping
 * rather than the rule: it is what releases handles, streams and subscriptions
 * belonging to a client that went away without saying so, and it does not need
 * to be prompt about it. A fifth of the expiry window means an abandoned
 * session's subscriptions stop being delivered to within about twelve seconds
 * of its expiry.
 */
export const SESSION_SWEEP_MS = 12_000;

/**
 * The drain progress cadence: the first report five seconds after a stop is
 * accepted, and one every five seconds after that until the work is done
 * (specification `01M21RJYQP`, decision 2).
 *
 * There is deliberately no forced deadline beside it. A stop that killed a
 * slow sync at some arbitrary second would be the exact failure the drain
 * exists to prevent; the operator gets a report often enough to know it is
 * still working, and the choice to end it anyway is force-stop, which is a
 * different command with a different name.
 */
export const DRAIN_PROGRESS_MS = 5_000;

/**
 * How long a settled atc 'change' burst is before tethers are reconciled
 * against the session map. The snapshot replay has no boundary marker, so
 * reconciling on the first upsert of a fresh connection would judge tethers
 * against a half-replayed fleet; a short quiet delay is the settle.
 */
export const TETHER_RECONCILE_DELAY_MS = 250;

export interface UiEndpoint {
  port: number;
  token: string;
}

/**
 * How a thrown error becomes the RPC envelope's refusal.
 *
 * `details` is the machine-readable half of a refusal that has one — today the
 * body conflict's current body and version (`01M21W85DD`), which a client has
 * to have in the same breath as the refusal if it is to reconcile rather than
 * merely fail. The envelope has always declared the field
 * (`RpcResponse`); this is the first thrower to fill it, and every catch site
 * goes through here so the next one is free.
 */
const refusalOf = (e: Error & { code?: string; details?: unknown }) => {
  const error: { code: string; message: string; details?: unknown } = {
    code: e.code ?? 'ORK_ERROR',
    message: e.message,
  };
  if (e.details !== undefined) error.details = e.details;
  return error;
};

const isClientOp = (op: string): op is ClientOp => (CLIENT_OPS as readonly string[]).includes(op);
const isDaemonOp = (op: string): op is DaemonOp => (DAEMON_OPS as readonly string[]).includes(op);
/**
 * The daemon's own ops that are about the *machine*, not about one repository
 * — and which therefore reject a handle rather than reading it as a current
 * selection (specification `01M21RJYQP`, decision 4).
 */
const isGlobalOp = (op: string): boolean => (GLOBAL_OPS as readonly string[]).includes(op);

/**
 * The per-repository arrangement ops, which *require* a handle — the mirror of
 * the rule above rather than an exception to it. A view is a local-state row
 * keyed by registration, and the handle is the only way a session may name one.
 */
const isViewOp = (op: string): boolean => (VIEW_OPS as readonly string[]).includes(op);

/** The handle-requiring tether family: `tether` and `untether`. */
const isTetherOp = (op: string): boolean => (TETHER_OPS as readonly string[]).includes(op);
const isNavOp = (op: string): boolean => (NAV_OPS as readonly string[]).includes(op);
/**
 * The two operations a repository below format 3 still answers
 * (`01M21W89QQ`). They require a handle, like the view, tether and navigation
 * families, and unlike every other handle-requiring op they are *not* refused
 * by the migrate-required state — that is what makes migrate-required an
 * addressable condition rather than a dead end.
 */
const isMigrationOp = (op: string): boolean => (MIGRATION_OPS as readonly string[]).includes(op);

/**
 * The whole-home cutover op.
 *
 * Its own predicate rather than a member of any family above, because it obeys
 * neither rule they do: it takes no handle at all, and it is admitted while
 * the service is in whole-home maintenance. Both follow from its subject being
 * the *home* — it opens the repositories it converts itself, and a cutover
 * interrupted between checkpoints leaves the home in maintenance until this
 * same op finishes it (specification `01M21RJYQP`, decisions 2 and 9).
 */
const isCutoverOp = (op: string): boolean => (CUTOVER_OPS as readonly string[]).includes(op);

/**
 * The ops a home in whole-home maintenance still answers.
 *
 * The cutover itself, and the three session ops a client needs to name itself
 * before it can ask for anything: a session is a credential and `cutover.start`
 * requires one like every other op, so refusing `session.open` here would
 * refuse the cutover by refusing its prerequisite.
 */
const maintenanceAdmits = (op: string): boolean =>
  isCutoverOp(op) || op === 'session.open' || op === 'session.close' || op === 'session.heartbeat';

/**
 * How a navigation ended, as the daemon's own waiting code sees it.
 *
 * `unknown` covers both ways of not hearing back — the deadline, and the
 * window vanishing — because the caller is told the same thing either way and
 * a second name would be a distinction nobody could act on.
 */
type NavigationSettlement =
  | { kind: 'answered'; outcome: NavigationOutcome; reason: string | null }
  | { kind: 'unknown' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The client ops that change the graph, and therefore raise an event.
 *
 * Spelled as the complement of the reads rather than as a list of writers, so
 * a new op is an event-raising op until somebody says otherwise: a mutation
 * that silently raised nothing would leave every subscriber holding a stale
 * graph until the watcher noticed the files, which is the failure the
 * sequence exists to make impossible.
 *
 * `writeLayout` is canvas workspace state, not graph data — an event for it
 * would cost every subscriber a relayout for a change that alters no node.
 */
const READ_ONLY_OPS = new Set<string>([
  'info',
  'snapshot',
  'resolve',
  'readLayout',
  'writeLayout',
  'readPrompt',
  'nodeHistory',
  'activityLog',
]);
const MUTATING_OPS = new Set<string>(
  (CLIENT_OPS as readonly string[]).filter((op) => !READ_ONLY_OPS.has(op)),
);

/**
 * The request-target, or null when it is not one a URL can be built from.
 *
 * llhttp accepts targets the WHATWG parser rejects — `//[`, `/\`, `//%5B` —
 * so `new URL(req.url, …)` is a throw sitting on the front of every request,
 * ahead of any auth check and reachable from the loopback UI listener. The
 * throw escapes the 'request' emit as an uncaughtException and takes the whole
 * daemon down with it. Every parse of `req.url` in this file goes through here.
 */
/**
 * Ceiling on a buffered /rpc body. The payloads this API carries are node
 * frontmatter, bodies and canvas layouts — kilobytes, tens of kilobytes for a
 * large graph — so a client that reaches this is malfunctioning, not working.
 * Without it the daemon grows its heap to whatever a caller sends before it
 * has looked at a single byte.
 */
export const MAX_RPC_BODY_BYTES = 10 * 1024 * 1024;

function parseTarget(target: string | undefined): URL | null {
  try {
    return new URL(target ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

/**
 * The header and query parameter an ordinary request names its build in.
 *
 * Two spellings for one fact because two transports need it: HTTP requests
 * carry the header, and the ones that cannot — a browser WebSocket handshake,
 * and `navigator.sendBeacon` on page teardown — carry the query parameter.
 * The daemon reads either.
 */
export const BUILD_HEADER = 'x-ork-build';
export const BUILD_PARAM = 'build';

/**
 * Prove the elected home lock actually arrived in the slot we were told.
 *
 * Two facts are checkable and both are checked. `fstat` on the descriptor
 * proves the slot holds an open file at all (an empty slot is EBADF). Comparing
 * that file's device and inode with the home's lock file proves it is *the
 * lock* and not some other descriptor the launcher happened to leave in slot
 * 3 — a log, a pipe, a lock for another home. What cannot be checked is the
 * `flock` state itself: it is not readable, and asking for the lock again on
 * this same open file description would succeed whether or not we hold it (a
 * second `flock` on a descriptor one already holds is an upgrade, not a
 * contest). So the host's own successful `flock` before the spawn is what
 * proves the lock is held; this proves the descriptor it was taken on is the
 * one we were handed.
 */
export function assertHoldsLock(fd: number, home: string): void {
  let held: { dev: number | bigint; ino: number | bigint };
  try {
    held = fstatSync(fd);
  } catch {
    throw new Error(
      `--home-lock-fd ${fd} names no open descriptor: this daemon was told it holds the ` +
        'elected home lock and does not. it must not serve a home it has not won',
    );
  }
  const lockPath = homeLockPath(home);
  let lock: { dev: number | bigint; ino: number | bigint };
  try {
    lock = statSync(lockPath);
  } catch {
    throw new Error(
      `--home-lock-fd ${fd} cannot be the home lock: ${lockPath} does not exist. ` +
        'the lock file is created by the service host before election and is never unlinked',
    );
  }
  if (held.dev !== lock.dev || held.ino !== lock.ino) {
    throw new Error(
      `--home-lock-fd ${fd} is not ${lockPath}: the descriptor in the slot is some other ` +
        'file, so this daemon does not hold the elected home lock and must not serve the home',
    );
  }
}

const inodeOf = async (path: string): Promise<number> => (await stat(path)).ino;

/**
 * Read a request body, capped the way `/rpc`'s is. Used by the control stop,
 * whose body is one epoch and a name — anything larger is a client that has
 * lost the plot, and it is refused before it is buffered.
 */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('control body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** What the client said it is, from whichever place it could say it. */
function clientBuildOf(req: http.IncomingMessage, url: URL): string | null {
  const header = req.headers[BUILD_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  return fromHeader ?? url.searchParams.get(BUILD_PARAM);
}

export class OrkDaemon {
  private sockets = new Set<WebSocket>();
  /**
   * The subset of `sockets` that arrived on the loopback UI listener — the
   * connected webviews, and the only clients with a canvas to move.
   *
   * Kept apart from `sockets` because "is anyone watching?" is a question
   * `sockets` cannot answer: a worker session subscribing over the unix socket
   * is a subscriber and not a window, and counting it would let `ork zoom`
   * report success into a repo with no app open — the exact silent failure the
   * command exists to avoid.
   */
  private uiSockets = new Set<WebSocket>();
  /** The inode we published at socketPath; what makes our unlink on the way out ours. */
  private socketIno = 0;
  /**
   * The elected home this daemon owns, and the descriptor the lock arrived in.
   *
   * Not optional. A daemon that holds no home lock has no business serving a
   * graph: it is the second writer the whole design exists to prevent, and the
   * per-repository daemon the chassis used to spawn was exactly that shape.
   * `start` refuses without a lock slot, so by the time this field exists it
   * names a home this process has won (specification `01M21RJYQP`, decision 2).
   */
  private readonly elected: { home: string; lockFd: number };
  /** The canonical Ork home this daemon reports on `/health`. */
  readonly home: string;
  /**
   * The `--repo` the service was started with. A fact about the launch, never
   * an open repository: the elected daemon opens none from it.
   */
  private readonly repoHint: string | null;
  /** What `/health` and `service.json` call this service right now. */
  private state: ServiceState = 'starting';
  /**
   * The interrupted initial cutover this home is held by, or null.
   *
   * Beside `localStateHold` and for the same reason: whole-home maintenance
   * has two causes and an operator reading the controls has to be told which
   * one has them. This one is left by `cutover.start`; the other by explicit
   * recovery.
   */
  private cutoverHold: { migration: string; phase: string; error: string | null } | null = null;
  /**
   * The service epoch: minted here, fresh on every start, and what a control
   * stop must name. A crash and a force-stop are followed by a new epoch by
   * construction — nothing carries this value forward — which is what makes a
   * stale epoch on a stop mean *the service you meant has already been
   * replaced* rather than *you typed it wrong*.
   */
  readonly epoch = randomBytes(16).toString('hex');
  /** ISO 8601, this process's own start time. */
  private startedAt = processStartedAt();
  /** The kernel's start time for this PID, read through the host at election. */
  private startTime: string | null = null;
  /**
   * The durable intentional-stop sequence, as this daemon knows it: read from
   * the diagnostics at election (a marker survives restarts — it is history,
   * not state) and replaced only by one this service records itself.
   */
  private stopMarker: StopMarker | null = null;
  /** Accepted operations that have not answered yet. */
  private pendingOps = 0;
  /** The drain in flight: when it was accepted, and its progress timer. */
  private draining: { at: number; timer: NodeJS.Timeout | null } | null = null;
  private readonly drainProgressMs: number;
  private readonly onDrained: (() => void) | null;
  /**
   * This daemon's own build, read off the artifact it is running from — never
   * from the environment (`@ork/core/artifact.ts`). Every ordinary request
   * must name exactly this ID.
   */
  readonly build = artifactBuild();
  uiEndpoint: UiEndpoint | null = null;
  /**
   * The atc fleet, continuously known. Always on: with atc absent the
   * listener retries quietly and the daemon serves everything else exactly
   * as it does today. Consumers read its session map; nothing here blocks
   * on it.
   */
  readonly atc: AtcListener;
  /**
   * The tether table — which atc session works on which repository's node.
   *
   * Rows in this home's local state (machine-local, never the data branch),
   * verified against the atc session map after each settled snapshot, and
   * pinning the repository of every tether that snapshot verifies
   * (specification `01M21RJYQP`, decisions 3, 6 and 8).
   */
  readonly tethers: Tethers;
  private tetherReconcileTimer: NodeJS.Timeout | null = null;
  /**
   * This home's local state, or null while it is not open yet. The home lock
   * is what makes this process the one writer of `state.sqlite3`
   * (specification `01M21RJYQP`, decisions 2 and 6).
   */
  localState: LocalState | null = null;
  /**
   * The local-state migration that failed and is holding this home in
   * maintenance, or null. Reported by control health, and the reason this
   * service is up at all in that state: the controls have to be able to say
   * what stopped (specification `01M21RJYQP`, decisions 2 and 6).
   */
  localStateHold: LocalStateMigrationHold | null = null;
  private readonly localStateBatches: number;
  private readonly atcResolvePollMs: number;
  private readonly atcResolveDeadlineMs: number;
  private readonly navigationTimeoutMs: number;
  /**
   * Navigations delivered and not yet answered, by their daemon-issued ID.
   *
   * A map rather than a queue because a window may answer the second command
   * before the first — the first may be opening a repository — and a result
   * matched by arrival order would credit the wrong caller.
   */
  private readonly navigations = new Map<string, (settled: NavigationSettlement) => void>();
  private readonly presenceThrottleMs: number;
  /** The presence throttle: quiet until the timer clears; dirty means a
   *  change arrived inside the window and the close must send once more. */
  private presenceTimer: NodeJS.Timeout | null = null;
  private presenceDirty = false;

  /**
   * The registry: logical sessions, the handles they hold, and the repository
   * contexts those handles address. The elected service's whole graph surface
   * goes through it (specification `01M21RJYQP`, decisions 3 and 4).
   */
  readonly registry: RepositoryRegistry;
  /** The expiry sweep, or null where one was not asked for. */
  private sessionSweep: NodeJS.Timeout | null = null;
  /**
   * The fleet sequence, within the atc listener's current connection
   * generation. Restarts at 1 on every new generation, which is what lets a
   * reader tell a missed event from a reconnected fleet.
   *
   * ONE counter for both fleet families — `presence` and `attach` — because
   * they are two kinds of fact about one listener and a reader has to be able
   * to detect a gap across both. Two counters would let a lost attach hide
   * inside a presence stream with no gap in it.
   */
  private presenceSequence = 0;
  private presenceGeneration = 0;
  /**
   * A declared test seam: complete this operation and then drop the
   * connection without answering, so a lost reply to a committed mutation can
   * be proven end to end. Same family as `ORK_LOCAL_STATE_KILL_AT` and
   * `ORK_REPO_IDENTITY_UNSUPPORTED`, and never set in production.
   */
  private readonly dropReplyFor = process.env.ORK_DROP_REPLY_AFTER ?? null;
  /**
   * How this daemon supervises its Git children, built once at election.
   *
   * The elected owner holds the home lock and knows the native host of its own
   * build, so every Git child it starts runs through the host with the home
   * and repository lock descriptors inherited (specification `01M21RJYQP`,
   * decision 2). There is no other kind of daemon and therefore no unfenced
   * child left anywhere in this package.
   */
  private supervisor: Supervision | null = null;
  /** Why supervision was lost, once it has been. Reported, then drained. */
  private hostLoss: string | null = null;
  private constructor(
    readonly socketPath: string,
    private unixServer: http.Server,
    private uiServer: http.Server | null,
    opts: DaemonOptions & { homeLockFd: number },
  ) {
    this.home = opts.home ?? homeOf();
    this.repoHint = opts.repoRoot ?? null;
    this.elected = { home: this.home, lockFd: opts.homeLockFd };
    // The path is resolved once, at construction: ORK_ATC_EVENTS_SOCKET
    // trumps atc's own rule, and the fallback chain lives in atc.ts.
    this.atc = new AtcListener({ socketPath: atcEventsSocketPath() });
    this.tethers = new Tethers({
      state: () => this.localState,
      // The registry is built a few lines below, so this is a getter for the
      // same reason `supervision` is: the pin is taken when a snapshot settles,
      // not when the daemon is constructed.
      pin: (registration) => this.registry.pinRegistration(registration),
      onChange: () => this.schedulePresenceBroadcast(),
      log: (line) => process.stderr.write(line + '\n'),
      ...(opts?.tetherRetryMs !== undefined ? { retryMs: opts.tetherRetryMs } : {}),
    });
    this.localStateBatches = opts?.localStateBatches ?? 0;
    this.atcResolvePollMs = opts?.atcResolvePollMs ?? ATC_RESOLVE_POLL_MS;
    this.atcResolveDeadlineMs = opts?.atcResolveDeadlineMs ?? ATC_RESOLVE_DEADLINE_MS;
    this.navigationTimeoutMs = opts?.navigationTimeoutMs ?? NAVIGATION_TIMEOUT_MS;
    this.presenceThrottleMs = opts?.presenceThrottleMs ?? PRESENCE_THROTTLE_MS;
    this.drainProgressMs = opts?.drainProgressMs ?? DRAIN_PROGRESS_MS;
    this.onDrained = opts?.onDrained ?? null;
    this.registry = new RepositoryRegistry(this.epoch, () => this.localState, {
      ...(opts?.now ? { now: opts.now } : {}),
      expiryMs: opts?.sessionExpiryMs ?? SESSION_EXPIRY_MS,
      heartbeatMs: opts?.sessionHeartbeatMs ?? SESSION_HEARTBEAT_MS,
      // A getter, not a value: `elected` is set a few lines above this in the
      // same constructor, and the answer must be read when a repository is
      // opened rather than baked in when the registry is built.
      supervision: () => this.supervision(),
      ...(opts?.evictionMs !== undefined ? { evictionMs: opts.evictionMs } : {}),
      ...(opts?.evictionSchedule ? { schedule: opts.evictionSchedule } : {}),
      // The maintenance fence, for real (`01M21W89QQ`). It reads
      // `<common>/ork/migration.json` and answers with the refusal decision 9
      // gives, naming the owning home; the registry calls it under the
      // repository lock. An option still overrides it, which is how a test
      // fences a repository without writing one.
      fence: opts?.repoFence ?? ((commonDir) => fenceRefusal(readFence(commonDir), this.home)),
    });
    const sweepMs = opts?.sessionSweepMs ?? SESSION_SWEEP_MS;
    if (sweepMs > 0) {
      this.sessionSweep = setInterval(() => this.registry.sweep(), sweepMs);
      this.sessionSweep.unref?.();
    }
  }

  static async start(opts: DaemonOptions): Promise<OrkDaemon> {
    const home = opts.home ?? homeOf();
    // There is one shape of daemon: the elected owner of an Ork home. The
    // per-repository daemon the chassis used to spawn — one store, one socket
    // beside the repository, no home lock and nothing excluding a second of it
    // — is gone, and with it the only way a graph could be served by a process
    // that had won nothing (specification `01M21RJYQP`, decision 2).
    if (opts.homeLockFd === undefined) {
      throw new OrkError(
        'an ork daemon serves the home it holds the lock on: start it through the native ' +
          'service host, which elects an owner and hands the lock down (--home-lock-fd)',
        'ORK_NO_HOME_LOCK',
      );
    }
    // Loud, and early: a daemon handed a slot holding nothing is one that
    // believes it owns a home and does not. There is no recovering from that —
    // a second daemon could win the real lock and open a second store for the
    // same home, which is the one thing this design exists to prevent.
    assertHoldsLock(opts.homeLockFd, home);
    // A retired home is never served again, whoever elected this process:
    // refused before a socket is bound or a byte of state is opened
    // (specification `01M44SZ5ZZ` §10, whole-daemon retirement).
    assertDaemonNotRetired(home);

    // The service opens no repository at start. `--repo` is a hint it records
    // and nothing more; every graph it serves arrives through `repo.open`,
    // with its own registration, its own lock and its own context
    // (specification `01M21RJYQP`, decision 3).
    const socketPath = opts.socketPath ?? homeSocketPath(home);

    await mkdir(dirname(socketPath), { recursive: true });
    // Owner-only, and re-asserted on every start rather than only on create: a
    // home that was widened by hand or by an umask is narrowed again before
    // anything is bound inside it.
    await chmod(home, 0o700).catch(() => {});

    const daemon = new OrkDaemon(
      socketPath,
      http.createServer((req, res) => daemon.handleHttp(req, res, false)),
      opts.ui ? http.createServer((req, res) => daemon.handleHttp(req, res, true)) : null,
      { ...opts, homeLockFd: opts.homeLockFd },
    );

    // Holding the home lock is what makes this safe, and is the whole reason
    // the lock rather than the socket file is the ownership proof: no live
    // owner of this home can exist, so a `daemon.sock` still sitting here is
    // by construction the leftover of an abnormal exit. Unlink it and bind a
    // fresh one. The claim protocol this replaced — bind a scratch name,
    // link(2) the public one, elect a cleaner by inode — was the answer to the
    // same question asked *without* a lock, and went with the daemon that had
    // none (specification `01M21RJYQP`, decision 2).
    await unlink(socketPath).catch(() => {});
    await new Promise<void>((ok, no) => {
      daemon.unixServer.once('error', no);
      daemon.unixServer.listen(socketPath, ok);
    });
    await chmod(socketPath, 0o600);
    daemon.socketIno = await inodeOf(socketPath);
    daemon.attachWs(daemon.unixServer, false);

    if (daemon.uiServer) {
      const token = randomBytes(24).toString('hex');
      await new Promise<void>((resolve, reject) => {
        daemon.uiServer!.once('error', reject);
        daemon.uiServer!.listen(0, '127.0.0.1', resolve);
      });
      const address = daemon.uiServer.address();
      if (address === null || typeof address === 'string') throw new Error('no ui port');
      daemon.uiEndpoint = { port: address.port, token };
      daemon.attachWs(daemon.uiServer, true);
    }

    {
      // The identity a force-stop will check, recorded now, at election
      // (specification `01M21RJYQP`, decision 2). Asked of the native host
      // because the kernel's answer lives in a C struct the runtime cannot
      // read; see `identity.ts` for why both sides of the comparison come from
      // the same executable.
      const kernel = kernelStartTime();
      if (kernel?.startTime) {
        daemon.startTime = kernel.startTime;
        // The kernel's own instant, in preference to this process's uptime
        // arithmetic, for the human-readable field as well.
        if (kernel.epochMs !== null) daemon.startedAt = new Date(kernel.epochMs).toISOString();
      }
      // A stop marker is history and outlives the service that wrote it: an
      // already-open UI compares the sequence it remembers against whatever is
      // recorded now, so a fresh start must carry the last one forward rather
      // than erase it and let that UI conclude nothing ever happened.
      daemon.stopMarker = readServiceDiagnostics(home)?.stop ?? null;

      // Local state, before ordinary admission and after the socket answers.
      //
      // The order is the whole point. The listener is up first, so the two
      // controls answer throughout — a fresh home's first start can be several
      // hundred milliseconds of whole-home work, and a health or stop request
      // arriving inside it must be answered, not queued behind it. The state
      // is `maintenance` for exactly as long as that work runs, and ordinary
      // requests are refused until ready either way (specification
      // `01M21RJYQP`, decisions 2 and 6).
      //
      // The home lock is what makes one process the sole writer of
      // `state.sqlite3`, and this process holds it.
      try {
        daemon.localState = await LocalState.open({
          home,
          testBatches: daemon.localStateBatches,
          onMaintenance: () => {
            daemon.state = 'maintenance';
            daemon.writeDiagnostics();
          },
        });
      } catch (err) {
        // A *failed* migration is not a startup failure: the home stays in
        // maintenance, across restarts, until explicit recovery, and this
        // service stays up so its controls can name the phase and the error.
        // Every other refusal still propagates and exits with a
        // startup-failure marker.
        if (!(err instanceof LocalStateHeldError)) throw err;
        daemon.localStateHold = { ...err.hold };
        daemon.state = 'maintenance';
        daemon.writeDiagnostics();
      }
    }

    // The durable tethers, read in before the listener starts: a `tethers` op
    // must never answer from an empty table a restart is about to refill, and
    // the first settled snapshot must have the whole table to judge. Every row
    // arrives unverified and pins nothing — "tethers survive a daemon restart
    // as unverified until a settled snapshot" — so this is a read and no more.
    // It is after local state opens because that is where the rows now live;
    // a home held in maintenance loads none, and its tether ops refuse with
    // the maintenance the whole service is in.
    await daemon.tethers.load().catch((err: Error) => {
      process.stderr.write(`tethers: could not read this home's tethers — ${err.message}\n`);
    });

    daemon.atc.on('change', () => {
      daemon.onAtcChange();
      daemon.schedulePresenceBroadcast();
    });
    daemon.atc.on('attach', (session: AtcSession) => daemon.onAtcAttach(session));
    daemon.atc.start();
    // An interrupted initial cutover keeps this home in maintenance.
    //
    // "starting | initial cutover ... required, or an interrupted initial
    // cutover found | maintenance" (specification `01M21RJYQP`, decision 2).
    // A cutover that died between checkpoints left its record, its fences,
    // its staged imports and a retired CLI shim behind; admitting ordinary
    // work over that would be a service running on half a conversion. The
    // record is a small document under `<home>/migrations/`, read with no
    // SQLite and no Git, and `cutover.start` is the op that finishes it.
    if (daemon.localStateHold === null) {
      const interrupted = interruptedCutover(home);
      if (interrupted !== null) {
        daemon.cutoverHold = {
          migration: interrupted.record.migration,
          phase: interrupted.record.state,
          error: interrupted.record.error,
        };
        daemon.state = 'maintenance';
      } else {
        daemon.state = 'ready';
      }
    }
    // Last, because it announces readiness: the native host and the chassis
    // both learn that this home is served by reading this file, and it must
    // not say ready before the socket is bound and answering.
    daemon.writeDiagnostics();
    return daemon;
  }

  /**
   * The diagnostics an observer can read without SQLite, Git, or a live
   * daemon — which is exactly when they are needed. Owner-only, written whole
   * and renamed into place so a reader never sees half a document.
   *
   * The owner of the home writes them, which is this process and nothing else:
   * the home lock is what makes that true.
   */
  private writeDiagnostics(): void {
    // The marker is merged rather than written from memory, and by sequence
    // rather than by recency: the native host writes this same file when it
    // force-stops, and the later sequence is the one that must survive
    // whichever of us writes last.
    const onDisk = readServiceDiagnostics(this.elected.home)?.stop ?? null;
    this.stopMarker = laterMarker(this.stopMarker, onDisk);
    try {
      writeServiceDiagnostics(this.elected.home, this.diagnostics());
    } catch {
      // A diagnostics write that fails during ordinary operation is not fatal:
      // the lock, not this file, is the ownership proof. A write that fails
      // while recording an intentional stop is a different matter entirely,
      // and that path (`recordStop`) does not come through here.
    }
  }

  /** This service, as `service.json` and the control health both describe it. */
  private diagnostics(): ServiceDiagnostics {
    return {
      ork: 'service',
      version: 1,
      state: this.state,
      pid: process.pid,
      startedAt: this.startedAt,
      startTime: this.startTime,
      epoch: this.epoch,
      home: this.elected?.home ?? this.home,
      build: this.build.id,
      socket: this.socketPath,
      repo: this.repoHint,
      stop: this.stopMarker,
      pending: this.pending(),
    };
  }

  /**
   * What this service still owes: accepted operations, and queued commits.
   *
   * Commits are the graph store's write queue *and* local state's, because the
   * drain waits for "accepted work and local-state commits" alike (decision
   * 2). A local-state write queued behind the driver's mutex is a commit this
   * service promised and has not made yet.
   */
  private pending(): PendingCounts {
    return {
      operations: this.pendingOps,
      // Summed across every open repository context, not just one: the elected
      // service holds as many write queues as it has repositories open, and a
      // drain waits for all of them (the half `01M21W800G` left here).
      commits: this.registry.pendingWrites + (this.localState?.pending ?? 0),
    };
  }

  // ── http ────────────────────────────────────────────────────────────

  private authorized(req: http.IncomingMessage, ui: boolean, url: URL): boolean {
    if (!ui) return true; // unix socket: filesystem mode 0600 is the gate
    const token = this.uiEndpoint?.token;
    const header = req.headers.authorization;
    if (header === `Bearer ${token}`) return true;
    return url.searchParams.get('token') === token;
  }

  /** How this daemon names itself in a refusal. */
  private identity(): BuildParty {
    return { build: this.build.id, script: process.argv[1] ?? null, pid: process.pid };
  }

  /**
   * The build handshake, applied to every ordinary request on both transports.
   *
   * Returns the refusal, or null when the caller is this exact build. Three
   * ways to fail and one message shape for all of them: the client named a
   * different build, the client named none at all (an older CLI, a foreign
   * caller, an artifact that could not find its manifest), or the client named
   * a literal `dev`/`unknown`, which `buildsMatch` rejects because an
   * unidentified artifact is not a build.
   *
   * Health and the CORS preflight never come through here. They are the
   * read-only controls that stay available across a mismatch — a refusal a
   * client cannot diagnose is worse than the drift it is refusing.
   */
  private refuseBuild(
    req: http.IncomingMessage,
    url: URL,
  ): { code: string; message: string; details: ReturnType<typeof buildMismatchDetails> } | null {
    const named = clientBuildOf(req, url);
    if (buildsMatch(named, this.build.id)) return null;
    const client: BuildParty = { build: named, script: null };
    const details = buildMismatchDetails(this.identity(), client);
    return {
      code: ORK_BUILD_MISMATCH,
      message: buildMismatchMessage(this.identity(), client),
      details,
    };
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse, ui: boolean): void {
    if (ui) {
      // The webview page (tauri://, vite dev, preview) is cross-origin to
      // this loopback listener; the bearer token is the gate, CORS is not —
      // so preflights answer permissively and never require auth (browsers
      // strip Authorization from OPTIONS).
      res.setHeader('access-control-allow-origin', req.headers.origin ?? '*');
      res.setHeader('access-control-allow-headers', 'authorization, content-type, x-ork-build');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('access-control-max-age', '86400');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }
    const url = parseTarget(req.url);
    if (!url) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error: { code: 'ORK_BAD_REQUEST', message: 'malformed request target' },
        }),
      );
      return;
    }
    if (!this.authorized(req, ui, url)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'ORK_AUTH', message: 'bad token' } }));
      return;
    }
    // Behind the token, like every other route. The listener is loopback but
    // CORS-open, so an unauthenticated /health handed any page the browser
    // happened to load the daemon's pid and the branch it is serving. On the
    // unix socket authorized() is always true, which keeps the claim protocol's
    // liveness probe (claim.ts daemonAlive) working without a token.
    if (url.pathname === '/health') {
      // The version handshake rides here rather than on an op of its own: a
      // new op is precisely what an old daemon cannot answer, and /health is
      // the one call every client already makes before it sends anything
      // (SocketClient.connect, and claim.ts's liveness probe). `ops` is this
      // daemon's own op tables, so the protocol advertises itself and the CLI
      // computes the mismatch; `script` is which bundle spawned this process,
      // which is the fact a user needs to fix the drift.
      const health: HealthInfo = {
        ok: true,
        pid: process.pid,
        // The service serves no single branch: its repositories arrive
        // through `repo.open`, each with its own. Empty is "ask a handle".
        branch: '',
        build: this.build.id,
        manifest: this.build,
        script: process.argv[1] ?? '',
        ops: [...ALL_OPS],
        // The home is what an explicit ORK_SOCKET is checked against: a
        // client compares the home it selected with the home the service on
        // the far end reports, and refuses the override when they differ.
        home: this.home,
        state: this.state,
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(health));
      return;
    }
    // The control surface, beside `/health` and exempt for the same reason:
    // health and stop are the two controls that answer in every state with a
    // listener and across an ordinary build mismatch, because they are how a
    // mismatch is diagnosed and undone (specification `01M21RJYQP`, decision
    // 4). Everything past here is an ordinary operation.
    const control = controlVersionOf(url.pathname);
    if (control !== null) {
      void this.handleControl(control, req, res);
      return;
    }
    // Past health, every route is an ordinary operation and every ordinary
    // operation is this build's alone. The body is not even read: a request
    // from another build has nothing to say that this daemon may act on.
    const refusal = this.refuseBuild(req, url);
    if (refusal !== null) {
      req.resume();
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: refusal } satisfies RpcResponse));
      return;
    }
    if (url.pathname === '/rpc' && req.method === 'POST') {
      let chunks: Buffer[] = [];
      let size = 0;
      let refused = false;
      req.on('data', (c: Buffer) => {
        // Past the cap the rest of the upload is read to the floor rather than
        // buffered, so the client can finish sending and read the answer while
        // the daemon holds nothing.
        if (refused) return;
        size += c.length;
        if (size > MAX_RPC_BODY_BYTES) {
          refused = true;
          chunks = [];
          res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
          res.end(
            JSON.stringify({
              ok: false,
              error: {
                code: 'ORK_TOO_LARGE',
                message: `/rpc body exceeds the ${MAX_RPC_BODY_BYTES}-byte limit`,
              },
            }),
          );
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (refused) return;
        const body = Buffer.concat(chunks).toString('utf8');
        void this.handleRpc(body, ui)
          .catch((err: Error & { code?: string }) => {
            // The backstop, and it is load-bearing rather than defensive: an
            // unhandled rejection here is an unhandled rejection in the
            // process, which on this runtime ends the daemon — so a dispatch
            // bug would take the service down instead of failing one request.
            return {
              ok: false,
              error: { code: err.code ?? 'ORK_ERROR', message: err.message },
            } satisfies RpcResponse;
          })
          .then((response) => {
            // The declared lost-reply seam: the operation ran, committed and
            // answered here, and the answer never leaves. Everything a client
            // can observe is a connection that went away mid-request, which is
            // precisely the state "outcome unknown" describes.
            if (this.dropsReplyFor(body)) {
              res.destroy();
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(response));
          });
      });
      return;
    }
    res.writeHead(404);
    res.end();
  }

  // ── control-v1: health, and stop ────────────────────────────────────
  //
  // The two controls that answer in every state that has a listener, and
  // across an ordinary build mismatch. They are versioned apart from the op
  // table on purpose: the op table changes with a build, and the surface a
  // client of the *wrong* build uses to diagnose and undo that may not
  // (specification `01M21RJYQP`, decision 4).

  /** Everything the control-v1 health reply says, in every state. */
  controlHealth(): ControlHealth {
    // Answered in every state that has a listener, whole-home work included.
    // The stamp is how "a health request queued mid-batch is answered before
    // the next batch begins" is observed rather than asserted; outside
    // whole-home work it does nothing at all.
    noteControlHealth();
    return {
      ok: true,
      control: CONTROL_VERSION,
      epoch: this.epoch,
      build: this.build.id,
      state: this.state,
      pid: process.pid,
      startedAt: this.startedAt,
      startTime: this.startTime,
      home: this.elected?.home ?? this.home,
      installation: process.argv[1] ?? '',
      graphFormat: MANIFEST_FORMAT,
      // The set of ledger step names this build knows: the ladder, which is
      // what a client compares against and what a live ledger is classified
      // by. The ledger *is* the schema version (specification `01M21RJYQP`,
      // decision 6) — there is no integer beside it.
      localStateSchema: LocalState.schema,
      // Null unless a local-state migration failed: the phase it stopped in
      // and why, so an operator has somewhere to start.
      localStateMigration: this.localStateHold,
      stop: this.stopMarker,
      pending: this.pending(),
      socket: this.socketPath,
      repo: this.repoHint,
    };
  }

  private controlRefusal(code: string, message: string, details?: unknown): ControlError {
    return { ok: false, control: CONTROL_VERSION, error: { code, message, details } };
  }

  private async handleControl(
    control: { version: number; name: string },
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (control.version !== CONTROL_VERSION) {
      // Refused clearly, and pointed at whose controls to use instead: a
      // client speaking a control version this service does not know is a
      // client from a build that arrived after it, and the fix is to talk to
      // the installation that is actually running (specification
      // `01M21RJYQP`, decision 4).
      req.resume();
      send(
        400,
        this.controlRefusal(
          ORK_CONTROL_VERSION,
          `this ork service speaks control v${CONTROL_VERSION}, not v${control.version} — ` +
            `use the controls of the installation that is running it (${
              process.argv[1] ?? 'unknown'
            }, build ${this.build.id}), or stop it with that installation's own ork`,
          {
            supported: [CONTROL_VERSION],
            requested: control.version,
            installation: process.argv[1] ?? null,
            build: this.build.id,
            home: this.elected?.home ?? this.home,
          },
        ),
      );
      return;
    }
    if (control.name === 'health' && req.method === 'GET') {
      req.resume();
      send(200, this.controlHealth());
      return;
    }
    if (control.name === 'stop' && req.method === 'POST') {
      const body = await readBody(req).catch(() => null);
      let asked: { epoch?: unknown; by?: unknown } = {};
      if (body !== null && body !== '') {
        try {
          asked = JSON.parse(body) as { epoch?: unknown; by?: unknown };
        } catch {
          send(400, this.controlRefusal('ORK_BAD_REQUEST', 'invalid JSON'));
          return;
        }
      }
      const result = this.requestStop({
        epoch: typeof asked.epoch === 'string' ? asked.epoch : undefined,
        by: typeof asked.by === 'string' ? asked.by : null,
      });
      send(result.ok ? 200 : 409, result);
      return;
    }
    req.resume();
    send(
      404,
      this.controlRefusal(
        'ORK_BAD_REQUEST',
        `control v${CONTROL_VERSION} has no ${req.method} ${control.name}`,
      ),
    );
  }

  /**
   * A control-v1 stop: close ordinary admission and drain.
   *
   * The order is the whole of the contract, and every step of it is a refusal
   * point (specification `01M21RJYQP`, decision 2):
   *
   * 1. The epoch names the service the caller meant. A stale one fails rather
   *    than stopping whatever happens to be running now.
   * 2. The intentional-stop sequence is recorded **durably, first**. If it
   *    cannot be persisted the stop is rejected with ORK_CONTROL_STORAGE and
   *    *admission is unchanged* — the service goes on accepting work, because
   *    an intentional stop that no reader can see is worse than no stop at
   *    all: an already-open UI would restart the service the operator meant
   *    to end.
   * 3. Only then does admission close, and the drain begin.
   *
   * Synchronous down to the answer, deliberately: what the caller is told is
   * "the marker is on disk and admission is shut", and both are true by the
   * time this returns.
   */
  requestStop(input: { epoch?: string; by?: string | null } = {}): ControlStopResult | ControlError {
    if (input.epoch === undefined) {
      // A stop names the service it means. One that names nothing would stop
      // whatever happens to be running now, which is the mistake the epoch
      // exists to make impossible; read the control health and name it.
      return this.controlRefusal(
        ORK_CONTROL_EPOCH,
        `this ork service is epoch ${this.epoch}, and the stop named no epoch — read the ` +
          'control health and stop the service it names',
        { epoch: this.epoch, named: null },
      );
    }
    if (input.epoch !== this.epoch) {
      return this.controlRefusal(
        ORK_CONTROL_EPOCH,
        `this ork service is epoch ${this.epoch}, and the stop named ${input.epoch} — the ` +
          'service you meant has already been replaced; read the control health again and stop ' +
          'the one that is running',
        { epoch: this.epoch, named: input.epoch },
      );
    }
    if (this.state === 'draining' || this.state === 'stopped') {
      // Idempotent, not a refusal: two operators asking for one stop is one
      // stop, and the second must not be told something went wrong.
      return {
        ok: true,
        control: CONTROL_VERSION,
        accepted: false,
        epoch: this.epoch,
        state: this.state,
        stop: this.stopMarker ?? {
          sequence: 0,
          kind: 'graceful',
          at: new Date().toISOString(),
          reason: null,
          by: null,
        },
        pending: this.pending(),
      };
    }
    let marker: StopMarker;
    try {
      marker = recordStopMarker({
        home: this.elected.home,
        kind: 'graceful',
        by: input.by ?? null,
        // Written around the marker: the live document, with the state it is
        // about to be in. A reader that sees the marker sees `draining` beside
        // it rather than a stale `ready`.
        patch: { ...this.diagnostics(), state: 'draining' },
      }).marker;
    } catch (err) {
      return this.controlRefusal(
        ORK_CONTROL_STORAGE,
        (err as Error).message,
        { home: this.elected.home, state: this.state },
      );
    }
    this.stopMarker = marker;
    this.state = 'draining';
    this.beginDrain();
    return {
      ok: true,
      control: CONTROL_VERSION,
      accepted: true,
      epoch: this.epoch,
      state: this.state,
      stop: marker,
      pending: this.pending(),
    };
  }

  /**
   * The supervision this daemon offers its repository contexts, or null.
   *
   * Resolved once, at first use, and then cached: the host path comes from
   * this artifact's own build manifest and does not change under a running
   * process. An elected daemon was launched *by* the host, so one is always
   * there; a set that ships none is a broken installation, and
   * `supervisionFor` refuses rather than letting Git run unfenced.
   */
  private supervision(): Supervision {
    if (this.supervisor === null) {
      this.supervisor = supervisionFor({
        homeLockFd: this.elected.lockFd,
        build: this.build.id,
        onHostLost: (reason) => this.hostLost(reason),
      });
    }
    return this.supervisor;
  }

  /**
   * The native host stopped being runnable: stop taking work, finish what was
   * started, exit.
   *
   * "On host loss the daemon stops accepting work and exits after settling
   * already-started filesystem work; inherited descriptors continue fencing
   * surviving writers" (specification `01M21RJYQP`, decision 2). This is a
   * drain, and deliberately the *same* drain a graceful stop runs: accepted
   * work completes, every repository context closes, and each of those waits
   * for its own supervised children before releasing a lock. What it is not is
   * a graceful stop — no intentional-stop marker is recorded, because nobody
   * intended this and an already-open UI should be free to start a repaired
   * service again without a Reconnect.
   *
   * Idempotent: many children can discover one dead host at once.
   */
  hostLost(reason: string): void {
    if (this.hostLoss !== null) return;
    this.hostLoss = reason;
    process.stderr.write(`ork-daemon: host loss: ${reason}\n`);
    if (this.state === 'draining' || this.state === 'stopped') return;
    this.state = 'draining';
    this.beginDrain();
  }

  /** Why supervision was lost, or null while it holds. */
  get hostLossReason(): string | null {
    return this.hostLoss;
  }

  /**
   * Broadcast the drain, report progress on the cadence, and finish.
   *
   * The first frame goes out immediately, so a connected client learns the
   * endpoint it is on is leaving; the rest arrive every `drainProgressMs` with
   * the counts falling. Progress is written to the diagnostics as well as
   * broadcast, so an observer with no socket — the native host, a CLI of
   * another build — can watch the same numbers.
   */
  private beginDrain(): void {
    const at = Date.now();
    this.draining = { at, timer: null };
    this.writeDiagnostics();
    this.broadcast(this.drainingEvent(0));
    const timer = setInterval(() => {
      if (this.draining === null) return;
      this.writeDiagnostics();
      this.broadcast(this.drainingEvent(Date.now() - at));
    }, this.drainProgressMs);
    timer.unref?.();
    this.draining.timer = timer;
    void this.completeDrain();
  }

  private drainingEvent(waitedMs: number): ServerEvent {
    return {
      type: 'draining',
      epoch: this.epoch,
      stop: this.stopMarker ?? {
        sequence: 0,
        kind: 'graceful',
        at: new Date(this.draining?.at ?? Date.now()).toISOString(),
        reason: null,
        by: null,
      },
      pending: this.pending(),
      waitedMs,
    };
  }

  /**
   * Wait for everything that was accepted, then stop.
   *
   * No deadline anywhere in here: the loop ends when the work ends. Both
   * counters have to reach zero *together* — a request still in flight can
   * queue another commit, and a queue that just emptied can be refilled by the
   * request that was awaiting it — so the check is repeated after each wait
   * rather than taken once.
   */
  private async completeDrain(): Promise<void> {
    while (this.pendingOps > 0 || this.pending().commits > 0) {
      // Every open repository's queue, not just one: the elected service holds
      // as many as it has repositories open, and the drain owes all of them.
      await this.registry.idle();
      // A short wait rather than a hot spin: local state's own queue is the one
      // counter with nothing here to await on, and it empties on its own.
      if (this.pendingOps > 0 || this.pending().commits > 0) {
        await new Promise((done) => setTimeout(done, 25));
      }
    }
    if (this.draining?.timer) clearInterval(this.draining.timer);
    this.draining = null;
    await this.stop();
    this.onDrained?.();
  }

  /**
   * The refusal an ordinary request gets when the service is not accepting
   * any, or null when it is.
   *
   * Draining is the interesting one: a client that arrives while the owner is
   * finishing its accepted work is told so in a code it can branch on, and
   * told what to do about it — wait for the locks to be released, then start
   * again, which will be a new service with a new epoch.
   */
  private admissionRefusal(): { code: string; message: string } | null {
    if (this.state === 'ready') return null;
    if (this.state === 'draining' || this.state === 'stopped') {
      return {
        code: ORK_DRAINING,
        message:
          `the ork service for ${this.home} is draining: it is completing the work it already ` +
          'accepted and is taking no more. start again once it has released its locks ' +
          '(ork daemon start) — that will be a new service',
      };
    }
    if (this.state === 'maintenance') {
      // Two causes, and an operator has to be told which one has them: a
      // schema upgrade or fresh initialization finishes on its own, while an
      // interrupted cutover waits for the command that resumes it.
      const held = this.cutoverHold;
      return {
        code: ORK_SERVICE_MAINTENANCE,
        message:
          held === null
            ? `the ork service for ${this.home} is in maintenance: it is doing whole-home work ` +
              'on local state and admits no ordinary request until that is complete. health and ' +
              'stop still answer (ork daemon status)'
            : `the ork service for ${this.home} is in maintenance: its initial cutover ` +
              `${held.migration} stopped in '${held.phase}'` +
              (held.error === null ? '' : ` — ${held.error}`) +
              '. no ordinary request is admitted until it finishes. read what it left with ' +
              `\`ork migrate status ${held.migration}\` and continue it with ` +
              `\`ork migrate resume ${held.migration}\`; health and stop still answer`,
      };
    }
    return {
      code: ORK_SERVICE_STARTING,
      message: `the ork service for ${this.home} is ${this.state}, not ready`,
    };
  }

  /**
   * Is this the request the lost-reply seam is pointed at?
   *
   * Reads the op out of the body rather than being wired into dispatch,
   * because what has to be provable is that the *answer* was lost after the
   * work was done — not that the daemon took a different path.
   */
  private dropsReplyFor(body: string): boolean {
    if (this.dropReplyFor === null) return false;
    try {
      return (JSON.parse(body) as { op?: unknown }).op === this.dropReplyFor;
    } catch {
      return false;
    }
  }

  private async handleRpc(body: string, ui = false): Promise<RpcResponse> {
    let request: RpcRequest;
    try {
      request = JSON.parse(body) as RpcRequest;
    } catch {
      return { ok: false, error: { code: 'ORK_BAD_REQUEST', message: 'invalid JSON' } };
    }
    const op = request?.op;
    const unknown: RpcResponse = {
      ok: false,
      error: { code: 'ORK_BAD_REQUEST', message: `unknown op '${String(op)}'` },
    };
    if (typeof op !== 'string' || !Array.isArray(request.args)) return unknown;
    // Admission, before anything is dispatched. An accepted operation is one
    // the drain then waits for; a refused one leaves nothing behind, which is
    // what lets "closed admission" and "completes what it accepted" both be
    // true at once (specification `01M21RJYQP`, decision 2).
    const closed = this.admissionRefusal();
    // One exemption, and it is narrow: whole-home maintenance admits the
    // cutover and the session ops that make it addressable at all.
    //
    // "Expose migration status, resume, and recovery inspection without normal
    // graph admission" (decision 9). A cutover interrupted between checkpoints
    // keeps this home in maintenance across restarts, and the operation that
    // finishes it is `cutover.start` — an op refused by the state it exists to
    // leave would be a home with no way out of it. Draining and starting are
    // *not* exempt: those are a service on its way somewhere else, and there
    // is nothing for a cutover to run inside.
    if (closed !== null && !(this.state === 'maintenance' && maintenanceAdmits(op))) {
      return { ok: false, error: closed };
    }
    return this.handleSessionRpc(op, request, ui);
  }

  /**
   * The elected service's dispatch: a session, then a handle, then the store.
   *
   * "Every ordinary request carries a request correlation ID and session ID;
   * repository operations additionally require a daemon-issued opaque random
   * handle" (specification `01M21RJYQP`, decision 4). So the order here is not
   * a style: a request with no session never reaches a repository, a global
   * operation never reads a handle as a selection, and a graph operation never
   * runs without one context's fingerprint having been validated first.
   *
   * The correlation ID is carried and echoed, never acted on and never used to
   * deduplicate: "request IDs are correlation only, not durable receipts".
   */
  private async handleSessionRpc(op: string, request: RpcRequest, ui: boolean): Promise<RpcResponse> {
    const correlation = typeof request.id === 'string' ? request.id : undefined;
    const answer = (response: RpcResponse): RpcResponse =>
      correlation === undefined ? response : { ...response, id: correlation };
    try {
      // The one op with no session behind it, for the obvious reason. The
      // build was validated before the body was even read.
      if (op === 'session.open') {
        const session = this.registry.openSession();
        return answer({
          ok: true,
          result: {
            session: session.id,
            epoch: this.epoch,
            build: this.build.id,
            heartbeatMs: this.registry.heartbeatMs,
            expiryMs: this.registry.expiryMs,
          } satisfies SessionOpenResult,
        });
      }
      const session = this.registry.requireSession(request.session);
      if (op === 'session.close') {
        const closed = this.registry.closeSession(session.id);
        return answer({ ok: true, result: closed });
      }
      // Naming the session already touched it (`requireSession`); this op
      // exists for the client that has nothing else to name it in — a CLI
      // sitting on a ten-minute sync, a window nobody is typing in.
      if (op === 'session.heartbeat') {
        return answer({ ok: true, result: this.registry.heartbeat(session) });
      }
      if (op === 'repo.open') {
        const [input] = request.args;
        const asked = (input ?? {}) as {
          checkout?: unknown;
          init?: unknown;
          maintenance?: unknown;
        };
        if (typeof asked.checkout !== 'string' || asked.checkout.length === 0) {
          return answer({
            ok: false,
            error: { code: 'ORK_BAD_REQUEST', message: 'repo.open takes the invoking checkout' },
          });
        }
        // Awaited inside the try, not returned out of it: a `repo.open` that
        // refuses — owned elsewhere, identity unsupported, unavailable — must
        // become a typed RPC refusal, and a rejection returned past this catch
        // would instead escape as an unhandled rejection.
        return await this.accept(async () =>
          answer({
            ok: true,
            result: await this.registry.open(session, {
              checkout: asked.checkout as string,
              ...(asked.init === true ? { init: true } : {}),
              // A maintenance open is how a fenced repository is reached at
              // all: "expose migration status, resume, and recovery
              // inspection without normal graph admission" (specification
              // `01M21RJYQP`, decision 9). It hands back a handle whose
              // context refuses every ordinary operation, and it is still
              // refused outright when the fence names another home — only
              // the owner may resume.
              ...(asked.maintenance === true ? { maintenance: true } : {}),
            }),
          }),
        );
      }
      if (op === 'repo.close') {
        const [handle] = request.args;
        const released =
          typeof handle === 'string' ? this.registry.releaseHandle(session, handle) : false;
        return answer({ ok: true, result: { released } });
      }
      if (isGlobalOp(op)) {
        // "Global preferences and application state use distinct global
        // operations and reject a repository handle instead of interpreting it
        // as current selection."
        this.registry.rejectHandle(request.handle);
        // The UI's own credentials cross the private socket and nothing else.
        // A caller on the loopback listener already holds the bearer — it is
        // how it got here — and handing it back on a transport a page can
        // reach would put a credential somewhere a page could log it.
        if (op === 'ui.credentials') return answer(this.uiCredentials(ui));
        return answer(await this.accept(() => this.handleDaemonOp(op as DaemonOp, request.args)));
      }
      if (isViewOp(op)) {
        // The one daemon family that *requires* a handle. A repository view
        // belongs to a registration, and the handle is how a session names one
        // it is entitled to — the registration comes off the handle and never
        // out of an argument, so a session cannot write another repository's
        // tabs by naming its ID.
        //
        // `requireHandleRecord` rather than `acquireHandle`: this touches
        // local state and never the store, so there is no context to make live
        // and no repository lock to reacquire. A view flushed for a repository
        // whose context has been evicted still lands.
        const record = this.registry.requireHandleRecord(session, request.handle);
        return answer(
          await this.accept(() => this.handleViewOp(op as ViewOp, record.registration, request.args)),
        );
      }
      if (isNavOp(op)) {
        // The third handle-requiring daemon family. "Explicit zoom carries the
        // CLI's repository handle and full resolved node ID" (decision 8): a
        // window told to navigate to a bare node ID would have to guess which
        // of this service's graphs it belongs to, and two clones hold matching
        // IDs.
        //
        // `requireHandleRecord` rather than `acquireHandle`: a zoom reads no
        // graph. Making a repository live so that a window could be *asked* to
        // look at it would let an agent reopen an evicted repository by
        // pointing at it.
        const record = this.registry.requireHandleRecord(session, request.handle);
        return answer(
          await this.accept(() =>
            this.handleNavOp(op as NavOp, record.registration, record.checkout, request.args),
          ),
        );
      }
      if (isCutoverOp(op)) {
        // No handle: this op's subject is the home, and it opens the
        // repositories it converts itself under a session of its own. A handle
        // offered here is rejected exactly as a global op rejects one.
        this.registry.rejectHandle(request.handle);
        return answer(await this.accept(() => this.handleCutoverOp(request.args)));
      }
      if (isMigrationOp(op)) {
        // A pin, not merely a handle record: the conversion runs against a
        // live context — its store, its lane, its supervised runner and the
        // repository lock it holds — so the context has to be made live and
        // held there for as long as this takes.
        const pinned = await this.registry.acquireHandle(session, request.handle);
        return answer(
          await this.accept(async () => {
            try {
              return await this.handleMigrationOp(op as MigrationOp, pinned.context);
            } catch (err) {
              const e = err as Error & { code?: string; details?: unknown };
              return { ok: false, error: refusalOf(e) };
            } finally {
              pinned.release();
            }
          }),
        );
      }
      if (isTetherOp(op)) {
        // The second daemon family that *requires* a handle, and for the same
        // reason the view ops do: a tether is repository-qualified, and the
        // registration comes off the handle rather than out of an argument.
        //
        // `requireHandleRecord` rather than `acquireHandle`: this writes local
        // state and reads the atc session map, and touches no store — a worker
        // tethering must not be the thing that reopens an evicted repository.
        // The pin a *verified* tether takes is the reconcile's, and it is
        // taken by registration, not by handle.
        const record = this.registry.requireHandleRecord(session, request.handle);
        return answer(
          await this.accept(() =>
            this.handleTetherOp(op as TetherOp, record.registration, record.checkout, request.args),
          ),
        );
      }
      if (!isClientOp(op)) {
        return answer({
          ok: false,
          error: { code: 'ORK_BAD_REQUEST', message: `unknown op '${op}'` },
        });
      }
      // Routed by handle to its context, and validated under repository
      // ownership before the store is touched.
      //
      // `acquireHandle` rather than `requireHandle`: the operation **pins**
      // its context for as long as it runs, so nothing evicts the repository
      // underneath it, and a handle whose context was already evicted
      // reacquires the repository — lock, incarnation and maintenance fence —
      // and rebuilds it here (specification `01M21RJYQP`, decision 3).
      const write = MUTATING_OPS.has(op);
      const pinned = await this.registry.acquireHandle(session, request.handle);
      const context = pinned.context;
      return answer(
        await this.accept(async () => {
          try {
            const result = await context.run(
              async () => {
                const method = context.client[op] as (...a: unknown[]) => Promise<unknown>;
                return method.apply(context.client, request.args);
              },
              write,
              // The op name, so a migrate-required repository can answer the
              // one store operation it still serves — `info` — and refuse the
              // rest with the code that names the command (`01M21W89QQ`).
              op,
            );
            // A mutation is a change this repository's subscribers are owed,
            // in its own sequence. The watcher is the belt-and-braces path for
            // edits that never came through here at all.
            if (write) context.markChanged();
            // Every repository-routed answer advertises the sequence the graph
            // it was served from had reached: a read that ran beside a write
            // is allowed to be the older picture, and the client is told which
            // picture it got rather than left to assume.
            return { ok: true, result, sequence: context.sequence } satisfies RpcResponse;
          } catch (err) {
            // Through `refusalOf`, so a body conflict's `details` — the
            // current body and version an editor needs to reconcile — reaches
            // the client rather than being flattened to a code and a message.
            const e = err as Error & { code?: string; details?: unknown };
            return { ok: false, error: refusalOf(e), sequence: context.sequence };
          } finally {
            // The pin is given back the moment the operation answers — not
            // when the client reads the answer, which is not this service's
            // business — and the eviction clock starts from here.
            pinned.release();
          }
        }),
      );
    } catch (err) {
      const e = err as Error & { code?: string; details?: unknown };
      return answer({ ok: false, error: refusalOf(e) });
    }
  }

  /**
   * Run an accepted operation, counted.
   *
   * The count is what a drain waits on and what its progress reports, so it
   * has to bracket the whole operation — including the parts that fail. A
   * client hanging up does not decrement it either: disconnection never
   * cancels accepted work, so the work goes on and the drain goes on waiting
   * for it.
   */
  private async accept(run: () => Promise<RpcResponse>): Promise<RpcResponse> {
    this.pendingOps += 1;
    try {
      return await run();
    } finally {
      this.pendingOps -= 1;
    }
  }

  /**
   * `ui.credentials`: the loopback port and bearer, over the private socket.
   *
   * This is the exchange the native chassis uses. It never opens the socket
   * itself — it spawns the packaged CLI on Bun in its credentials mode, which
   * connects here, prints one JSON line and exits (specification
   * `01M21RJYQP`, decision 2). The bearer crosses the 0600 socket to the
   * process that is about to open the window and goes nowhere else: not into
   * health output, not into a log line, not into a URL anybody displays.
   */
  private uiCredentials(ui: boolean): RpcResponse {
    if (ui) {
      return {
        ok: false,
        error: {
          code: 'ORK_BAD_REQUEST',
          message:
            'the ui credentials are answered on the private socket only. a caller on the ' +
            'loopback listener already holds the bearer it authenticated with',
        },
      };
    }
    const endpoint = this.uiEndpoint;
    if (endpoint === null) {
      return {
        ok: false,
        error: {
          code: ORK_NO_UI_LISTENER,
          message:
            `the ork service for ${this.home} opened no loopback listener (it was started with ` +
            '--no-ui), so it has no ui credentials to hand over. stop it and start it without ' +
            'that flag',
        },
      };
    }
    const credentials: UiCredentials = {
      port: endpoint.port,
      token: endpoint.token,
      build: this.build.id,
      home: this.elected?.home ?? this.home,
    };
    return { ok: true, result: credentials };
  }

  /**
   * The ops with no store behind them: `zoom`, and the tether surface.
   *
   * What it carries beyond the id is passed through rather than acted on. The
   * daemon knows which windows are connected; it does not know what a tab or a
   * neighbourhood is, and every argument it forwards untouched is a rule it
   * cannot fall out of step with.
   *
   * Synchronous, and deliberately so — a broadcast is a `send` per socket and
   * there is nothing to await. Delivery is not confirmed either: the answer is
   * "the frame went to N windows", never "N windows moved". A window with its
   * camera locked, or drawing a canvas the node is filtered off, refuses the
   * move by its own rules and the CLI cannot see that from here. Reporting
   * how many were told is honest; reporting how many obeyed would not be.
   */
  private async handleDaemonOp(op: DaemonOp, args: unknown[]): Promise<RpcResponse> {
    switch (op) {
      case 'session.open':
      case 'session.close':
      case 'session.heartbeat':
      case 'cutover.start':
      case 'repo.open':
      case 'repo.close':
      case 'ui.credentials':
        // Answered before this switch — by `handleSessionRpc`, where the
        // session and the registry are, and by `uiCredentials`, which needs to
        // know which transport asked. Unreachable, and typed so the compiler
        // agrees.
        return { ok: false, error: { code: 'ORK_BAD_REQUEST', message: `'${op}' is answered elsewhere` } };
      case 'view.read':
      case 'view.write':
      case 'tether':
      case 'untether':
      case 'migration.status':
      case 'migration.start':
        // Answered by `handleViewOp` and `handleTetherOp`, which have the
        // registration the handle named. Unreachable here, and typed so the
        // compiler agrees.
        return { ok: false, error: { code: 'ORK_BAD_REQUEST', message: `'${op}' is answered elsewhere` } };
      case 'state.read': {
        const state = this.requireLocalState();
        return { ok: true, result: await state.applicationState() };
      }
      case 'state.patch': {
        const [input] = args;
        if (!isRecord(input)) {
          return {
            ok: false,
            error: { code: 'ORK_BAD_REQUEST', message: 'state.patch takes a patch object' },
          };
        }
        for (const key of Object.keys(input)) {
          if (key !== 'open' && key !== 'selected' && key !== 'preferences') {
            return {
              ok: false,
              error: { code: 'ORK_BAD_REQUEST', message: `'${key}' is not an application-state field` },
            };
          }
        }
        const state = this.requireLocalState();
        // Acknowledgement follows commit: this awaits the transaction and the
        // reply carries the state that was actually stored. "Never report
        // persistence before acknowledgement" is the await, and it is the
        // whole of it (specification `01M21RJYQP`, decision 6).
        return { ok: true, result: await state.patchApplicationState(input as ApplicationStatePatch) };
      }
      case 'tethers': {
        // The whole home's table, every registration of it, whatever the
        // connection state. `verified` is the reader's cue that a settled
        // snapshot has seen the session; state and lastMsg are withheld
        // without one — stale liveness shown as live is worse than none.
        const connected = this.atc.connection === 'connected';
        const entries = this.tethers.list().map((tether) => {
          const session = this.atc.agentSessions.get(tether.agentSessionID);
          const live = connected && tether.verified && session !== undefined;
          return {
            node: tether.node,
            registration: tether.registration,
            repo: tether.repo,
            agentSessionID: tether.agentSessionID,
            createdAt: tether.createdAt,
            state: live ? session.state : null,
            lastMsg: live ? session.lastMsg : null,
            verified: live,
            unusable: tether.unusable,
          } satisfies TetherListEntry;
        });
        return { ok: true, result: { atc: this.atc.connection, tethers: entries } satisfies TethersResult };
      }
      case 'zoom':
        // Answered by `handleNavOp`, which has the registration and the
        // checkout the handle named. Unreachable here, and typed so the
        // compiler agrees.
        return { ok: false, error: { code: 'ORK_BAD_REQUEST', message: `'${op}' is answered elsewhere` } };
    }
  }

  /**
   * Local state, or the refusal that says why not.
   *
   * "A local-state failure after ready does not change the service state:
   * local-state operations fail with ORK_LOCAL_STATE_UNAVAILABLE, operations
   * on already-open repository contexts continue" (specification
   * `01M21RJYQP`, decision 2). So this is a per-operation refusal and never a
   * state change: the window keeps its graph and is told its arrangement could
   * not be saved, which is what makes the visible error and its Retry
   * meaningful rather than a second way of saying "offline".
   */
  private requireLocalState(): LocalState {
    const state = this.localState;
    if (state === null) {
      throw new OrkError(
        `the ork service for ${this.home} has no local state open, so it cannot read or write ` +
          'the arrangement',
        ORK_LOCAL_STATE_UNAVAILABLE,
      );
    }
    return state;
  }

  /**
   * One repository's view, addressed by the handle the session already holds.
   *
   * The registration is the caller's *only* through this argument, which the
   * dispatcher took off the handle. Nothing here reads a registration ID out
   * of `args`, and that is the whole of the isolation: two clones hold nodes
   * with identical IDs, and a view op that trusted an argument would be a way
   * to write one repository's tabs into the other's row.
   */
  private async handleViewOp(
    op: ViewOp,
    registration: string,
    args: unknown[],
  ): Promise<RpcResponse> {
    const state = this.requireLocalState();
    if (op === 'view.read') {
      return { ok: true, result: await state.repositoryView(registration) };
    }
    const [input] = args;
    if (!isRecord(input)) {
      return {
        ok: false,
        error: { code: 'ORK_BAD_REQUEST', message: 'view.write takes a patch object' },
      };
    }
    for (const key of Object.keys(input)) {
      if (key !== 'tabs' && key !== 'presentation') {
        return {
          ok: false,
          error: { code: 'ORK_BAD_REQUEST', message: `'${key}' is not a repository-view field` },
        };
      }
    }
    // Awaited: the reply is the acknowledgement, and it carries the row as it
    // was committed. Nothing is reported saved before the transaction ends.
    return { ok: true, result: await state.writeRepositoryView(registration, input as RepositoryViewPatch) };
  }

  /**
   * The two tether ops that name a repository, addressed by the handle the
   * session already holds.
   *
   * The registration comes off the handle and never out of an argument, for
   * the same reason a view op's does: two independent clones hold nodes with
   * identical IDs, and a tether op that trusted an argument would be a way to
   * bind a worker to the wrong repository's node — and then to follow a real
   * attachment into the wrong graph.
   */
  /**
   * `ork zoom`: issue one navigation against the repository the handle names.
   *
   * The arguments are a node ID and the `--new-tab` flag, and neither is
   * interpreted here beyond its shape. What a tab is, where a new one is
   * rooted and how near a neighbourhood reaches are the window's rulings; a
   * daemon with an opinion about them would be a second place to change when
   * one moves.
   */
  private async handleNavOp(
    op: NavOp,
    registration: string,
    checkout: string,
    args: unknown[],
  ): Promise<RpcResponse> {
    void op;
    const [id, newTab] = args;
    if (typeof id !== 'string' || id.length === 0) {
      return { ok: false, error: { code: 'ORK_BAD_REQUEST', message: 'zoom takes a node id' } };
    }
    // Absent is `false` — the flag arrived after the op did, and an older CLI
    // asking for a plain zoom should get one rather than a bad request.
    if (newTab !== undefined && typeof newTab !== 'boolean') {
      return {
        ok: false,
        error: { code: 'ORK_BAD_REQUEST', message: 'zoom takes a boolean new-tab flag' },
      };
    }
    return this.navigate({
      registration,
      checkout,
      id,
      form: newTab === true ? 'new-tab' : 'plain',
    });
  }

  /**
   * The two operations a repository below format 3 answers, and the only two
   * that reach a fenced repository at all.
   *
   * They are the daemon's own, not the store's: what they are about is a
   * repository this build declines to read as a graph, so there is nothing for
   * a `ClientOp` to ask. `migration.start` runs decision 9's repository-scoped
   * maintenance inside this ready service — the target's admission closes, its
   * lane drains, and every other repository this service holds goes on
   * answering throughout.
   */
  /**
   * Whole-home maintenance, entered by the cutover and left only by it.
   *
   * "Whole-home maintenance is used only for initial cutover or a SQLite
   * schema upgrade" (decision 2), and this is the cutover's half. The state
   * moves to `maintenance` and every ordinary request is refused with
   * `ORK_SERVICE_MAINTENANCE` until the leave is taken; the controls answer
   * throughout, because the listener was bound before any of this and never
   * stops.
   *
   * The leave is idempotent and is only ever taken on the way out through
   * `ready`. A cutover that stops keeps the home here across restarts, which
   * is what decision 2's table means by "maintenance fails or is interrupted →
   * maintenance, across restarts, until explicit recovery".
   */
  enterWholeHomeMaintenance(): () => void {
    this.state = 'maintenance';
    this.writeDiagnostics();
    let left = false;
    return () => {
      if (left) return;
      left = true;
      // Never back into `draining` or `stopped`: a stop accepted while the
      // cutover ran has already closed admission, and the cutover finishing is
      // not a reason to reopen it. That is read off the state *now*, not the
      // one captured on entry — a stop that arrived during the cutover moved
      // the live state to `draining` under this closure, and the entry state
      // would still say `ready`. Everything else becomes ready — including
      // `maintenance`, which is what this service started in when it found an
      // interrupted cutover, and leaving it there after the resume finished
      // would be a home that could never come back.
      if (this.state !== 'draining' && this.state !== 'stopped') this.state = 'ready';
      this.cutoverHold = null;
      this.writeDiagnostics();
    };
  }

  /**
   * `cutover.start`: run, or finish, this home's initial cutover.
   *
   * The arguments are the operator's declarations, and every one of them is
   * optional — a home whose legacy recents are where the chassis left them and
   * whose old UI supplied no export needs none of them.
   */
  private async handleCutoverOp(args: unknown[]): Promise<RpcResponse> {
    const [input] = args;
    const asked = (input ?? {}) as {
      declared?: unknown;
      recents?: unknown;
      tabExport?: unknown;
      resume?: unknown;
    };
    const declared = Array.isArray(asked.declared)
      ? asked.declared.filter((entry): entry is string => typeof entry === 'string')
      : [];
    try {
      const result: CutoverResult = await runInitialCutover({
        home: this.home,
        registry: this.registry,
        localState: this.localState,
        ladder: LocalState.schema,
        declared,
        recentsPath: typeof asked.recents === 'string' ? asked.recents : null,
        tabExportPath: typeof asked.tabExport === 'string' ? asked.tabExport : null,
        // `ork migrate resume <id>` sets this and nothing else does: a cutover
        // that stopped for explicit recovery is continued by name, never by an
        // ordinary re-run of the cutover command (`01M21W8AJ4`).
        ...(asked.resume === true ? { resume: true } : {}),
        enterMaintenance: () => this.enterWholeHomeMaintenance(),
      });
      return { ok: true, result };
    } finally {
      // What is holding this home, read off the record rather than remembered
      // from the run: the record on disk is the authority, and it is the same
      // thing a restart would read. A cutover that finished cleared it; one
      // that stopped left it, and every ordinary refusal from here on names
      // the migration, the phase and the command that resumes it.
      const interrupted = interruptedCutover(this.home);
      this.cutoverHold =
        interrupted === null
          ? null
          : {
              migration: interrupted.record.migration,
              phase: interrupted.record.state,
              error: interrupted.record.error,
            };
    }
  }

  private async handleMigrationOp(op: MigrationOp, context: RepositoryContext): Promise<RpcResponse> {
    if (op === 'migration.status') {
      return {
        ok: true,
        result: await migrationStatus({
          home: this.home,
          context,
          localState: this.localState,
        }),
      };
    }
    return {
      ok: true,
      result: await runRepositoryMigration({
        home: this.home,
        context,
        registry: this.registry,
        localState: this.localState,
        // The ladder this build knows, which is what the journal row records
        // as the schema target beside the format target.
        ladder: LocalState.schema,
      }),
    };
  }

  private async handleTetherOp(
    op: TetherOp,
    registration: string,
    checkout: string,
    args: unknown[],
  ): Promise<RpcResponse> {
    if (op === 'untether') {
      const [node] = args;
      if (typeof node !== 'string' || node.length === 0) {
        return { ok: false, error: { code: 'ORK_BAD_REQUEST', message: 'untether takes a node id' } };
      }
      // Never a claim: "untether remains an explicit removal of the named
      // repository/node's tether; it does not modify a claim" (decision 8).
      // Nothing on this path can reach node frontmatter — the tether table is
      // local state and the store is not opened here at all.
      const cleared = await this.tethers.untether(registration, node);
      return { ok: true, result: { node, registration, cleared } satisfies UntetherResult };
    }
    const [node, atcId, retether] = args;
    if (typeof node !== 'string' || node.length === 0 || typeof atcId !== 'string' || atcId.length === 0) {
      return {
        ok: false,
        error: { code: 'ORK_BAD_REQUEST', message: 'tether takes a node id and an atc session id' },
      };
    }
    return this.tetherOp(registration, checkout, node, atcId, retether === true);
  }

  /**
   * `ork tether`: resolve the caller's atc session id to its durable
   * `agentSessionID`, then apply the tether under both first-wins rules.
   *
   * The resolution is the half that cannot be done anywhere else. atc mints a
   * fresh session id on every one of its own restarts and injects it into a
   * session's environment, where subagents inherit it; the durable identity is
   * the `agentSessionID` its SessionStart hook reports. "Resolve inherited ATC
   * session counters against ATC's current session map to the stable
   * agent-session UUID before tethering. Persist only UUID plus
   * registration/node" (decision 8) — so the counter is resolved here, against
   * the one listener, and only the UUID is ever written.
   *
   * The error codes are the contract — the ork-implement skill branches on
   * them, so each distinct situation gets a distinct code:
   * - no atc connection at all → ORK_NO_ATC
   * - an id atc does not know → ORK_NO_ATC_SESSION, immediately: after an atc
   *   restart every revived session was minted a NEW id, so a stale one can
   *   never become resolvable by waiting
   * - a known session whose SessionStart hook has not reported its
   *   `agentSessionID` yet → poll, then ORK_ATC_TIMEOUT at the deadline
   * - already tethered elsewhere without --retether → ORK_TETHERED, naming the
   *   repository and node held so the refusal can be resolved deliberately
   * - the target node already held by another session → ORK_TETHER_HELD, and
   *   both bindings stand
   */
  private async tetherOp(
    registration: string,
    checkout: string,
    node: string,
    atcId: string,
    retether: boolean,
  ): Promise<RpcResponse> {
    if (this.atc.connection !== 'connected') {
      return {
        ok: false,
        error: {
          code: 'ORK_NO_ATC',
          message: 'the ork daemon holds no atc connection — is atc running?',
        },
      };
    }
    const staleId: RpcResponse = {
      ok: false,
      error: {
        code: 'ORK_NO_ATC_SESSION',
        message: `atc does not know session '${atcId}' — stale id? atc mints fresh ids on every restart`,
      },
    };
    let session = this.atc.sessions.get(atcId);
    if (!session) return staleId;
    const deadline = Date.now() + this.atcResolveDeadlineMs;
    while (!session.agentSessionID) {
      if (Date.now() >= deadline) {
        return {
          ok: false,
          error: {
            code: 'ORK_ATC_TIMEOUT',
            message:
              `atc session '${atcId}' did not report its agent session id within ` +
              `${Math.round(this.atcResolveDeadlineMs / 1000)}s — has its SessionStart hook run?`,
          },
        };
      }
      await new Promise((resolve) => setTimeout(resolve, this.atcResolvePollMs));
      // atc dropping mid-poll empties the session map with the connection —
      // report THAT, not a "stale id" the caller would misread.
      if (this.atc.connection !== 'connected') {
        return {
          ok: false,
          error: {
            code: 'ORK_NO_ATC',
            message: 'the atc connection was lost while resolving the session — is atc still running?',
          },
        };
      }
      session = this.atc.sessions.get(atcId);
      if (!session) return staleId;
    }
    try {
      // `live` is true because getting here *is* the verification: the session
      // was resolved against a connected listener's current map, which is
      // exactly what "new tether acquisition requires a verified current
      // session" asks for. So the tether pins its repository immediately
      // rather than waiting for a snapshot to restate what was just checked.
      const { applied, entry } = await this.tethers.tether(
        { agentSessionID: session.agentSessionID, registration, node, retether, checkout },
        true,
      );
      return {
        ok: true,
        result: {
          node,
          registration,
          agentSessionID: entry.agentSessionID,
          moved: applied.moved,
          noop: applied.noop,
          verified: entry.verified,
        } satisfies TetherResult,
      };
    } catch (err) {
      if (err instanceof TetheredError || err instanceof TetherHeldError) {
        // Name the held node the way a human reads it — title beside id, and
        // which repository it is in when that is not this one. Best-effort:
        // the bare id still names it if nothing can resolve it.
        const held = await this.describeTether(err.held);
        const message =
          err instanceof TetheredError
            ? `this session is already tethered to ${held}; pass --retether to move it`
            : `another atc session already holds a tether on ${held} — ` +
              'it is theirs until they release it, and --retether does not take it';
        return { ok: false, error: { code: err.code, message } };
      }
      const e = err as Error & { code?: string; details?: unknown };
      return { ok: false, error: refusalOf(e) };
    }
  }

  /**
   * Name a held tether the way a refusal should read: short id, title, and the
   * repository when it is not the one the caller is standing in.
   *
   * Best-effort by design. Resolving a title needs the *right* repository's
   * graph — a tether in another registration cannot be resolved from this one,
   * and a node that has since been archived may not resolve at all — and none
   * of that is worth turning a refusal into a different refusal.
   */
  private async describeTether(held: { registration: string; node: string }): Promise<string> {
    const short = held.node.slice(0, 10).toLowerCase();
    const context = this.registry.contextOf(held.registration);
    let name = short;
    if (context !== null) {
      try {
        const resolved = await context.client.resolve(held.node);
        name = `${short} — ${resolved.fm.title}`;
      } catch {
        /* the bare id it is */
      }
    }
    const repo = this.tethers
      .list()
      .find((row) => row.registration === held.registration && row.node === held.node)?.repo;
    return repo === undefined ? name : `${name} (${repo})`;
  }

  /**
   * atc's session map moved: settle, or stand the tethers down.
   *
   * The two arms are the two halves of decision 8's reconcile rule, and which
   * one runs is decided by the *connection*, never by the contents of the map:
   *
   * - **Disconnected.** Every entry is marked unverified and retained, and its
   *   pin released, immediately. There is no waiting for quiet: the map is
   *   already empty, and a timer that fired against it would read a lost
   *   connection as an empty fleet.
   * - **Connected.** Wait for the settle. atc replays its fleet on connect as
   *   upserts with no completeness marker, so only "a connected listener that
   *   has received no session upsert for 250 ms" is a snapshot at all, and
   *   only a snapshot may remove anything.
   *
   * The timer is scheduled, not sliding: a fleet chatty enough never to go
   * quiet must not starve the reconcile out of existence.
   */
  private onAtcChange(): void {
    if (this.atc.connection !== 'connected') {
      this.tethers.disconnected();
      return;
    }
    if (this.tetherReconcileTimer) return;
    this.tetherReconcileTimer = setTimeout(() => {
      this.tetherReconcileTimer = null;
      // The connection may have gone in the quiet window; the map went with
      // it, and reconciling against that would delete every live tether.
      if (this.atc.connection !== 'connected') {
        this.tethers.disconnected();
        return;
      }
      // Verification can drop tethers and take repository pins, both of which
      // are presence changes — an exited worker's dot leaves on the broadcast
      // the table itself schedules. Nothing is awaited here and nothing can
      // reject: `settled` owns its own failures, because an unhandled
      // rejection on this path would take the daemon down.
      void this.tethers.settled(this.atc.agentSessions);
    }, TETHER_RECONCILE_DELAY_MS);
    this.tetherReconcileTimer.unref?.();
  }

  /**
   * The whole presence picture, as one event: tri-state atc health plus the
   * full tether table joined against the session map. Always the full table —
   * it is tiny — and built in every connection state: the window decides what
   * renders, and while disconnected it renders nothing by rule.
   *
   * A tether whose session reads `exited` is omitted rather than sent: exited
   * sessions auto-untether (the reconcile a moment behind this broadcast) and
   * never render, so a row for one would only be a dot flickering on its way
   * out. A tether whose session the map cannot answer for — disconnected, or
   * a snapshot gap — rides with `state: 'unknown'`, which the window's
   * three-way collapse reads as idle if it ever renders it at all.
   */
  private presenceEvent(): ServerEvent {
    const tethers = [];
    for (const tether of this.tethers.list()) {
      const session = this.atc.agentSessions.get(tether.agentSessionID);
      if (session?.state === 'exited') continue;
      tethers.push({
        node: tether.node,
        // The registration, because a node ID is not an identity: two clones
        // hold matching IDs and a window drawing every row it is sent would
        // light up the wrong canvas. The window matches this against the
        // repository it has selected.
        registration: tether.registration,
        state: session?.state ?? 'unknown',
        lastMsg: session?.lastMsg ?? '',
      });
    }
    // The atc listener's connection generation, and where the sequence has
    // reached inside it. A generation change resets the sequence to zero, so
    // "0" reads as *this is the first picture of this connection* rather than
    // as a number somebody has to remember not to compare across generations.
    this.syncPresenceGeneration();
    return {
      type: 'presence',
      atc: this.atc.connection,
      tethers,
      generation: this.presenceGeneration,
      sequence: this.presenceSequence,
    };
  }

  /**
   * The presence picture as a *broadcast*: the sequence advances once, here.
   *
   * A stream that attaches mid-connection is sent `presenceEvent()` and reads
   * whatever number the last broadcast reached, so every client of one
   * generation agrees about what sequence a given picture had.
   */
  private nextPresenceEvent(): ServerEvent {
    this.syncPresenceGeneration();
    this.presenceSequence += 1;
    return this.presenceEvent();
  }

  /** A new atc connection is a new generation, and its sequence starts over. */
  private syncPresenceGeneration(): void {
    if (this.atc.generation === this.presenceGeneration) return;
    this.presenceGeneration = this.atc.generation;
    this.presenceSequence = 0;
  }

  /**
   * Broadcast presence, at most once per throttle window: the leading change
   * goes out immediately, changes inside the window coalesce, and a dirty
   * window sends the settled picture once at its close. The event is built at
   * send time, never at schedule time, so what leaves is always the current
   * table rather than the one the first change saw.
   */
  private schedulePresenceBroadcast(): void {
    if (this.presenceTimer) {
      this.presenceDirty = true;
      return;
    }
    this.broadcastUi(this.nextPresenceEvent());
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      if (this.presenceDirty) {
        this.presenceDirty = false;
        this.schedulePresenceBroadcast();
      }
    }, this.presenceThrottleMs);
    this.presenceTimer.unref?.();
  }

  /**
   * A real `SessionAttached` arrived from atc: tell the windows, in one event.
   *
   * The daemon's whole job here is *reporting*, and that is the change this
   * ticket made. It used to filter, debounce and then broadcast a navigation;
   * the debounce moved to the window at its existing value because the window
   * owns Follow, and a debounce whose cancel conditions — Follow switched off,
   * the listener disconnecting — live in another process is one that cannot be
   * cancelled (specification `01M21RJYQP`, decision 8).
   *
   * One filter stays here, and it is not a policy: an attach of a session with
   * no tether names no repository and no node, so there is no attachment event
   * to carry. Everything a window decides — is Follow on, is this target still
   * valid, did a burst settle — it decides for itself.
   *
   * Nothing is synthesized. Not from the reconnect snapshot, not from a tether
   * appearing after the fact, because the listener never synthesizes an attach
   * either (`atc.ts`). A session tethered a moment after it was attached to
   * simply follows on its NEXT attach.
   *
   * Broadcast to every attached webview, like presence and unlike a navigation
   * command: this is a fact about the fleet rather than an instruction with a
   * caller waiting on its answer.
   */
  private onAtcAttach(session: AtcSession): void {
    if (!session.agentSessionID) return;
    const tether = this.tethers.get(session.agentSessionID);
    if (!tether) return;
    this.syncPresenceGeneration();
    this.presenceSequence += 1;
    this.broadcastUi({
      type: 'attach',
      registration: tether.registration,
      // The registration's last verified checkout, so a window that does not
      // have this repository open can open it — `repo.open` takes a path. Its
      // own registration ID stands in for a row whose registration is gone,
      // which a window will refuse to open, which is the honest outcome.
      checkout: tether.checkout ?? '',
      node: tether.node,
      generation: this.presenceGeneration,
      sequence: this.presenceSequence,
    });
  }

  // ── websocket pub/sub ───────────────────────────────────────────────

  private attachWs(server: http.Server, ui: boolean): void {
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const url = parseTarget(req.url);
      if (!url) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!this.authorized(req, ui, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      // The attach is an ordinary operation, so it carries the same build
      // handshake /rpc does — on the query parameter, because a browser
      // WebSocket handshake cannot set a header.
      const refusal = this.refuseBuild(req, url);
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (refusal !== null) {
          // Upgraded, told, and closed. A refused *handshake* would reach a
          // browser as an ordinary drop with no status code to read, and the
          // page would retry forever with nothing to show its reader.
          const event: ServerEvent = {
            type: 'mismatch',
            code: ORK_BUILD_MISMATCH,
            message: refusal.message,
            details: refusal.details,
          };
          ws.send(JSON.stringify(event));
          ws.close();
          return;
        }
        this.sockets.add(ws);
        if (ui) this.uiSockets.add(ws);
        // The stream this socket attached, once it has. Held in a box rather
        // than returned, because every later frame is checked against it and
        // `close` has to drop its subscriptions.
        const attached: { stream: EventStream | null } = { stream: null };
        const drop = () => {
          this.sockets.delete(ws);
          this.uiSockets.delete(ws);
          attached.stream?.dropped();
          attached.stream = null;
        };
        ws.on('close', drop);
        ws.on('error', drop);
        // The socket is silent until it is attached: this service serves many
        // repositories and has nothing to say about one until a client names a
        // session and a handle. There is no `hello` frame any more — the
        // daemon that had one graph to announce is gone.
        ws.on('message', (raw: unknown) => this.onStreamFrame(ws, ui, attached, raw));
      });
    });
  }

  /**
   * One client → server frame on an event stream.
   *
   * The order is the contract: the stream begins with `session.attach` and
   * acknowledges its generation before anything else is accepted
   * (specification `01M21RJYQP`, decision 4). A frame that arrives before that
   * is refused by name rather than ignored — a client that subscribed too
   * early would otherwise wait forever for a snapshot nobody is composing.
   *
   * Synchronous down to the attach, deliberately: `session.attach` immediately
   * followed by `subscribe` is the ordinary opening of a connection, and an
   * attach that took a turn to land would make that ordinary case a race.
   */
  private onStreamFrame(
    ws: WebSocket,
    ui: boolean,
    attached: { stream: EventStream | null },
    raw: unknown,
  ): void {
    let frame: ClientEvent;
    try {
      frame = JSON.parse(String(raw)) as ClientEvent;
    } catch {
      return;
    }
    if (frame === null || typeof frame !== 'object' || typeof frame.type !== 'string') return;
    if (frame.type === 'session.attach') {
      let session: Session;
      try {
        session = this.registry.requireSession(
          typeof frame.session === 'string' ? frame.session : undefined,
        );
      } catch {
        // Told, then closed: a socket that cannot name a session has nothing
        // else it may ask for, and leaving it open would leave a client
        // waiting on frames that will never come.
        this.refuseStream(ws, STREAM_SESSION_INVALID.code, STREAM_SESSION_INVALID.message);
        ws.close();
        return;
      }
      const stream = this.registry.attach(
        session,
        {
          send: (payload) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(payload);
          },
          close: () => ws.close(),
        },
        ui,
      );
      attached.stream = stream;
      stream.send({
        type: 'session.attached',
        session: session.id,
        generation: stream.generation,
        epoch: this.epoch,
        build: this.build.id,
        heartbeatMs: this.registry.heartbeatMs,
        expiryMs: this.registry.expiryMs,
      });
      // A window attaching mid-flight starts current, exactly as the hello
      // used to do it: presence is not a repository event and does not wait
      // for a subscription.
      if (ui) stream.send(this.presenceEvent());
      return;
    }
    const stream = attached.stream;
    if (stream === null || !stream.live) {
      this.refuseStream(ws, STREAM_NOT_ATTACHED.code, STREAM_NOT_ATTACHED.message);
      return;
    }
    if (frame.type === 'subscribe') {
      if (typeof frame.id !== 'string' || typeof frame.handle !== 'string') {
        stream.refuse('ORK_BAD_REQUEST', 'subscribe takes a subscription id and a repository handle');
        return;
      }
      void this.registry.subscribe(stream, frame.id, frame.handle);
      return;
    }
    if (frame.type === 'unsubscribe') {
      if (typeof frame.id === 'string') stream.unsubscribe(frame.id);
      return;
    }
    if (frame.type === 'navigation.result') {
      // Only from a UI stream: a navigation is only ever delivered to one, and
      // a result off any other socket names an ID it was never sent.
      if (ui) this.onNavigationResult(frame);
      return;
    }
  }

  /** A refusal on a socket that has no stream to send it through. */
  private refuseStream(ws: WebSocket, code: string, message: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const event: ServerEvent = {
      type: 'stream.invalid',
      code,
      message,
      generation: null,
      subscription: null,
    };
    ws.send(JSON.stringify(event));
  }

  broadcast(event: ServerEvent): void {
    const frame = JSON.stringify(event);
    for (const ws of this.sockets) {
      if (ws.readyState === WebSocket.OPEN) ws.send(frame);
    }
  }

  /**
   * Send to the attached webview streams only, and report how many took it.
   *
   * The count is the answer to a real question — `ork zoom` has to fail when
   * it is zero — so it is returned rather than logged.
   *
   * *Streams*, not sockets: a socket that has not attached names no session,
   * and one whose generation was replaced is a stream the client has already
   * been told to abandon. Delivering to either would be delivering to somebody
   * who must not apply it.
   */
  broadcastUi(event: ServerEvent): number {
    return this.registry.broadcastStreams(event, true);
  }

  /**
   * Deliver one navigation to the window that should answer it, and wait.
   *
   * "The daemon delivers navigation to the UI session whose event stream
   * generation attached most recently and is not expired. A stream invalidated
   * by a newer generation never receives navigation. With no such session,
   * explicit zoom returns ORK_NO_UI immediately" (specification `01M21RJYQP`,
   * decision 4) — and never launches one: a window is a thing a person opens.
   *
   * Three answers, and each is a different fact:
   *
   * - **No window.** `ORK_NO_UI`, before anything is issued. Nothing was sent,
   *   so there is nothing to be uncertain about.
   * - **A window that answered.** Its own result, verbatim: navigated, refused
   *   with a reason, or target invalid. The daemon does not second-guess it —
   *   what a tab is and whether a node is in a graph are the window's to know.
   * - **A window that did not.** `ORK_UNKNOWN_DELIVERY` after the deadline, or
   *   the moment the stream goes away, because a vanished window is never
   *   going to answer and waiting out five seconds to say so helps nobody.
   *   Unknown rather than failed: the frame reached a live socket, and the
   *   navigation may well have happened.
   */
  private async navigate(input: {
    registration: string;
    checkout: string;
    id: string;
    form: NavigationForm;
  }): Promise<RpcResponse> {
    const stream = this.registry.newestUiStream;
    if (stream === null) return this.noUi();
    const navigation = randomUUID();
    let timer: NodeJS.Timeout | null = null;
    let untrack: (() => void) | null = null;
    const settled = new Promise<NavigationSettlement>((resolve) => {
      this.navigations.set(navigation, resolve);
      // The window went away without answering. Settled here rather than left
      // to the deadline, so `ork zoom` against a window that closed mid-command
      // reports in a moment rather than in five seconds.
      untrack = stream.onClose(() => resolve({ kind: 'unknown' }));
      timer = setTimeout(() => resolve({ kind: 'unknown' }), this.navigationTimeoutMs);
      timer.unref?.();
    });
    const done = () => {
      this.navigations.delete(navigation);
      if (timer !== null) clearTimeout(timer);
      untrack?.();
    };
    if (
      !stream.send({
        type: 'navigate',
        navigation,
        registration: input.registration,
        checkout: input.checkout,
        id: input.id,
        form: input.form,
      })
    ) {
      // The stream was invalidated between the lookup and the send. Nothing
      // left, so this is still "no window", not an uncertain delivery.
      done();
      return this.noUi();
    }
    try {
      const answer = await settled;
      if (answer.kind === 'unknown') {
        return {
          ok: false,
          error: {
            code: ORK_UNKNOWN_DELIVERY,
            message:
              'the ork window was sent this navigation and did not answer within ' +
              `${Math.round(this.navigationTimeoutMs / 1000)}s. it may well have navigated — ` +
              'look at the window rather than sending it again',
          },
        };
      }
      return {
        ok: true,
        result: {
          navigation,
          outcome: answer.outcome,
          reason: answer.reason,
        } satisfies ZoomResult,
      };
    } finally {
      done();
    }
  }

  /** Nobody is watching, and a window is a thing a person opens. */
  private noUi(): RpcResponse {
    return {
      ok: false,
      error: {
        code: ORK_NO_UI,
        message:
          'no ork window is attached to this service — open the app first. nothing was sent, ' +
          'and nothing was launched',
      },
    };
  }

  /**
   * A window's answer to a navigation it was sent.
   *
   * A result for a navigation nobody is waiting on is dropped in silence: a
   * duplicate, or one for a command whose caller already gave up on it.
   */
  private onNavigationResult(frame: {
    navigation: unknown;
    outcome: unknown;
    reason: unknown;
  }): void {
    if (typeof frame.navigation !== 'string') return;
    const settle = this.navigations.get(frame.navigation);
    if (settle === undefined) return;
    const outcome =
      frame.outcome === 'navigated' || frame.outcome === 'refused' || frame.outcome === 'invalid'
        ? frame.outcome
        : null;
    if (outcome === null) return;
    this.navigations.delete(frame.navigation);
    settle({
      kind: 'answered',
      outcome,
      reason: typeof frame.reason === 'string' && frame.reason.length > 0 ? frame.reason : null,
    });
  }

  // ── lifecycle ───────────────────────────────────────────────────────

  async stop(): Promise<void> {
    this.atc.stop();
    // Every tether pin, back. A pin outliving its holder would keep this
    // service's last repository contexts from ever tearing down, and their
    // repository locks with them.
    this.tethers.stop();
    if (this.sessionSweep) clearInterval(this.sessionSweep);
    this.sessionSweep = null;
    if (this.draining?.timer) clearInterval(this.draining.timer);
    this.draining = null;
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    if (this.tetherReconcileTimer) clearTimeout(this.tetherReconcileTimer);
    for (const ws of this.sockets) ws.terminate();
    await new Promise<void>((resolve) => this.unixServer.close(() => resolve()));
    if (this.uiServer) await new Promise<void>((resolve) => this.uiServer!.close(() => resolve()));
    // Every repository context: watchers down, queues drained, repository
    // locks released with the descriptors that hold them. The lock *files*
    // stay where they are, always.
    await this.registry.close();
    // Local state closes after the store is idle and before the socket name is
    // dropped: the driver's own destroy waits out the turn in flight, so a
    // commit this service accepted is never cut off by the close that follows
    // it.
    await this.localState?.close().catch(() => {});
    // The lock is ownership, and it is released by this process exiting —
    // there is no unlock here and there must not be, because a Git child
    // holding a duplicate of the descriptor may still be writing
    // (`01M21W84HX`). The socket file is only a name: drop it while it is
    // still ours, and leave the lock file's inode alone, always.
    if ((await stat(this.socketPath).then((s) => s.ino, () => -1)) === this.socketIno) {
      await unlink(this.socketPath).catch(() => {});
    }
    this.state = 'stopped';
    this.writeDiagnostics();
  }
}
