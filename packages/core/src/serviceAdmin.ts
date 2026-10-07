import { connect } from 'node:net';
import { OrkError } from './types.js';

/**
 * The administrator IPC protocol and its client — the `@ork/core/service-admin`
 * entry (specification `01M44SZ5ZZ` §3, "Administrator commands").
 *
 * Key issue, list, revoke and rotate, repository registration, activation,
 * disconnect, reconnect and verification, OAuth client, approval and
 * grant administration, the service's own status and publication resume
 * are served only on the service's private
 * Unix socket, beside its protected host state, and only to a peer whose
 * kernel-reported identity is the configured service administrator. No HTTP
 * route, MCP tool, data key, OAuth token or GitHub grant reaches them.
 *
 * One request per connection: a single line of JSON
 * `{"v":1,"command":"keys.issue","args":{…}}`, answered by a single line
 * `{"v":1,"ok":true,"result":…}` or `{"v":1,"ok":false,"error":{code,message}}`,
 * then the server closes. The administrator's identity is never in the
 * request: the server reads it from the socket.
 *
 * This entry is the client half and the shared vocabulary only — `node:net`,
 * no SQLite, no FFI — so the CLI can carry it without the server.
 */

export const ADMIN_PROTOCOL_VERSION = 1;
/** The socket's name inside the service's host-state directory. */
export const ADMIN_SOCKET_NAME = 'admin.sock';
/** A request line is bounded; anything longer is refused unread. */
export const ADMIN_REQUEST_LIMIT = 64 * 1024;
export const ADMIN_RESPONSE_LIMIT = 4 * 1024 * 1024;

export const ADMIN_COMMANDS = [
  'keys.issue',
  'keys.list',
  'keys.revoke',
  'keys.rotate',
  // Repository registration (specification `01M44SZ5ZZ` §2): explicit,
  // owner-only, never a data-key operation.
  'graphs.list',
  'graphs.register',
  'graphs.activate',
  'graphs.disconnect',
  'graphs.reconnect',
  'graphs.verify',
  // The stopped-service cutover (specification `01M44SZ5ZZ` §10): the initial
  // local-history import into inactive staging, activation of a verified
  // import against the laptop's fence, the pre-activation abandon whose
  // answer is the laptop's proof that the server never activated, and the
  // explicit release of an abandoned import so another attempt may import
  // the same repository as a new graph.
  'graphs.importHistory',
  'graphs.activateImport',
  'graphs.abandonImport',
  'graphs.releaseAbandoned',
  // The OAuth connector (specification `01M44SZ5ZZ` §3): manual client
  // registration, the owner's request-bound approval, and grants.
  'oauth.clients.register',
  'oauth.clients.list',
  'oauth.clients.revoke',
  'oauth.pending',
  'oauth.approve',
  'oauth.deny',
  'oauth.grants.list',
  'oauth.grants.revoke',
  // Operating the running service (specification `01M44SZ5ZZ` §9, §11): its
  // full diagnosis, and a graph's publication status or the audited resume
  // after a divergence was reconciled by hand.
  'service.status',
  'publication.status',
  'publication.resume',
] as const;
export type AdminCommand = (typeof ADMIN_COMMANDS)[number];

export const isAdminCommand = (value: unknown): value is AdminCommand =>
  typeof value === 'string' && (ADMIN_COMMANDS as readonly string[]).includes(value);

export interface AdminRequest {
  v: typeof ADMIN_PROTOCOL_VERSION;
  command: AdminCommand;
  args: Record<string, unknown>;
}

export type AdminResponse =
  | { v: typeof ADMIN_PROTOCOL_VERSION; ok: true; result: unknown }
  | { v: typeof ADMIN_PROTOCOL_VERSION; ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

/** A refusal the administrator interface answered with, and its safe details when it gave any. */
export class AdminError extends OrkError {
  details?: Record<string, unknown>;
}

/**
 * Send one administrator command and return its result. Throws `AdminError`
 * with the server's code on refusal, and `ORK_UNAVAILABLE` when there is no
 * answer at all.
 */
export function adminRequest(
  socketPath: string,
  command: AdminCommand,
  args: Record<string, unknown> = {},
  options: { timeoutMs?: number } = {},
): Promise<unknown> {
  const line = `${JSON.stringify({ v: ADMIN_PROTOCOL_VERSION, command, args } satisfies AdminRequest)}\n`;
  if (Buffer.byteLength(line) > ADMIN_REQUEST_LIMIT) {
    return Promise.reject(new AdminError('the administrator request is too large', 'ORK_LIMIT'));
  }
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new AdminError('the administrator interface did not answer in time', 'ORK_UNAVAILABLE'))),
      options.timeoutMs ?? 30_000,
    );
    socket.on('connect', () => socket.write(line));
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > ADMIN_RESPONSE_LIMIT) {
        finish(() => reject(new AdminError('the administrator answer is too large', 'ORK_LIMIT')));
        return;
      }
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const end = text.indexOf('\n');
      if (end < 0) return;
      finish(() => {
        let answer: AdminResponse;
        try {
          answer = JSON.parse(text.slice(0, end)) as AdminResponse;
        } catch {
          reject(new AdminError('the administrator interface answered with something other than JSON', 'ORK_UNAVAILABLE'));
          return;
        }
        if (answer?.v !== ADMIN_PROTOCOL_VERSION) {
          reject(new AdminError('the administrator interface speaks another protocol version', 'ORK_UNAVAILABLE'));
        } else if (answer.ok) {
          resolve(answer.result);
        } else {
          const refused = new AdminError(answer.error?.message ?? 'refused', answer.error?.code ?? 'ORK_UNAVAILABLE');
          if (answer.error?.details !== undefined) refused.details = answer.error.details;
          reject(refused);
        }
      });
    });
    socket.on('error', (err) =>
      finish(() => reject(new AdminError(`no administrator interface at ${socketPath}: ${err.message}`, 'ORK_UNAVAILABLE'))),
    );
    socket.on('close', () =>
      finish(() => reject(new AdminError('the administrator interface closed without answering', 'ORK_UNAVAILABLE'))),
    );
  });
}
