import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { userInfo } from 'node:os';
import { checkPrivateDir, ORK_RECOVERY_REQUIRED } from '@ork/core/managed-state';
import {
  ADMIN_PROTOCOL_VERSION,
  ADMIN_REQUEST_LIMIT,
  isAdminCommand,
  type AdminCommand,
  type AdminResponse,
} from '@ork/core/service-admin';
import { OrkError } from '@ork/core/types';
import type { AdministratorIdentity, KeyStore } from './credentials.js';
import type { AuthorizationGate } from './gate.js';
import type { OAuthStore } from './oauth.js';
import type { Publisher } from './publication.js';
import { ORK_DUPLICATE_REGISTRATION, RegistryError, type GraphRegistry } from './registry.js';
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
 * Key administration, repository registration (register, activate,
 * disconnect, reconnect, verify, list) and the OAuth connector's
 * administration — client registration and revocation, the owner's list of
 * pending authorization requests, approving (or denying) one exact request,
 * and grant listing and revocation — are served here, with the service's
 * own status (`service.status`: its full diagnosis, never a secret) and a
 * graph's publication status and audited resume after an administrator
 * reconciled a divergence by hand (`publication.status`,
 * `publication.resume`). Import and
 * maintenance join this interface in their own slices; none of them is
 * reachable from HTTP or MCP. An approval code is returned only in this
 * interface's answer to `oauth.approve`; the connection log never records
 * arguments or results.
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
  registry: GraphRegistry;
  /** The OAuth connector's store; absent or null when the connector is not configured. */
  oauth?: OAuthStore | null;
  /** Graph publication: status, and the audited resume after a divergence pause. */
  publisher?: Publisher | null;
  /** The running service's full diagnosis, for `service.status`. */
  status?: () => unknown;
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

const refusal = (code: string, message: string, details?: Record<string, unknown>): AdminResponse => ({
  v: ADMIN_PROTOCOL_VERSION,
  ok: false,
  error: details === undefined ? { code, message } : { code, message, details },
});

/** Commands whose refusals are audited: the ones that would change access. */
const AUDITED: Partial<Record<AdminCommand, string>> = {
  'keys.issue': 'key.issue',
  'keys.revoke': 'key.revoke',
  'keys.rotate': 'key.rotate',
};

/** Registration commands whose refusals are audited (a duplicate is audited where it is detected). */
const AUDITED_GRAPH: Partial<Record<AdminCommand, string>> = {
  'graphs.register': 'graph.register',
  'graphs.activate': 'graph.activate',
  'graphs.disconnect': 'graph.disconnect',
  'graphs.reconnect': 'graph.reconnect',
  'graphs.importHistory': 'graph.import-history',
  'graphs.activateImport': 'graph.import-activate',
  'graphs.releaseAbandoned': 'graph.import-release',
  'publication.resume': 'graph.publication.resume',
};

/** OAuth commands whose refusals are audited in the OAuth state. */
const AUDITED_OAUTH: Partial<Record<AdminCommand, string>> = {
  'oauth.clients.register': 'oauth.client.register',
  'oauth.clients.revoke': 'oauth.client.revoke',
  'oauth.approve': 'oauth.request.approve',
  'oauth.deny': 'oauth.request.deny',
  'oauth.grants.revoke': 'oauth.grant.revoke',
};

const onlyArgs = (command: string, args: Record<string, unknown>, allowed: string[]): void => {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new OrkError(`${command} takes ${allowed.length === 0 ? 'no arguments' : allowed.join(', ')}`, 'ORK_VALIDATION');
};

const graphArg = (args: Record<string, unknown>): string | null =>
  typeof args.graph === 'string' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(args.graph) ? args.graph : null;

