import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { SERVER_MANIFEST_FORMAT, artifactBuild } from '@ork/core';
import { OPERATIONS, buildCapabilities, type Capabilities, type OperationSpec, type PreconditionFamily } from '@ork/core/remote';
import { ADMIN_SOCKET_NAME } from '@ork/core/service-admin';
import { startManagedState, type Diagnosis, type ManagedStateService, type StartOptions } from '@ork/core/managed-state';
import type { StopReport } from '@ork/core/supervised';
import { Authorizer, RegisteredGraphDirectory } from './access.js';
import { startAdminIpc, type AdminIpc, type AdminLogRecord } from './adminIpc.js';
import { KeyStore } from './credentials.js';
import type { AuthorityFaults } from './authority.js';
import { AuthorizationGate, type GateHooks } from './gate.js';
import { GraphService, SERVED_OPERATIONS } from './graphService.js';
import type { GitHubConnector } from './github.js';
import { DEFAULT_INGRESS_LIMITS, startHttpIngress, type HttpIngress, type HttpIngressOptions, type IngressLogRecord } from './http.js';
import { Publisher, type PublicationClock, type PublicationConfig, type PublicationHooks, type PublicationLogRecord } from './publication.js';
import { Checkpointer, type CheckpointHooks, type CheckpointLogRecord } from './checkpoint.js';
import { GraphRegistry } from './registry.js';
import { reconcileOperations, type GraphRecovery, type RecoveryFaults } from './recovery.js';
import type { PeerCredentials } from './peer.js';
import { AdmissionController } from './admission.js';
import { startConnectorIngress, type ConnectorIngress, type ConnectorIngressOptions, type ConnectorLogRecord } from './connector.js';
import type { McpLogRecord } from './mcp.js';
import { OAuthStore, oauthConfig, type OAuthConfig } from './oauth.js';
import { serviceReport } from './health.js';
import { StreamHub, type StreamFaults, type StreamLogRecord } from './streams.js';
import { StreamTickets } from './streamTickets.js';

