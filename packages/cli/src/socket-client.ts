import http from 'node:http';
import {
  CLIENT_OPS,
  type ClientOp,
  type OrkClient,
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

function post(socketPath: string, body: RpcRequest, timeoutMs = 30_000): Promise<RpcResponse> {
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
    req.on('timeout', () => req.destroy(new Error('daemon rpc timeout')));
    req.end(JSON.stringify(body));
  });
}

/**
 * Thin-client transport over the daemon's Unix-socket API. Build step 3:
 * when a daemon owns the repo, the CLI stops being a writer entirely.
 */
export class SocketClient implements OrkClient {
  private constructor(private socketPath: string) {}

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
