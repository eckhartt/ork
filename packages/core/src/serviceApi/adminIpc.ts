import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { userInfo } from 'node:os';
import { checkPrivateDir } from '../managedState/durable.js';
import { ORK_RECOVERY_REQUIRED } from '../managedState/protectedDb.js';
import {
  ADMIN_PROTOCOL_VERSION,
  ADMIN_REQUEST_LIMIT,
  isAdminCommand,
  type AdminCommand,
  type AdminResponse,
} from '../serviceAdmin.js';
import { OrkError } from '../types.js';
import type { AdministratorIdentity, KeyStore } from './credentials.js';
import type { AuthorizationGate } from './gate.js';
import { peerCredentials, type PeerCredentials } from './peer.js';

/**
 * The private administrator interface (specification `01M44SZ5ZZ` §3).
 *
 * A Unix socket in the service's protected host-state directory (owner-only,
 * held under the host-state lock, so a socket file found there at start is
 * this service's own stale one). Before a single request byte is read, the
 * kernel is asked who connected (`SO_PEERCRED`); unless that UID is the
 * configured service administrator, the connection is refused and nothing is
 * dispatched. The audit actor of every command is that checked identity —
 * never a string the caller sends.
 *
 * Only key administration is served here today. Registration, OAuth client
 * administration, maintenance and activation join this interface in their own
 * slices; none of them is reachable from HTTP or MCP.
 */

export const ORK_NOT_ADMINISTRATOR = 'ORK_SCOPE_DENIED';

/** One sanitized record per administrator connection: no arguments, no results, no secrets. */
export interface AdminLogRecord {
  at: string;
  peer: { pid: number; uid: number } | null;
  command: AdminCommand | null;
  outcome: 'ok' | 'refused';
  code?: string;
}

export interface AdminIpcOptions {
  socketPath: string;
  /** The service administrator's UID; default this process's. */
  administratorUid?: number;
  keys: KeyStore;
  gate: AuthorizationGate;
  log?: (record: AdminLogRecord) => void;
  /** Test seam: stands in for the kernel's answer. */
  peer?: (fd: unknown) => PeerCredentials;
}

export interface AdminIpc {
  readonly socketPath: string;
  close(): Promise<void>;
}

function labelFor(peer: PeerCredentials): string {
  let name = '?';
  try {
    if (typeof process.getuid === 'function' && peer.uid === process.getuid()) name = userInfo().username;
  } catch {
    // Unnamed uid.
  }
  return `uid ${peer.uid} (${name})`;
}

/** Remove a stale socket left by this service's previous run; anything else at the path refuses. */
function clearStaleSocket(path: string): void {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return;
  }
  if (!stats.isSocket()) {
    throw new OrkError(`${path} exists and is not a socket; refusing to replace it`, 'ORK_MANAGED_ROOT');
  }
  unlinkSync(path);
}

/**
 * Answer, then close. Anything further the peer sends is discarded unread, so
 * the connection ends when the peer ends it (never with a reset that could
 * lose the answer), and a peer that never ends it is cut off shortly after.
 */
const respond = (socket: Socket, answer: AdminResponse): void => {
  socket.on('error', () => socket.destroy());
  socket.removeAllListeners('data');
  socket.resume();
  socket.end(`${JSON.stringify(answer)}\n`);
  const cutoff = setTimeout(() => socket.destroy(), 5_000);
  cutoff.unref();
  socket.once('close', () => clearTimeout(cutoff));
};

const refusal = (code: string, message: string): AdminResponse => ({
  v: ADMIN_PROTOCOL_VERSION,
  ok: false,
  error: { code, message },
});

/** Commands whose refusals are audited: the ones that would change access. */
const AUDITED: Partial<Record<AdminCommand, string>> = {
  'keys.issue': 'key.issue',
  'keys.revoke': 'key.revoke',
  'keys.rotate': 'key.rotate',
};

async function dispatch(
  options: AdminIpcOptions,
  admin: AdministratorIdentity,
  command: AdminCommand,
  args: Record<string, unknown>,
): Promise<unknown> {
  const { keys, gate } = options;
  switch (command) {
    case 'keys.issue':
      return keys.issue(admin, { name: args.name, tier: args.tier });
    case 'keys.list':
      return { keys: keys.list() };
    case 'keys.revoke':
      return gate.revoke(
        `revoke`,
        () => keys.revoke(admin, { key: args.key }),
        (r) => [r.credentialId],
      );
    case 'keys.rotate':
      return gate.revoke(
        `rotate`,
        () => keys.rotate(admin, { key: args.key, tier: args.tier }),
        (r) => [r.revoked.credentialId],
      );
  }
}