/**
 * The API service as one running thing: managed state (ownership, protected
 * metadata, enrolled graphs), the key store over that metadata, one
 * authorization gate, one admission controller shared by every adapter, the repository registry and its background access
 * reconciliation, the graph service with one write lane per graph, the
 * private administrator interface and the HTTP ingress. Ordinary start only: it never initializes; metadata that is not
 * admitted (maintenance, held) starts nothing and returns the diagnosis.
 *
 * Between ownership and admission sits restart reconciliation
 * (`recovery.ts`): with the metadata admitted against its witness and
 * before any graph authority, service or listener exists, every
 * interrupted operation is resolved from its commit marker, proven
 * interrupted before commit, or held. If reconciliation itself leaves the
 * metadata out of admission, start stops there and returns the diagnosis.
 *
 * After everything is admitted, the publisher scans every durable
 * publication target and resumes what is outstanding (`publication.ts`);
 * graph finalizations wake it. Stop halts it first and lets a running
 * attempt finish before the write lanes and ownership close. The
 * checkpointer does the same for recovery checkpoints over the same
 * transport and connector credentials (`checkpoint.ts`): it resumes any
 * in-flight checkpoint and outstanding recovery-needed sequence at start,
 * holds the write lanes only for its short capture barrier, and stops
 * beside the publisher.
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
  /** The GitHub connector. Absent: registration, reconnect and verification refuse. */
  github?: GitHubConnector;
  /**
   * How often the background pass checks every registration's App access
   * while a connector is configured; default 60 s (the specification's "at
   * least once per minute"). 0 disables the timer (tests drive `reconcile`).
   */
  reconcileIntervalMs?: number;
  /** Test control at the write lanes' fault boundaries. Production passes none. */
  authorityFaults?: AuthorityFaults;
  /** Test control inside restart reconciliation. Production passes none. */
  recoveryFaults?: RecoveryFaults;
  /**
   * The snapshot-plus-event stream's bounds, log and test control. The
   * stream is always served; these only tune it.
   */
  streams?: {
    bufferEvents?: number;
    ticketTtlMs?: number;
    /** Test control: the ticket clock. */
    now?: () => number;
    faults?: StreamFaults;
    log?: (record: StreamLogRecord) => void;
  };
  /**
   * The hosted OAuth connector: its issuer (an external HTTPS origin; an
   * `http://` loopback origin only for development) and its MCP resource
   * (the issuer plus `/mcp`). Absent: no connector, no OAuth administration,
   * and MCP is not mounted anywhere. The connector listens only when this
   * configuration validates and the protected OAuth state is admitted.
   */
  connector?: {
    issuer: string;
    resource?: string;
    hostname?: string;
    port?: number;
    allowedOrigins?: readonly string[];
    log?: (record: ConnectorLogRecord) => void;
    mcpLog?: (record: McpLogRecord) => void;
    /** Fixed-window rate limits for the token endpoint and the browser routes; defaults `DEFAULT_RATE_LIMITS`. */
    rateLimits?: ConnectorIngressOptions['rateLimits'];
    /** Test control: skip token cleanup after a grant revocation (the cutoff must not need it). */
    skipTokenCleanup?: boolean;
    /** Test control: awaited before an MCP answer's final recheck. */
    beforeRespond?: HttpIngressOptions['beforeRespond'];
  };
  /**
   * Graph publication: the administrator-configured transport and the
   * GitHub connector's private credentials. Absent: nothing publishes, obligations
   * are kept and status reports why.
   */
  publication?: PublicationConfig & {
    clock?: PublicationClock;
    hooks?: PublicationHooks;
    log?: (record: PublicationLogRecord) => void;
    /** The whole-attempt deadline; default `ATTEMPT_DEADLINE_MS`. */
    attemptDeadlineMs?: number;
  };
  /** Recovery checkpoints over the publication transport and credentials: test control and diagnostics. */
  checkpoints?: {
    hooks?: CheckpointHooks;
    log?: (record: CheckpointLogRecord) => void;
    /** The durable scan period; default `CHECKPOINT_SCAN_MS`; 0 disables it. */
    scanMs?: number;
    /** One pass's upload deadline; default `CHECKPOINT_DEADLINE_MS`. */
    deadlineMs?: number;
    barrierWaitMs?: number;
  };
}

/** Whether, and how, the hosted connector is served — from configuration and state, never from a request's shape. */
export interface ConnectorStatus {
  state: 'not-configured' | 'unavailable' | 'serving';
  /** True only while serving with an external HTTPS issuer. */
  hosted: boolean;
  issuer?: string;
  resource?: string;
  reason?: string;
}

export interface ApiService {
  /**
   * This start's connection epoch: random, new on every start, never
   * persisted (specification `01M44SZ5ZZ` §5, §7). An ordinary restart
   * changes it; it never changes a graph's authority generation.
   */
  readonly epoch: string;
  /** When this start admitted service, ISO 8601. */
  readonly startedAt: string;
  readonly managed: ManagedStateService;
  readonly keys: KeyStore;
  readonly gate: AuthorizationGate;
  readonly authorizer: Authorizer;
  readonly directory: RegisteredGraphDirectory;
  readonly registry: GraphRegistry;
  readonly graphs: GraphService;
  readonly publisher: Publisher;
  /** Automatic private recovery checkpoints (`checkpoint.ts`). */
  readonly checkpointer: Checkpointer;
  readonly capabilities: Capabilities;
  readonly admin: AdminIpc;
  readonly http: HttpIngress;
  /** The admission bound every adapter shares. */
  readonly admission: AdmissionController;
  /** Open stream connections and their subscriptions. */
  readonly streams: StreamHub;
  /** The memory-only stream tickets. */
  readonly streamTickets: StreamTickets;
  /** The OAuth connector's store, when a connector is configured. */
  readonly oauth: OAuthStore | null;
  /** The connector ingress (OAuth endpoints and `/mcp`), when it is serving. */
  readonly connector: ConnectorIngress | null;
  connectorStatus(): ConnectorStatus;
  /** What restart reconciliation found and decided, graph by graph, before anything was admitted. */
  readonly recovery: readonly GraphRecovery[];
  /** Suspend a graph's access through the gate, durably (an explicit administrator disconnect's effect). */
  suspendGraph(graphId: string, reason?: string): Promise<void>;
  /**
   * Graceful stop: publication cancelled, write admission closed and every
   * queued and committing write settled, listeners and the administrator
   * socket closed, then every runner and Git descendant drained before
   * ownership is released. Answers what the drain found.
   */
  stop(): Promise<StopReport>;
}

