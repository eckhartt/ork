import http from 'node:http';
import { realpathSync } from 'node:fs';
import {
  CLIENT_OPS,
  ORK_BUILD,
  type ClientOp,
  type HealthInfo,
  type OrkClient,
  type RpcOp,
  type RpcRequest,
  type RpcResponse,
} from '@ork/core';

class RpcError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** What a daemon says about itself on `/health`, as far as this CLI got. */
export interface DaemonIdentity {
  pid: number | null;
  /** `null` when the daemon predates the build stamp. */
  build: string | null;
  /** `null` when the daemon predates the handshake. */
  script: string | null;
  /**
   * The op names the daemon advertised, or `undefined` for a daemon built
   * before `/health` carried them. The distinction is load-bearing: undefined
   * means "cannot be checked in advance", which is what turns a later
   * `unknown op` reply into a stale-daemon verdict rather than a bad request.
   */
  ops?: string[];
}

/** How this CLI names itself in a mismatch report. */
export function cliIdentity(): { build: string; script: string } {
  const script = process.argv[1] ?? '';
  let resolved = script;
  try {
    resolved = realpathSync(script);
  } catch {
    /* argv[1] may be gone or unreadable; the literal path still names it */
  }
  return { build: ORK_BUILD, script: resolved };
}

/**
 * The daemon serving this repo is older than this CLI, and the op just asked
 * for is one it has never heard of.
 *
 * This exists because the honest answer — `ORK_BAD_REQUEST unknown op
 * 'tether'` — told the reader nothing about *which side* was stale, and a
 * worker session that hit it invented a "guard wrapper" to explain it. The
 * message names both builds and both script paths, because the two app copies
 * on one machine (a dev bundle and `/Applications/ork.app`) are the whole of
 * the problem and the script path is what distinguishes them.
 */
export class StaleDaemonError extends Error {
  readonly code = 'ORK_STALE_DAEMON';
  constructor(
    readonly op: string,
    readonly daemon: DaemonIdentity,
    readonly cli = cliIdentity(),
  ) {
    super(staleMessage(op, daemon, cli));
    this.name = 'StaleDaemonError';
  }

  /** The `--json` payload: the same facts, unformatted. */
  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      daemon: { build: this.daemon.build, script: this.daemon.script, pid: this.daemon.pid },
      cli: this.cli,
    };
  }
}

/** `unknown (pre-handshake build)` is a fact, not a blank: say which it is. */
const PRE_HANDSHAKE = 'unknown (pre-handshake build)';

function staleMessage(
  op: string,
  daemon: DaemonIdentity,
  cli: { build: string; script: string },
): string {
  const pid = daemon.pid === null ? '' : `  (pid ${daemon.pid})`;
  return (
    `the daemon serving this repo does not know '${op}' — it is older than this CLI\n` +
    `  daemon  ${daemon.build ?? PRE_HANDSHAKE}  ${daemon.script ?? 'unknown script'}${pid}\n` +
    `  cli     ${cli.build}  ${cli.script}\n` +
    'quit the ork app that spawned the daemon and relaunch the one this CLI ships with'
  );
}

/** Did the daemon answer with the pre-handshake "unknown op" refusal? */
function isUnknownOpReply(res: RpcResponse): boolean {
  return !res.ok && res.error.code === 'ORK_BAD_REQUEST' && /^unknown op '/.test(res.error.message);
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
        headers: { 'content-type': 'application/json' },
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

  /** Returns null when no live daemon answers on the socket. */
  static async connect(socketPath: string): Promise<SocketClient | null> {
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
      return new SocketClient(socketPath, {
        pid: typeof health.pid === 'number' ? health.pid : null,
        build: typeof health.build === 'string' ? health.build : null,
        script: typeof health.script === 'string' ? health.script : null,
        ops: Array.isArray(health.ops) ? health.ops.map(String) : undefined,
      });
    } catch {
      return null;
    }
  }

  /** Does this daemon speak the op — as far as it was willing to say? */
  speaks(op: RpcOp): boolean {
    return this.daemon.ops === undefined || this.daemon.ops.includes(op);
  }

  /**
   * The one way an op reaches this daemon, client ops and daemon ops alike.
   *
   * Two guards, and they cover the two kinds of stale daemon. A daemon that
   * advertised its ops is checked *before* the send, so nothing crosses the
   * socket that cannot land. A daemon that advertised none is pre-handshake,
   * so its `unknown op` reply is the only evidence there will ever be — and
   * that reply is translated rather than passed through, which is what makes
   * today's stale daemon nameable without upgrading it first.
   */
  async send(op: RpcOp, args: unknown[]): Promise<RpcResponse> {
    if (!this.speaks(op)) throw new StaleDaemonError(op, this.daemon);
    const res = await post(this.socketPath, { op, args });
    if (this.daemon.ops === undefined && isUnknownOpReply(res)) {
      throw new StaleDaemonError(op, this.daemon);
    }
    return res;
  }

  private async call<T>(op: ClientOp, args: unknown[]): Promise<T> {
    const res = await this.send(op, args);
    if (!res.ok) throw new RpcError(res.error.message, res.error.code);
    return res.result as T;
  }

  async close(): Promise<void> {}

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