async function dispatch(
  options: AdminIpcOptions,
  admin: AdministratorIdentity,
  command: AdminCommand,
  args: Record<string, unknown>,
): Promise<unknown> {
  const { keys, gate, registry } = options;
  switch (command) {
    case 'graphs.list': {
      if (Object.keys(args).length > 0) throw new OrkError('graphs.list takes no arguments', 'ORK_VALIDATION');
      return {
        graphs: registry.list().map((r) => ({ ...r, lastPositiveCheck: registry.lastPositiveCheck(r.graphId) })),
      };
    }
    case 'graphs.register':
      return registry.register(admin, args);
    case 'graphs.activate':
      return registry.activate(admin, args);
    case 'graphs.disconnect':
      return registry.disconnect(admin, args);
    case 'graphs.reconnect':
      return registry.reconnect(admin, args);
    case 'graphs.importHistory':
      return registry.importHistory(admin, args);
    case 'graphs.activateImport':
      return registry.activateImported(admin, args);
    case 'graphs.abandonImport':
      return registry.abandonImport(admin, args);
    case 'graphs.releaseAbandoned':
      return registry.releaseAbandoned(admin, args);
    case 'graphs.verify': {
      const graph = args.graph === undefined ? undefined : graphArg(args);
      if (graph === null || Object.keys(args).some((k) => k !== 'graph')) throw new OrkError('graphs.verify takes an optional graph ID', 'ORK_VALIDATION');
      return { outcomes: await registry.reconcile(graph) };
    }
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
    case 'oauth.clients.register':
    case 'oauth.clients.list':
    case 'oauth.clients.revoke':
    case 'oauth.pending':
    case 'oauth.approve':
    case 'oauth.deny':
    case 'oauth.grants.list':
    case 'oauth.grants.revoke':
      return dispatchOAuth(options.oauth ?? null, admin, command, args);
    case 'service.status':
      onlyArgs(command, args, []);
      if (options.status === undefined) throw new OrkError('this service reports no status', 'ORK_UNAVAILABLE');
      return options.status();
    case 'publication.status':
    case 'publication.resume': {
      onlyArgs(command, args, ['graph']);
      const graph = graphArg(args);
      if (graph === null) throw new OrkError(`${command} takes a graph ID`, 'ORK_VALIDATION');
      const publisher = options.publisher ?? null;
      if (publisher === null) throw new OrkError('this service has no publisher', 'ORK_UNAVAILABLE');
      return command === 'publication.status' ? { status: publisher.status(graph) } : { status: publisher.resume(admin, graph) };
    }
  }
}

async function dispatchOAuth(oauth: OAuthStore | null, admin: AdministratorIdentity, command: AdminCommand, args: Record<string, unknown>): Promise<unknown> {
  if (oauth === null) throw new OrkError('the OAuth connector is not configured on this service', 'ORK_UNAVAILABLE');
  // A witness or database failure stops the OAuth state's admission: nothing OAuth is administered either.
  if (!oauth.available) throw new OrkError('the OAuth state is not initialized or not admitted; inspect or replace it in maintenance', 'ORK_UNAVAILABLE');
  switch (command) {
    case 'oauth.clients.register':
      onlyArgs(command, args, ['name', 'redirectUris']);
      return oauth.registerClient(admin, { name: args.name, redirectUris: args.redirectUris });
    case 'oauth.clients.list':
      onlyArgs(command, args, []);
      return { clients: oauth.listClients() };
    case 'oauth.clients.revoke':
      onlyArgs(command, args, ['client']);
      return oauth.revokeClient(admin, { client: args.client });
    case 'oauth.pending':
      onlyArgs(command, args, []);
      return { pending: oauth.listPending() };
    case 'oauth.approve':
      onlyArgs(command, args, ['request']);
      return oauth.approve(admin, { request: args.request });
    case 'oauth.deny':
      onlyArgs(command, args, ['request']);
      return oauth.deny(admin, { request: args.request });
    case 'oauth.grants.list':
      onlyArgs(command, args, []);
      return { grants: oauth.listGrants() };
    case 'oauth.grants.revoke':
      onlyArgs(command, args, ['grant']);
      return oauth.revokeGrant(admin, { grant: args.grant });
    default:
      throw new OrkError(`${command} is not an OAuth command`, 'ORK_BAD_REQUEST');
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
      // Admitted: a long command (an import verifies a whole history) is not an idle peer.
      socket.setTimeout(0);
      try {
        const result = await dispatch(options, admin, command, args as Record<string, unknown>);
        log({ peer: { pid: peer.pid, uid: peer.uid }, command, outcome: 'ok' });
        respond(socket, { v: ADMIN_PROTOCOL_VERSION, ok: true, result });
      } catch (err) {
        let code = err instanceof OrkError ? err.code : 'ORK_UNAVAILABLE';
        let message = err instanceof OrkError ? err.message : 'the command failed';
        const details = err instanceof RegistryError ? err.details : undefined;
        const action = AUDITED[command];
        const graphAction = AUDITED_GRAPH[command];
        const oauthAction = options.oauth?.available === true ? AUDITED_OAUTH[command] : undefined;
        if (
          (action !== undefined || graphAction !== undefined || oauthAction !== undefined) &&
          code !== ORK_RECOVERY_REQUIRED &&
          code !== 'ORK_WITNESS_WRITE' &&
          code !== ORK_DUPLICATE_REGISTRATION
        ) {
          try {
            if (action !== undefined) options.keys.recordRefusal(admin, action, code, args as Record<string, unknown>);
            else if (oauthAction !== undefined) options.oauth!.recordRefusal(admin, oauthAction, code, args as Record<string, unknown>);
            else options.registry.recordRefusal(admin, graphAction!, code, graphArg(args as Record<string, unknown>));
          } catch (auditErr) {
            // A refusal that cannot be audited is reported as the audit failure.
            code = auditErr instanceof OrkError ? auditErr.code : 'ORK_UNAVAILABLE';
            message = `the refusal could not be audited: ${(auditErr as Error).message}`;
          }
        }
        log({ peer: { pid: peer.pid, uid: peer.uid }, command, outcome: 'refused', code });
        respond(socket, refusal(code, message, details));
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