/**
 * What this build serves, and nothing more: the service reads, receipt
 * lookup, the graph read catalogue but the deferred `context`, the
 * `create`/`setBody` writes, the `sync` catch-up request and the claim and
 * close-out, structural and artifact operations, with the precondition families those operations
 * name, durable receipts and revision-bound history cursors.
 * The optional `publicationStatus` feature is not advertised: it promises
 * recoverable-checkpoint status as well, which this build does not report.
 */
/**
 * The precondition families the served operations name in RemoteContract —
 * `body-v1` for `setBody`, `object-v1` for `forceRelease` — derived rather
 * than listed, so a client negotiating any served operation is never refused
 * a family this service does in fact compare.
 */
export function servedPreconditions(): PreconditionFamily[] {
  const families = new Set<PreconditionFamily>();
  for (const name of SERVED_OPERATIONS) for (const family of (OPERATIONS[name] as OperationSpec).preconditions) families.add(family);
  return [...families].sort();
}

export function serviceCapabilities(serviceId: string, limits?: { requestBytes?: number }): Capabilities {
  return buildCapabilities({
    serviceId,
    graphFormats: [SERVER_MANIFEST_FORMAT],
    operations: [...SERVED_OPERATIONS],
    preconditions: servedPreconditions(),
    receipts: true,
    // Snapshot-plus-event subscriptions over the ticketed WebSocket (`streams.ts`).
    snapshotStream: true,
    // History reads page on revision-bound cursors (`reads.ts`); `addTypes`
    // takes a new type's declared statuses (`artifacts.ts`).
    features: ['historyCursor', 'typeStatuses'],
    ...(limits?.requestBytes === undefined ? {} : { limits: { requestBytes: limits.requestBytes } }),
  });
}

