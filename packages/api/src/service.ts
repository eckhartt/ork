import { join } from 'node:path';
import { MANIFEST_FORMAT } from '@ork/core';
import { buildCapabilities, type Capabilities } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME } from '@ork/core/service-admin';
import { startManagedState, type Diagnosis, type ManagedStateService, type StartOptions } from '@ork/core/managed-state';
import { Authorizer, EnrolledGraphDirectory } from './access.js';
import { startAdminIpc, type AdminIpc, type AdminLogRecord } from './adminIpc.js';
import { KeyStore } from './credentials.js';
import { AuthorizationGate, type GateHooks } from './gate.js';
import { startHttpIngress, type HttpIngress, type HttpIngressOptions, type IngressLogRecord } from './http.js';
import type { PeerCredentials } from './peer.js';

/**
 * The API service as one running thing: managed state (ownership, protected
 * metadata, enrolled graphs), the key store over that metadata, one
 * authorization gate, the private administrator interface and the HTTP
 * ingress. Ordinary start only: it never initializes; metadata that is not
 * admitted (maintenance, held) starts nothing and returns the diagnosis.
 */

export interface ApiServiceOptions extends StartOptions {
  /** The service administrator's UID for the private interface; default this process's. */
  administratorUid?: number;
  http?: Pick<HttpIngressOptions, 'hostname' | 'port' | 'allowedHosts' | 'allowedOrigins' | 'limits' | 'beforeRespond'>;
  httpLog?: (record: IngressLogRecord) => void;
  adminLog?: (record: AdminLogRecord) => void;
  gateHooks?: GateHooks;
  /** Test seam for the administrator peer check. */
  adminPeer?: (fd: unknown) => PeerCredentials;
}

export interface ApiService {
  readonly managed: ManagedStateService;
  readonly keys: KeyStore;
  readonly gate: AuthorizationGate;
  readonly authorizer: Authorizer;
  readonly directory: EnrolledGraphDirectory;
  readonly capabilities: Capabilities;
  readonly admin: AdminIpc;
  readonly http: HttpIngress;
  /** Suspend a graph's access through the gate (registration makes this durable in its own slice). */
  suspendGraph(graphId: string): Promise<void>;
  stop(): Promise<void>;
}

/** What this slice serves, and nothing more: the two service reads. */
export function serviceCapabilities(serviceId: string, limits?: { requestBytes?: number }): Capabilities {
  return buildCapabilities({
    serviceId,
    graphFormats: [MANIFEST_FORMAT],
    operations: ['capabilities', 'listGraphs'],
    receipts: false,
    snapshotStream: false,
    ...(limits?.requestBytes === undefined ? {} : { limits: { requestBytes: limits.requestBytes } }),
  });
}

export async function startApiService(
  options: ApiServiceOptions,
): Promise<{ diagnosis: Diagnosis; service: ApiService | null }> {
  const started = await startManagedState(options);
  if (started.service === null) return { diagnosis: started.diagnosis, service: null };
  const managed = started.service;
  let admin: AdminIpc | null = null;
  let http: HttpIngress | null = null;
  try {
    const keys = new KeyStore(managed.metadata);
    const gate = new AuthorizationGate(options.gateHooks);
    const directory = new EnrolledGraphDirectory(managed);
    const authorizer = new Authorizer(keys, directory, gate);
    const capabilities = serviceCapabilities(managed.serviceId, { requestBytes: options.http?.limits?.requestBytes });
    admin = await startAdminIpc({
      socketPath: join(options.hostState, ADMIN_SOCKET_NAME),
      administratorUid: options.administratorUid,
      keys,
      gate,
      log: options.adminLog,
      peer: options.adminPeer,
    });
    http = startHttpIngress({
      ...options.http,
      serviceId: managed.serviceId,
      authorizer,
      directory,
      capabilities,
      log: options.httpLog,
    });
    const adminIpc = admin;
    let stopping: Promise<void> | null = null;
    const ingress = http;
    const service: ApiService = {
      managed,
      keys,
      gate,
      authorizer,
      directory,
      capabilities,
      admin: adminIpc,
      http: ingress,
      suspendGraph: (graphId) => gate.suspend(graphId, () => directory.markSuspended(graphId)),
      stop() {
        stopping ??= (async () => {
          await ingress.stop();
          await adminIpc.close();
          await managed.stop();
        })();
        return stopping;
      },
    };
    return { diagnosis: started.diagnosis, service };
  } catch (err) {
    await http?.stop();
    await admin?.close();
    await managed.stop();
    throw err;
  }
}
