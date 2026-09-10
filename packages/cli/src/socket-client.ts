import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  CLIENT_OPS,
  GLOBAL_OPS,
  ORK_BUILD_MISMATCH,
  ORK_UNKNOWN_OUTCOME,
  SESSION_HEARTBEAT_MS,
  artifactBuild,
  asBuildManifest,
  buildMismatchDetails,
  buildMismatchMessage,
  buildsMatch,
  type BuildManifest,
  type BuildMismatchDetails,
  type BuildParty,
  type ClientOp,
  type HealthInfo,
  type OrkClient,
  type RpcOp,
  type RepoOpenResult,
  type RpcRequest,
  type RpcResponse,
  type SessionOpenResult,
  type UiCredentials,
} from '@ork/core';

/**
 * The header an ordinary request names its build in. Spelled here rather than
 * imported from the daemon package — the CLI does not depend on it — and held
 * to the daemon's spelling by the integration tests that put them in one room.
 */
export const BUILD_HEADER = 'x-ork-build';

class RpcError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /**
     * The machine-readable half of a refusal that has one — a body conflict's
     * current body and version (`01M21W85DD`). Carried across the wire so a
     * caller can act on the refusal rather than re-read to find out what it
     * was refused against.
     */
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** What a daemon says about itself on `/health`, as far as this CLI got. */
export interface DaemonIdentity {
  pid: number | null;
  /** `null` when the daemon predates the build handshake, or names no build. */
  build: string | null;
  /** The daemon's whole manifest, where it sent one. */
  manifest: BuildManifest | null;
  /** `null` when the daemon predates the handshake. */
  script: string | null;
  /**
   * The canonical Ork home the daemon belongs to, or null for one too old to
   * say. What an explicit `ORK_SOCKET` is checked against: an override that
   * answers for another home is refused rather than obeyed.
   */
  home: string | null;
  /**
   * The op names the daemon advertised, or `undefined` for a daemon built
   * before `/health` carried them. Informational since builds must match
   * exactly — two artifacts of one build speak one op table by construction —
   * but `ork version` still reports it, because a daemon that cannot say what
   * it speaks is itself a finding.
   */
  ops?: string[];
}

/** How this CLI names itself in a mismatch report. */
export function cliIdentity(): { build: string; script: string; manifest: BuildManifest } {
  const script = process.argv[1] ?? '';
  let resolved = script;
  try {
    resolved = realpathSync(script);
  } catch {
    /* argv[1] may be gone or unreadable; the literal path still names it */
  }
  const manifest = artifactBuild();
  return { build: manifest.id, script: resolved, manifest };
}

/**
 * This CLI and the daemon serving this repo are not the same build, so no
 * ordinary operation may pass between them.
 *
 * There is no compatibility window and no capability negotiation: artifacts of
 * one build work together and artifacts of two do not (specification
 * `01M21RJYQP`, decision 4). It replaced a verdict computed from advertised op
 * names — which could only ever name the *symptom*, an op one side had not
 * heard of, after the two had already been talking.
 *
 * The message names both builds and both script paths, because the two app
 * copies on one machine (a dev bundle and `/Applications/ork.app`) are the
 * whole of the problem and the script path is what distinguishes them; and it
 * names the recovery, which is a stop, a drain, and a start from the
 * installation the user meant.
 */
export class BuildMismatchError extends Error {
  readonly code = ORK_BUILD_MISMATCH;
  readonly details: BuildMismatchDetails;
  constructor(
    readonly daemon: DaemonIdentity,
    readonly cli = cliIdentity(),
  ) {
    const daemonParty: BuildParty = {
      build: daemon.build,
      script: daemon.script,
      pid: daemon.pid,
    };
    const clientParty: BuildParty = { build: cli.build, script: cli.script };
    super(buildMismatchMessage(daemonParty, clientParty));
    this.name = 'BuildMismatchError';
    this.details = buildMismatchDetails(daemonParty, clientParty);
  }

  /** The `--json` payload: the same facts, unformatted. */
  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      daemon: { build: this.daemon.build, script: this.daemon.script, pid: this.daemon.pid },
      cli: { build: this.cli.build, script: this.cli.script },
      installation: this.details.installation,
      recovery: this.details.recovery,
    };
  }
}

/**
 * The ops whose outcome can be unknown: the ones that change something.
 *
 * A read whose reply is lost left nothing behind — asking again is free and
 * answers the same question — so it fails like any other failure. A *mutation*
 * whose reply is lost may have committed, and there is no way to tell from
 * here: "once sent, a timeout or lost connection is unknown unless a
 * definitive rejection was received" (specification `01M21RJYQP`, decision 4).
 *
 * Derived from the op tables rather than listed, so a new mutation is covered
 * by default. `repo.open` and the session ops are excluded: they take out and
 * give back capabilities that die with this process, and re-running one costs
 * nothing anybody can observe.
 */