export async function startApiService(
  options: ApiServiceOptions,
): Promise<{ diagnosis: Diagnosis; service: ApiService | null }> {
  const started = await startManagedState(options);
  if (started.service === null) return { diagnosis: started.diagnosis, service: null };
  const managed = started.service;
  let recovery: GraphRecovery[];
  try {
    recovery = await reconcileOperations(managed, options.recoveryFaults);
  } catch (err) {
    await managed.stop();
    throw err;
  }
  if (!managed.metadata.admission.open) {
    const diagnosis = managed.diagnosis();
    await managed.stop();
    return { diagnosis, service: null };
  }
  let admin: AdminIpc | null = null;
  let http: HttpIngress | null = null;
  let connector: ConnectorIngress | null = null;
  try {
    const keys = new KeyStore(managed.metadata);
    const gate = new AuthorizationGate(options.gateHooks);
    const directory = new RegisteredGraphDirectory(managed);
    const authorizer = new Authorizer(keys, directory, gate);
    const registry = new GraphRegistry({ managed, gate, keys, connector: options.github ?? null });
    const publication = options.publication;
    const publisher = new Publisher({
      managed,
      config: publication === undefined ? null : { transport: publication.transport, credentials: publication.credentials },
      confirmAccess: (graphId) => registry.reconcile(graphId),
      clock: publication?.clock,
      hooks: publication?.hooks,
      log: publication?.log,
      attemptDeadlineMs: publication?.attemptDeadlineMs,
    });
    let lanes: GraphService | null = null;
    const checkpointer = new Checkpointer({
      managed,
      config: publication === undefined ? null : { transport: publication.transport, credentials: publication.credentials },
      lanes: {
        hold: (graphIds, waitMs) => lanes!.hold(graphIds, waitMs),
        writeAdmission: (graphId) => lanes!.writeAdmission(graphId),
      },
      clock: publication?.clock,
      hooks: options.checkpoints?.hooks,
      log: options.checkpoints?.log,
      scanMs: options.checkpoints?.scanMs,
      deadlineMs: options.checkpoints?.deadlineMs,
      barrierWaitMs: options.checkpoints?.barrierWaitMs,
    });
    const graphs = new GraphService({ managed, authorizer, gate, faults: options.authorityFaults, publication: publisher, recovery: checkpointer });
    lanes = graphs;
    const capabilities = serviceCapabilities(managed.serviceId, { requestBytes: options.http?.limits?.requestBytes });
    const admission = new AdmissionController({ ...DEFAULT_INGRESS_LIMITS, ...options.http?.limits });
    // This start's connection epoch: tickets, connections and stream sequences belong to it alone.
    const epoch = randomBytes(16).toString('hex');
    const streamTickets = new StreamTickets({ epoch, authorizer, ttlMs: options.streams?.ticketTtlMs, now: options.streams?.now });
    const streams = new StreamHub({
      serviceId: managed.serviceId,
      epoch,
      authorizer,
      gate,
      source: graphs,
      tickets: streamTickets,
      bufferEvents: options.streams?.bufferEvents,
      faults: options.streams?.faults,
      log: options.streams?.log,
    });
    // A graph held for a detected integrity failure (tampering, a replaced lock or
    // root) leaves service at once: the directory reads the live diagnosis on every
    // request and delivery, and its streams close now.
    const unlistenHeld = managed.onGraphHeld((graphId) => streams.graphHeld(graphId));
    // The OAuth connector: configured, validated, and over an admitted OAuth state — or not served.
    let statusOf: (() => unknown) | null = null;
    let config: OAuthConfig | null = null;
    let oauth: OAuthStore | null = null;
    let notServing: string | undefined;
    if (options.connector !== undefined) {
      config = oauthConfig(options.connector);
      oauth = new OAuthStore({
        database: managed.oauth,
        metadata: managed.metadata,
        config,
        gate,
        skipTokenCleanup: options.connector.skipTokenCleanup,
      });
      authorizer.attachOAuth(oauth);
      // Complete any audit copy an earlier run left undone.
      oauth.reconcileAuditMirror();
      if (!oauth.available) notServing = managed.diagnosis().oauth?.reasons[0]?.message ?? 'the OAuth state is not initialized';
    }
    admin = await startAdminIpc({
      socketPath: join(options.hostState, ADMIN_SOCKET_NAME),
      administratorUid: options.administratorUid,
      keys,
      gate,
      registry,
      oauth,
      publisher,
      status: () => (statusOf === null ? { state: 'starting' } : statusOf()),
      log: options.adminLog,
      peer: options.adminPeer,
    });
    http = startHttpIngress({
      ...options.http,
      serviceId: managed.serviceId,
      authorizer,
      directory,
      capabilities,
      graphs,
      admission,
      streams: { tickets: streamTickets, hub: streams },
      log: options.httpLog,
    });
    if (oauth !== null && notServing === undefined) {
      connector = startConnectorIngress({
        serviceId: managed.serviceId,
        hostname: options.connector!.hostname,
        port: options.connector!.port,
        allowedOrigins: options.connector!.allowedOrigins,
        oauth,
        authorizer,
        directory,
        capabilities,
        graphs,
        admission,
        limits: options.http?.limits,
        rateLimits: options.connector!.rateLimits,
        log: options.connector!.log,
        mcpLog: options.connector!.mcpLog,
        beforeRespond: options.connector!.beforeRespond,
      });
    }
    const connectorIngress = connector;
    const oauthStore = oauth;
    const connectorConfig = config;
    const adminIpc = admin;
    let stopping: Promise<StopReport> | null = null;
    const ingress = http;
    const interval = options.reconcileIntervalMs ?? 60_000;
    let reconciling: Promise<unknown> | null = null;
    const timer =
      options.github !== undefined && interval > 0
        ? setInterval(() => {
            reconciling ??= registry
              .reconcile()
              .catch(() => undefined)
              .finally(() => {
                reconciling = null;
              });
          }, interval)
        : null;
    timer?.unref();
    const service: ApiService = {
      epoch,
      startedAt: new Date().toISOString(),
      managed,
      keys,
      gate,
      authorizer,
      directory,
      registry,
      graphs,
      publisher,
      checkpointer,
      capabilities,
      admin: adminIpc,
      http: ingress,
      admission,
      streams,
      streamTickets,
      oauth: oauthStore,
      connector: connectorIngress,
      connectorStatus: () => {
        if (connectorConfig === null) return { state: 'not-configured', hosted: false };
        const base = { issuer: connectorConfig.issuer, resource: connectorConfig.resource };
        if (connectorIngress === null) return { state: 'unavailable', hosted: false, ...base, reason: notServing ?? 'not serving' };
        if (!oauthStore!.available) return { state: 'unavailable', hosted: false, ...base, reason: 'the OAuth state closed its admission' };
        return { state: 'serving', hosted: connectorConfig.hosted, ...base };
      },
      recovery,
      suspendGraph: async (graphId, reason = 'disconnected') => {
        await registry.suspend(graphId, reason, { service: 'suspendGraph' });
      },
      stop() {
        stopping ??= (async () => {
          if (timer !== null) clearInterval(timer);
          await publisher.stop();
          await checkpointer.stop();
          await reconciling;
          // Streams end first: every subscription resets, no ticket survives, before the lanes close.
          unlistenHeld();
          streams.close();
          // Close write admission and let queued and committing work settle before anything else closes.
          await graphs.close();
          await connectorIngress?.stop();
          await ingress.stop();
          await adminIpc.close();
          return managed.stop();
        })();
        return stopping;
      },
    };
    statusOf = () => serviceStatus(service, stopping !== null);
    publisher.start();
    checkpointer.start();
    return { diagnosis: managed.diagnosis(), service };
  } catch (err) {
    await connector?.stop();
    await http?.stop();
    await admin?.close();
    await managed.stop();
    throw err;
  }
}

