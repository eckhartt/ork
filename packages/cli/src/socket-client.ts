import http from 'node:http';
import {
  CLIENT_OPS,
  type ClientOp,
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
  private constructor(readonly socketPath: string) {}

  /** Returns null when no live daemon answers on the socket. */
  static async connect(socketPath: string): Promise<SocketClient | null> {
    try {
      const res = await new Promise<boolean>((resolve) => {
        const req = http.request(
          { socketPath, path: '/health', method: 'GET', timeout: 500 },
          (r) => resolve(r.statusCode === 200),
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
        req.end();
      });
      return res ? new SocketClient(socketPath) : null;
    } catch {
      return null;
    }
  }

  private async call<T>(op: ClientOp, args: unknown[]): Promise<T> {
    const res = await post(this.socketPath, { op, args });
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