const READ_ONLY_OPS = new Set<string>([
  'info',
  'snapshot',
  'resolve',
  'readLayout',
  'readPrompt',
  'nodeHistory',
  'activityLog',
  'session.open',
  'session.close',
  'session.heartbeat',
  'repo.open',
  'repo.close',
  'tethers',
  'zoom',
]);

export function mutates(op: RpcOp): boolean {
  return !READ_ONLY_OPS.has(op);
}

/**
 * Was this request *sent* before it failed, or refused a connection?
 *
 * A connection that was never made carries the request nowhere: nothing
 * happened, and the CLI may say so. Anything after that — a reset, a hangup, a
 * deadline — is a request the daemon may well have received, run and
 * committed, and the answer to which was lost on the way back.
 */
export function wasSent(err: Error & { code?: string }): boolean {
  return err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED' && err.code !== 'EACCES';
}

/**
 * A mutation was sent and no answer came back.
 *
 * The CLI exits 3 on this, says what to inspect, and sends nothing again.
 * Automatic replay is the one thing that must not happen: a repeat of a
 * create cannot be told from the first one, and a request ID is correlation,
 * not a receipt — nothing on the far side deduplicates on it.
 */
export class UnknownOutcomeError extends Error {
  readonly code = ORK_UNKNOWN_OUTCOME;
  constructor(
    readonly op: RpcOp,
    readonly reason: string,
  ) {
    super(
      `'${op}' was sent to the ork service and no reply came back (${reason}). the outcome is ` +
        'unknown: it may have completed, and it may not. nothing is retried automatically, ' +
        'because a second one cannot be told from the first — inspect the state and the history ' +
        '(ork show, ork ls, ork log) and decide what to do from what is actually there',
    );
    this.name = 'UnknownOutcomeError';
  }

  /** The `--json` payload: the same facts, unformatted. */
  toJSON(): Record<string, unknown> {
    return { code: this.code, message: this.message, op: this.op, reason: this.reason };
  }
}

/**
 * How long the CLI waits on an op before it gives up on hearing the answer.
 *
 * The deadline is the CLI's alone: hanging up does not cancel anything. The
 * daemon holds the work in its own queue and runs it to completion, so a
 * deadline that is too short does not stop a slow op — it only makes the CLI
 * lie about it, exiting 1 while the daemon commits, pulls and pushes.
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Ops that legitimately outlast the default. `sync` is `git pull --rebase`
 * plus `git push`: it waits on a network peer, a credential helper, an ssh
 * agent, sometimes a hardware key the user has to physically touch. Thirty
 * seconds of that is normal and ten minutes is not impossible, so the CLI
 * waits ten minutes before it is willing to call it a failure.
 */
const OP_TIMEOUT_MS: Partial<Record<RpcOp, number>> = {
  sync: 10 * 60_000,
};

export function timeoutFor(op: RpcOp): number {
  return OP_TIMEOUT_MS[op] ?? DEFAULT_TIMEOUT_MS;
}

/** The one place an RPC crosses the socket. Exported so the deadline is testable. */
export function post(
  socketPath: string,
  body: RpcRequest,
  timeoutMs = timeoutFor(body.op),
): Promise<RpcResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        // Every ordinary request names the build that sent it. The daemon
        // refuses a request that names another, or none — the client-side
        // check in `connect` is the early, well-worded half of the same rule,
        // not a substitute for it.
        headers: { 'content-type': 'application/json', [BUILD_HEADER]: artifactBuild().id },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcResponse);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () =>
      // Say what a timeout here does and does not mean. The old message —
      // 'daemon rpc timeout' — read as "it did not happen", which for a sync
      // that the daemon went on to finish was the opposite of the truth.
      req.destroy(
        new Error(
          `gave up waiting for the daemon to answer '${body.op}' after ${Math.round(timeoutMs / 1000)}s — ` +
            `it may still be completing: check the daemon before retrying`,
        ),
      ),
    );
    req.end(JSON.stringify(body));
  });
}

/**
 * Thin-client transport over the daemon's Unix-socket API. Build step 3:
 * when a daemon owns the repo, the CLI stops being a writer entirely.
 */