/** Start the administrator interface. The socket's directory must be a private root. */
export function startAdminIpc(options: AdminIpcOptions): Promise<AdminIpc> {
  const { socketPath } = options;
  checkPrivateDir(dirname(socketPath), 'the administrator socket directory');
  clearStaleSocket(socketPath);
  const administratorUid = options.administratorUid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  const readPeer = options.peer ?? peerCredentials;
  const log = (record: Omit<AdminLogRecord, 'at'>): void => {
    try {
      options.log?.({ at: new Date().toISOString(), ...record });
    } catch {
      // Logging never changes an outcome.
    }
  };

  const server: Server = createServer({ allowHalfOpen: false }, (socket) => {
    let peer: PeerCredentials;
    try {
      peer = readPeer((socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd);
    } catch (err) {
      log({ peer: null, command: null, outcome: 'refused', code: (err as OrkError).code });
      respond(socket, refusal(ORK_NOT_ADMINISTRATOR, 'the peer identity of this connection could not be verified'));
      return;
    }
    if (peer.uid !== administratorUid) {
      log({ peer: { pid: peer.pid, uid: peer.uid }, command: null, outcome: 'refused', code: ORK_NOT_ADMINISTRATOR });
      respond(socket, refusal(ORK_NOT_ADMINISTRATOR, 'only the service administrator may use this interface'));
      return;
    }
    const admin: AdministratorIdentity = { ...peer, label: labelFor(peer) };
    const chunks: Buffer[] = [];
    let size = 0;
    let handled = false;
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk: Buffer) => {
      if (handled) return;
      size += chunk.length;
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const end = text.indexOf('\n');
      if (end < 0 && size <= ADMIN_REQUEST_LIMIT) return;
      handled = true;
      if (end < 0 || end > ADMIN_REQUEST_LIMIT) {
        log({ peer: { pid: peer.pid, uid: peer.uid }, command: null, outcome: 'refused', code: 'ORK_LIMIT' });
        respond(socket, refusal('ORK_LIMIT', 'the request is too large'));
        return;
      }
      void handle(text.slice(0, end));
    });

    const handle = async (line: string): Promise<void> => {
      let request: { v?: unknown; command?: unknown; args?: unknown };
      try {
        request = JSON.parse(line) as typeof request;
      } catch {
        request = {};
      }
      const args = request?.args ?? {};
      if (
        request?.v !== ADMIN_PROTOCOL_VERSION ||
        !isAdminCommand(request.command) ||
        typeof args !== 'object' ||
        args === null ||
        Array.isArray(args)
      ) {
        log({ peer: { pid: peer.pid, uid: peer.uid }, command: null, outcome: 'refused', code: 'ORK_BAD_REQUEST' });
        respond(socket, refusal('ORK_BAD_REQUEST', 'not an administrator request this service understands'));
        return;
      }
      const command = request.command;
      try {
        const result = await dispatch(options, admin, command, args as Record<string, unknown>);
        log({ peer: { pid: peer.pid, uid: peer.uid }, command, outcome: 'ok' });
        respond(socket, { v: ADMIN_PROTOCOL_VERSION, ok: true, result });
      } catch (err) {
        let code = err instanceof OrkError ? err.code : 'ORK_UNAVAILABLE';
        let message = err instanceof OrkError ? err.message : 'the command failed';
        const action = AUDITED[command];
        if (action !== undefined && code !== ORK_RECOVERY_REQUIRED && code !== 'ORK_WITNESS_WRITE') {
          try {
            options.keys.recordRefusal(admin, action, code, args as Record<string, unknown>);
          } catch (auditErr) {
            // A refusal that cannot be audited is reported as the audit failure.
            code = auditErr instanceof OrkError ? auditErr.code : 'ORK_UNAVAILABLE';
            message = `the refusal could not be audited: ${(auditErr as Error).message}`;
          }
        }
        log({ peer: { pid: peer.pid, uid: peer.uid }, command, outcome: 'refused', code });
        respond(socket, refusal(code, message));
      }
    };
  });

  let closing: Promise<void> | null = null;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      try {
        chmodSync(socketPath, 0o600);
      } catch (err) {
        server.close();
        reject(err);
        return;
      }
      resolve({
        socketPath,
        close: () =>
          (closing ??= new Promise<void>((done) => {
            server.close(() => {
              try {
                clearStaleSocket(socketPath);
              } catch {
                // Already gone.
              }
              done();
            });
          })),
      });
    });
  });
}