/**
 * The administrator's full view of the running service (`service.status`):
 * readiness, the start's epoch, the artifact and runtime identities, the
 * whole diagnosis (states, reasons, holders, generations, accepted heads),
 * what restart reconciliation decided, the connector's status and each
 * graph's publication status. Owner-only, over the private socket; it holds
 * no credential, token or secret.
 */
export function serviceStatus(service: ApiService, stopping = false): Record<string, unknown> {
  const build = artifactBuild();
  const publication: Record<string, unknown> = {};
  const recovery: Record<string, unknown> = {};
  for (const graphId of Object.keys(service.managed.diagnosis().graphs)) {
    try {
      publication[graphId] = service.publisher.status(graphId);
    } catch (err) {
      publication[graphId] = { state: 'unavailable', code: (err as { code?: string }).code ?? 'ORK_UNAVAILABLE' };
    }
    try {
      recovery[graphId] = service.checkpointer.status(graphId);
    } catch (err) {
      recovery[graphId] = { state: 'unavailable', code: (err as { code?: string }).code ?? 'ORK_UNAVAILABLE' };
    }
  }
  return {
    readiness: serviceReport(service, build.id, stopping ? 'stopping' : undefined),
    serviceId: service.managed.serviceId,
    epoch: service.epoch,
    startedAt: service.startedAt,
    build,
    runtime: { bun: typeof Bun === 'undefined' ? null : Bun.version, platform: process.platform, arch: process.arch },
    git: service.managed.managed.gitVersion,
    diagnosis: service.managed.diagnosis(),
    recovery: service.recovery,
    connector: service.connectorStatus(),
    publication,
    checkpoints: recovery,
  };
}