export class SocketClient implements OrkClient {
  /**
   * The logical session this client holds, and the repository handle it took
   * out on that session.
   *
   * Both are credentials and neither is ever printed: the session ID is the
   * client's identity to this service, and the handle is a capability over one
   * registration at one incarnation (specification `01M21RJYQP`, decision 4).
   * They are null until `openSession` and `openRepo` have run, which is what
   * `ork version` relies on — it connects to describe a service, not to work
   * against one, and takes out neither.
   */
  private session: string | null = null;
  private handle: string | null = null;
  /**
   * The keep-alive, running for as long as this client holds a session.
   *
   * "A CLI without a WebSocket maintains heartbeats while awaiting long
   * operations" (specification `01M21RJYQP`, decision 4). A `sync` can sit on
   * one HTTP request for ten minutes; without this the session would expire
   * under it and its handle would be refused the moment the sync returned.
   * Unref'd, so it never keeps the process alive by itself, and best effort:
   * a heartbeat that cannot be delivered is not worth failing a command for.
   */
  private heartbeat: NodeJS.Timeout | null = null;
  /** The repository this client opened, as the daemon registered it. */
  repo: RepoOpenResult | null = null;

  /**
   * Public because a daemon op needs it. `zoom` is not an `OrkClient` method
   * — no store answers it — so `ork zoom` posts to the same socket this client
   * is already talking to rather than opening a second one, and "is this a
   * SocketClient?" is how the CLI learns a daemon is there at all.
   */
  private constructor(
    readonly socketPath: string,
    /** What the connect-time `/health` said about the daemon on the far end. */
    readonly daemon: DaemonIdentity,
  ) {}

  /**
   * Open a logical session: the build handshake, and a random session ID back.
   *
   * The build was already checked in `connect` off the same `/health` this
   * client read, and the daemon checks it again before it reads this request's
   * body — the handshake is not a formality on either side, it is the gate
   * every ordinary request passes through.
   */
  async openSession(): Promise<SessionOpenResult> {
    const response = await this.post({ op: 'session.open', args: [] });
    if (!response.ok) throw new RpcError(response.error.message, response.error.code, response.error.details);
    const opened = response.result as SessionOpenResult;
    this.session = opened.session;
    this.startHeartbeat(opened.heartbeatMs);
    return opened;
  }

