import { randomBytes } from 'node:crypto';
import type { Diagnosis } from '@ork/core/managed-state';
import { OrkError } from '@ork/core/types';
import { LOOPBACK } from './http.js';
import type { ApiService } from './service.js';

/**
 * Process liveness and service readiness, kept apart (specification
 * `01M44SZ5ZZ` §9: "Liveness is separate from readiness").
 *
 * **Live** means this process is running and answering: nothing more. It is
 * true in every state below, including the ones that refuse readiness, so a
 * supervisor never restarts a process merely because the graphs it guards
 * need an operator.
 *
 * **Ready** means the service holds ownership, its metadata is admitted
 * against its witness, its supervised runner works, and every enrolled graph
 * is admitted with its writes open. Anything else is not ready, with safe
 * reason codes: a missing or broken runner (`ORK_RUNNER_UNAVAILABLE`), a
 * held home or graph (`ORK_SERVICE_HELD`, `ORK_HOST_STATE_HELD`,
 * `ORK_REPO_HELD` — survivors), a newer schema (`ORK_SCHEMA_NEWER`), an
 * unsupported graph format (`ORK_GRAPH_FORMAT_UNSUPPORTED`), a witness or
 * state mismatch (`ORK_RECOVERY_REQUIRED`), an uninitialized home
 * (`ORK_NOT_INITIALIZED`), an unsupported runtime or a platform other than
 * Linux (`ORK_RUNTIME_UNSUPPORTED`), a native runner that is not the
 * packaged artifact's own (`ORK_ARTIFACT_MISMATCH`), or a graph whose writes
 * closed on an uncertain outcome.
 *
 * **Epoch** is this start's random connection epoch: it changes on every
 * start and restart, and says nothing about any graph's authority
 * generation, which an ordinary restart keeps.
 *
 * The report carries states, counts and codes only — no path, host,
 * message, graph ID, generation or holder — because the listener answers
 * without a credential. The administrator's `service.status` carries the
 * full diagnosis over the private socket.
 */

export type ServiceState = 'starting' | 'ready' | 'maintenance' | 'needs-recovery' | 'held-by-survivors' | 'stopping' | 'stopped';

export interface HealthReport {
  live: true;
  ready: boolean;
  state: ServiceState;
  /** This start's epoch; while no start is admitted, the supervising process's own. */
  epoch: string;
  /** Safe reason codes, deduplicated and sorted. Empty when ready. */
  reasons: string[];
  graphs: { total: number; ready: number; needsRecovery: number; heldBySurvivors: number; writesClosed: number };
  components: { connector: 'not-configured' | 'unavailable' | 'serving'; publication: 'configured' | 'not-configured' };
  /** The artifact build serving this process (diagnostic provenance only). */
  build: string;
}

const CODE = /^ORK_[A-Z0-9_]+$/;
const safeCodes = (codes: Iterable<string | undefined>): string[] =>
  [...new Set([...codes].filter((c): c is string => typeof c === 'string' && CODE.test(c)))].sort();

const NO_GRAPHS: HealthReport['graphs'] = { total: 0, ready: 0, needsRecovery: 0, heldBySurvivors: 0, writesClosed: 0 };

/** A process that has no admitted service: why, as the start's diagnosis (or a pre-start refusal) gave it. */
export function notAdmittedReport(input: {
  state: ServiceState;
  epoch: string;
  build: string;
  diagnosis?: Diagnosis | null;
  codes?: readonly string[];
  connector: HealthReport['components']['connector'];
  publication: HealthReport['components']['publication'];
}): HealthReport {
  const d = input.diagnosis ?? null;
  const graphs = d === null ? NO_GRAPHS : countGraphs(d, () => null);
  return {
    live: true,
    ready: false,
    state: input.state,
    epoch: input.epoch,
    reasons: safeCodes([
      ...(input.codes ?? []),
      ...(d?.reasons.map((r) => r.code) ?? []),
      ...Object.values(d?.graphs ?? {}).flatMap((g) => g.reasons.map((r) => r.code)),
    ]),
    graphs,
    components: { connector: input.connector, publication: input.publication },
    build: input.build,
  };
}