  /**
   * Say we are still here, on the cadence the service asked for.
   *
   * On its own connection, deliberately: the point is to keep the session
   * alive while another request is in flight on another one, which is the
   * whole difference between a logical session and a physical connection.
   */
  private startHeartbeat(everyMs = SESSION_HEARTBEAT_MS): void {
    this.stopHeartbeat();
    const ms = Number.isFinite(everyMs) && everyMs > 0 ? everyMs : SESSION_HEARTBEAT_MS;
    this.heartbeat = setInterval(() => {
      const session = this.session;
      if (session === null) return;
      void post(this.socketPath, { op: 'session.heartbeat', args: [], session }, ms * 2).catch(
        () => {
          /* the next one is a fifteen-second wait away; nothing to report */
        },
      );
    }, ms);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /**
   * The UI's loopback endpoint, over the private socket: the credentials mode
   * the native chassis spawns this CLI for.
   */
  async uiCredentials(): Promise<UiCredentials> {
    const response = await this.post({ op: 'ui.credentials', args: [] });
    if (!response.ok) throw new RpcError(response.error.message, response.error.code, response.error.details);
    return response.result as UiCredentials;
  }

  /**
   * Open a repository on this session and hold its handle.
   *
   * The checkout is sent, not the repository: resolving a checkout to a
   * repository is Git's answer and the daemon's to ask for, because the daemon
   * is what registers the result and what has to agree with itself about which
   * directory it locked (specification `01M21RJYQP`, decision 3).
   */
  async openRepo(
    checkout: string,
    opts: { init?: boolean; maintenance?: boolean } = {},
  ): Promise<RepoOpenResult> {
    if (this.session === null) await this.openSession();
    const response = await this.post({
      op: 'repo.open',
      args: [
        {
          checkout,
          ...(opts.init === true ? { init: true } : {}),
          // A maintenance open: past this home's own fence, and refusing every
          // ordinary operation on the way through (`01M21W89QQ`). It is how
          // `ork migrate --shared-daemon` reaches a repository an interrupted
          // conversion left fenced.
          ...(opts.maintenance === true ? { maintenance: true } : {}),
        },
      ],
    });
    if (!response.ok) throw new RpcError(response.error.message, response.error.code, response.error.details);
    const opened = response.result as RepoOpenResult;
    this.handle = opened.handle;
    this.repo = opened;
    return opened;
  }

  /** Does this client hold a session? */
  get hasSession(): boolean {
    return this.session !== null;
  }

  /**
   * One request, with the envelope every ordinary request carries: a
   * correlation ID, the session, and — for anything but a global op — the
   * repository handle.
   *
   * The correlation ID is fresh per request and is exactly that: correlation.
   * It is not a receipt and nothing deduplicates on it, so a lost reply stays
   * unknown whether or not the daemon saw it.
   */
  private async post(request: { op: RpcOp; args: unknown[] }): Promise<RpcResponse> {
    const global = (GLOBAL_OPS as readonly string[]).includes(request.op);
    const body: RpcRequest = {
      op: request.op,
      args: request.args,
      id: randomBytes(8).toString('hex'),
      ...(this.session === null ? {} : { session: this.session }),
      // A global operation rejects a handle rather than reading it as a
      // current selection, so this client does not send one.
      ...(global || this.handle === null ? {} : { handle: this.handle }),
    };
    try {
      return await post(this.socketPath, body);
    } catch (err) {
      // The three classes, told apart here and nowhere else. A *refusal* comes
      // back as a well-formed response and never reaches this catch; what does
      // is a transport failure, and whether it is definitive turns on one
      // question — did this request go out? A connection that was refused
      // carried nothing. Anything else may have been received, run and
      // committed, with only the answer lost.
      const error = err as Error & { code?: string };
      if (mutates(request.op) && wasSent(error)) {
        throw new UnknownOutcomeError(request.op, error.message);
      }
      throw error;
    }
  }

  /**
   * Returns null when no live daemon answers on the socket, and **throws**
   * `BuildMismatchError` when one answers that is not this build.
   *
   * The handshake happens here because `/health` is already read here: the
   * refusal costs no extra round trip and lands before a single ordinary
   * request has been sent. `probe` skips the refusal for the diagnostics that
   * exist to report it — `ork version` must be able to describe a mismatch,
   * which it cannot do if connecting to one throws.
   */
  static async connect(
    socketPath: string,
    { probe = false }: { probe?: boolean } = {},
  ): Promise<SocketClient | null> {
    try {
      // The health body is read, not just the status code: it carries the
      // version handshake, and this call already happens on every connect.
      const health = await new Promise<Partial<HealthInfo> | null>((resolve) => {
        const req = http.request({ socketPath, path: '/health', method: 'GET', timeout: 500 }, (r) => {
          if (r.statusCode !== 200) {
            r.resume();
            resolve(null);
            return;
          }
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Partial<HealthInfo>);
            } catch {
              // A 200 from something that is not this daemon's /health still
              // means something is listening; treat it as an unknown build.
              resolve({});
            }
          });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => {
          req.destroy();
          resolve(null);
        });
        req.end();
      });
      if (!health) return null;
      const identity: DaemonIdentity = {
        pid: typeof health.pid === 'number' ? health.pid : null,
        build: typeof health.build === 'string' ? health.build : null,
        manifest: asBuildManifest(health.manifest) ?? null,
        script: typeof health.script === 'string' ? health.script : null,
        home: typeof health.home === 'string' ? health.home : null,
        ops: Array.isArray(health.ops) ? health.ops.map(String) : undefined,
      };
      const client = new SocketClient(socketPath, identity);
      if (!probe && !client.matchesBuild()) throw new BuildMismatchError(identity);
      return client;
    } catch (err) {
      if (err instanceof BuildMismatchError) throw err;
      return null;
    }
  }

  /** Is the daemon on the far end this exact build? */
  matchesBuild(): boolean {
    return buildsMatch(this.daemon.build, cliIdentity().build);
  }

  /**
   * The one way an op reaches this daemon, client ops and daemon ops alike.
   *
   * No guard here any more: `connect` refuses a daemon that is not this build
   * before an op can be composed, and two artifacts of one build speak one op
   * table by construction. The only caller holding a mismatched client is a
   * diagnostic that connected with `probe`, and it sends nothing.
   */
  async send(op: RpcOp, args: unknown[]): Promise<RpcResponse> {
    return this.post({ op, args });
  }

  private async call<T>(op: ClientOp, args: unknown[]): Promise<T> {
    const res = await this.send(op, args);
    if (!res.ok) throw new RpcError(res.error.message, res.error.code, res.error.details);
    return res.result as T;
  }

  /**
   * Give the session back, and its handles with it.
   *
   * "graceful session.close invalidates it immediately" — so a CLI that
   * finishes does not leave a session for the expiry sweep to find later. Best
   * effort: the command has already produced its output, and a close that
   * cannot be delivered is not a failure of the command.
   */
  async close(): Promise<void> {
    this.stopHeartbeat();
    if (this.session === null) return;
    const session = this.session;
    this.session = null;
    this.handle = null;
    await post(this.socketPath, { op: 'session.close', args: [], session }).catch(() => {
      /* the session expires on its own; nothing here is worth failing a command for */
    });
  }

  // One generic bridge per op keeps this transport mechanically in sync
  // with OrkClient — a new op is a CLIENT_OPS entry, not a new method here.
  static {
    for (const op of CLIENT_OPS) {
      (SocketClient.prototype as unknown as Record<string, unknown>)[op] = function (
        this: SocketClient,
        ...args: unknown[]
      ) {
        return this.call(op, args);
      };
    }
  }
}

// The static block installs the ops at runtime; assert the interface once.
export interface SocketClient extends OrkClient {}