function countGraphs(d: Diagnosis, writesClosed: (graphId: string) => string | null): HealthReport['graphs'] {
  const counts = { ...NO_GRAPHS };
  for (const [graphId, g] of Object.entries(d.graphs)) {
    counts.total += 1;
    if (g.state === 'held-by-survivors') counts.heldBySurvivors += 1;
    else if (g.state === 'needs-recovery') counts.needsRecovery += 1;
    else if (writesClosed(graphId) !== null) counts.writesClosed += 1;
    else counts.ready += 1;
  }
  return counts;
}

/** Readiness of a running service, now. */
export function serviceReport(service: ApiService, build: string, state?: 'stopping'): HealthReport {
  const d = service.managed.diagnosis();
  const runner = service.managed.managed.admission;
  const writesClosed = (graphId: string): string | null => {
    try {
      return service.graphs.authority(graphId).writeAdmission;
    } catch {
      return 'the service is stopping';
    }
  };
  const graphs = countGraphs(d, writesClosed);
  const codes: Array<string | undefined> = [...d.reasons.map((r) => r.code), ...Object.values(d.graphs).flatMap((g) => g.reasons.map((r) => r.code))];
  let current: ServiceState = d.state;
  if (!runner.open) {
    current = 'maintenance';
    codes.push('ORK_RUNNER_UNAVAILABLE');
  }
  if (current === 'ready' && graphs.writesClosed > 0) {
    current = 'needs-recovery';
    codes.push('ORK_RECOVERY_REQUIRED');
  }
  if (state === 'stopping') current = 'stopping';
  const connector = service.connectorStatus().state;
  return {
    live: true,
    ready: current === 'ready',
    state: current,
    epoch: service.epoch,
    reasons: current === 'ready' ? [] : safeCodes(state === 'stopping' ? ['ORK_UNAVAILABLE', ...codes] : codes),
    graphs,
    components: { connector, publication: service.publisher.configured ? 'configured' : 'not-configured' },
    build,
  };
}

/** A fresh random epoch for a process that has not admitted a service yet. */
export const newEpoch = (): string => randomBytes(16).toString('hex');

export interface HealthListenerOptions {
  /** Loopback only. Never routed through the tunnel. */
  hostname?: string;
  /** 0 allocates a free port. */
  port?: number;
  report: () => HealthReport;
}

export interface HealthListener {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
}

const json = (status: number, body: unknown): Response =>
  new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });

/**
 * The health listener: `GET /livez` (200 while the process answers) and
 * `GET /readyz` (200 when ready, else 503), both with the safe report.
 * Loopback only; a Host other than its own loopback authority, any other
 * method, path or a query string is refused. It reads nothing from a
 * request but its method, path and Host.
 */
export function startHealthListener(options: HealthListenerOptions): HealthListener {
  const hostname = options.hostname ?? '127.0.0.1';
  if (!LOOPBACK.has(hostname)) throw new OrkError(`the health listener binds loopback only; ${hostname} is not loopback`, 'ORK_VALIDATION');
  let allowed = new Set<string>();
  const server = Bun.serve({
    hostname,
    port: options.port ?? 0,
    maxRequestBodySize: 1024,
    development: false,
    fetch(req) {
      const url = new URL(req.url);
      const host = (req.headers.get('host') ?? '').toLowerCase();
      if (!allowed.has(host)) return json(400, { error: 'ORK_BAD_REQUEST' });
      if (req.method !== 'GET' || url.search !== '') return json(405, { error: 'ORK_BAD_REQUEST' });
      if (url.pathname !== '/livez' && url.pathname !== '/readyz') return json(404, { error: 'ORK_NOT_FOUND' });
      let report: HealthReport;
      try {
        report = options.report();
      } catch {
        // Answering at all is liveness; a report that could not be built is not readiness.
        return json(url.pathname === '/livez' ? 200 : 503, { live: true, ready: false, state: 'maintenance', reasons: ['ORK_UNAVAILABLE'] });
      }
      if (url.pathname === '/livez') return json(200, report);
      return json(report.ready ? 200 : 503, report);
    },
    error() {
      return json(500, { error: 'ORK_UNAVAILABLE' });
    },
  });
  const port = server.port!;
  const authority = hostname === '::1' ? `[::1]:${port}` : `${hostname}:${port}`;
  allowed = new Set([authority, ...(hostname === 'localhost' ? [] : [`localhost:${port}`])]);
  return {
    url: `http://${authority}`,
    port,
    stop: async () => {
      await server.stop(true);
    },
  };
}
