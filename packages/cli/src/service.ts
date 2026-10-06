/**
 * `ork daemon start` and `ork daemon status`: the CLI's half of the election.
 *
 * The CLI does not elect anything itself. It runs the native service host —
 * found through this build's own artifact manifest, never on PATH — and reports
 * the one JSON line the host prints. That is the whole design: election is a
 * kernel advisory lock taken by a native executable, so it works before any
 * JavaScript runtime, any SQLite handle and any store are involved, and every
 * simultaneous starter contends over one file (specification `01M21RJYQP`,
 * decision 2).
 *
 * Two things the CLI adds on top of the host's line:
 *
 * - It spawns the host **detached**, in its own session, and unrefs it. The
 *   service must outlive the command that started it — a shell that runs
 *   `ork daemon start` and exits leaves a service behind, and nothing is
 *   registered with the system to bring one back.
 * - Where the host reports a ready service, the CLI joins it over the socket
 *   and reads `/health`. That is the confirmation the host cannot make: it does
 *   not speak the protocol, and the socket path may be longer than the
 *   platform's `sun_path` field, which this runtime binds and connects on and a
 *   native `connect(2)` would not (runtime ruling `01M21P31YA`).
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import {
  assertDaemonNotRetired,
  CONTROL_VERSION,
  ORK_SERVICE_STARTING,
  OrkError,
  artifactBuild,
  controlRoute,
  daemonEntryPath,
  homeOf,
  noServiceHostMessage,
  readServiceDiagnostics,
  serviceHostPath,
  type ControlError,
  type ControlHealth,
  type ControlStopResult,
  type ServiceState,
  type StopMarker,
} from '@ork/core';
import { SocketClient } from './socket-client.js';

/** The host could not be found, run, or understood. */
export const ORK_SERVICE_HOST = 'ORK_SERVICE_HOST';

/** The one line the native service host prints, as the CLI reads it. */
export interface HostReport {
  ork: 'service-host';
  /** Did this invocation win the election and launch the daemon? */
  elected: boolean;
  state: ServiceState | 'unknown';
  home: string;
  socket: string | null;
  pid: number | null;
  startedAt: string | null;
  /** The kernel's start time for `pid`, as the diagnostics record it. */
  startTime: string | null;
  epoch: string | null;
  build: string | null;
  repo: string | null;
  /** The intentional-stop sequence recorded for this home, where there is one. */
  stopSequence: number | null;
  stopKind: string | null;
  stopAt: string | null;
  stopReason: string | null;
  /** Which signal a force-stop delivered, where it delivered one. */
  signal: string | null;
  log: string | null;
  error?: { code: string; message: string };
}

/**
 * A report, or null when the line was not one. Kept separate from the spawn so
 * a test can drive every branch of the reading without a process.
 */
export function parseHostReport(line: string): HostReport | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const doc = value as Record<string, unknown>;
  if (doc.ork !== 'service-host' || typeof doc.home !== 'string') return null;
  const text = (key: string): string | null =>
    typeof doc[key] === 'string' && doc[key] !== '' ? (doc[key] as string) : null;
  return {
    ork: 'service-host',
    elected: doc.elected === true,
    state: (typeof doc.state === 'string' ? doc.state : 'unknown') as HostReport['state'],
    home: doc.home,
    socket: text('socket'),
    pid: typeof doc.pid === 'number' ? doc.pid : null,
    startedAt: text('startedAt'),
    startTime: text('startTime'),
    epoch: text('epoch'),
    build: text('build'),
    repo: text('repo'),
    stopSequence: typeof doc.stopSequence === 'number' ? doc.stopSequence : null,
    stopKind: text('stopKind'),
    stopAt: text('stopAt'),
    stopReason: text('stopReason'),
    signal: text('signal'),
    log: text('log'),
    error:
      typeof doc.error === 'object' && doc.error !== null
        ? {
            code: String((doc.error as Record<string, unknown>).code ?? ORK_SERVICE_HOST),
            message: String((doc.error as Record<string, unknown>).message ?? ''),
          }
        : undefined,
  };
}

/** Where this build's host is, or a typed refusal naming what is missing. */
export function hostBinary(): string {
  const path = serviceHostPath();
  if (path === null) {
    throw new OrkError(noServiceHostMessage(artifactBuild().id), ORK_SERVICE_HOST);
  }
  return path;
}

/**
 * Run the host and read its one line.
 *
 * `detached` is load-bearing rather than tidiness: it puts the host in a new
 * session, so the service it launches is not in this command's process group
 * and does not die with the shell that ran it. `unref` lets this process exit
 * the moment it has its answer, whether or not the host has finished exiting.
 */
export async function runHost(args: string[], timeoutMs = 30_000): Promise<HostReport> {
  const host = hostBinary();
  return new Promise<HostReport>((resolve, reject) => {
    const child = spawn(host, args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.unref();
      fn();
    };
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new OrkError(
              `the ork service host did not answer within ${Math.round(timeoutMs / 1000)}s`,
              ORK_SERVICE_HOST,
            ),
          ),
        ),
      timeoutMs,
    );
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on('error', (cause) =>
      finish(() => reject(new OrkError(`running ${host}: ${cause.message}`, ORK_SERVICE_HOST))),
    );
    child.on('close', () =>
      finish(() => {
        const report = parseHostReport(out.split('\n')[0] ?? '');
        if (report === null) {
          reject(
            new OrkError(
              `the ork service host said nothing this CLI understands: ${JSON.stringify(
                out.slice(0, 300),
              )}${err ? ` (stderr: ${err.slice(0, 300)})` : ''}`,
              ORK_SERVICE_HOST,
            ),
          );
          return;
        }
        resolve(report);
      }),
    );
  });
}

/**
 * One control request over the private socket.
 *
 * It carries no build header and takes no build refusal, because the controls
 * are the surface that stays available across a mismatch (specification
 * `01M21RJYQP`, decision 4): a CLI that could not read the health of a service
 * of another build could not diagnose the drift, and one that could not stop it
 * could not undo it.
 */
export function control<T>(input: {
  socketPath: string;
  path: string;
  method?: 'GET' | 'POST';
  body?: unknown;
  timeoutMs?: number;
}): Promise<T | null> {
  const payload = input.body === undefined ? null : JSON.stringify(input.body);
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath: input.socketPath,
        path: input.path,
        method: input.method ?? 'GET',
        timeout: input.timeoutMs ?? 5000,
        headers: payload === null ? {} : { 'content-type': 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** The control-v1 health of the service on this socket, or null if none answers. */
export function controlHealth(socketPath: string, timeoutMs?: number): Promise<ControlHealth | null> {
  return control<ControlHealth>({ socketPath, path: controlRoute('health'), timeoutMs }).then(
    (reply) => (reply !== null && (reply as ControlHealth).ok === true ? reply : null),
  );
}

/** What `ork daemon start`/`status` print and return. */
export interface ServiceReport extends HostReport {
  /** The build the service actually answered with, where it answered at all. */
  serving: string | null;
  /** Did the endpoint answer `/health`? */
  answering: boolean;
  /** The control-v1 health, where the endpoint answered it. */
  health: ControlHealth | null;
}

/**
 * Ask the elected endpoint what it is, over the socket the host named.
 *
 * `probe`, deliberately: a service of another build is a fact this command
 * reports rather than a refusal it raises. The refusal belongs to the ordinary
 * operations that would act on the graph.
 */
async function joinEndpoint(
  report: HostReport,
): Promise<{ serving: string | null; answering: boolean; health: ControlHealth | null }> {
  if (report.socket === null) return { serving: null, answering: false, health: null };
  const client = await SocketClient.connect(report.socket, { probe: true });
  // The control health beside it, and from the same endpoint: it is the reply
  // that carries the epoch, the marker and the pending counts, and it answers
  // whatever build the service is.
  const health = await controlHealth(report.socket);
  return { serving: client?.daemon.build ?? null, answering: client !== null, health };
}

export async function startService(input: {
  repo?: string;
  timeoutMs?: number;
}): Promise<ServiceReport> {
  // A retired home's daemon is never elected again: refused before the host
  // is asked, so no process is spawned to find out (specification
  // `01M44SZ5ZZ` §10).
  assertDaemonNotRetired(homeOf());
  const args = ['start', '--bun', process.execPath];
  // The daemon entry is named explicitly rather than left to the host's own
  // derivation. In a packaged set they are siblings and the two agree; in a
  // development tree cargo's `target/` and the daemon's `dist/` have no such
  // relation, and only the caller — which resolved its own artifact set to
  // find the host in the first place — knows where both are.
  const entry = daemonEntryPath();
  if (entry !== null) args.push('--daemon', entry);
  if (input.repo !== undefined) args.push('--repo', input.repo);
  const report = await runHost(args, input.timeoutMs);
  return { ...report, ...(await joinEndpoint(report)) };
}

export async function serviceStatus(timeoutMs?: number): Promise<ServiceReport> {
  const report = await runHost(['status'], timeoutMs);
  return { ...report, ...(await joinEndpoint(report)) };
}

/**
 * The prose form. One line per fact, because the reader of this command is
 * usually diagnosing rather than browsing.
 *
 * Where the endpoint answered the control, every control-v1 health field is
 * printed — that is what the command is for. Where it did not, the host's own
 * observation stands alone, which is the case that matters most: a home whose
 * service is wedged, or of another build, still has to be describable.
 */
export function renderService(report: ServiceReport): string {
  const lines = [
    `home    ${report.home}`,
    `state   ${report.state}${report.elected ? ' (started by this command)' : ''}`,
  ];
  if (report.socket !== null) lines.push(`socket  ${report.socket}`);
  if (report.pid !== null) lines.push(`pid     ${report.pid}${report.startedAt ? `  started ${report.startedAt}` : ''}`);
  const health = report.health ?? null;
  if (health !== null) {
    lines.push(`control v${health.control}`);
    lines.push(`epoch   ${health.epoch}`);
    lines.push(`build   ${health.build}`);
    lines.push(`start   ${health.startedAt}  kernel ${health.startTime ?? 'unknown'}`);
    lines.push(`install ${health.installation}`);
    lines.push(`format  graph ${health.graphFormat}`);
    lines.push(
      `schema  ${health.localStateSchema.length === 0 ? 'none — that service reports no local-state schema' : health.localStateSchema.join(', ')}`,
    );
    if (health.localStateMigration !== null && health.localStateMigration !== undefined) {
      const held = health.localStateMigration;
      lines.push(
        `held    ${held.kind} migration ${held.migration} stopped in ${held.phase}: ${held.error} — ` +
          'in maintenance until explicit recovery',
      );
    }
    lines.push(
      `pending ${health.pending.operations} operation(s), ${health.pending.commits} commit(s)`,
    );
    lines.push(`repo    ${health.repo ?? 'none'}`);
  } else {
    if (report.build !== null) lines.push(`build   ${report.build}`);
    if (report.epoch !== null) lines.push(`epoch   ${report.epoch}`);
    if (report.repo !== null) lines.push(`repo    ${report.repo}`);
  }
  lines.push(`stop    ${renderStop(health?.stop ?? null, report)}`);
  if (report.signal !== null) lines.push(`signal  ${report.signal}`);
  // A stopped home keeps the socket file its last owner bound — the lock, not
  // the file, is the ownership proof — so the endpoint not answering there is
  // the expected state rather than a finding.
  if (report.socket !== null && !report.answering && report.state !== 'stopped') {
    lines.push('note    the endpoint did not answer /health');
  }
  if (report.error) lines.push(`error   ${report.error.code}: ${report.error.message}`);
  return lines.join('\n') + '\n';
}

/**
 * The intentional-stop sequence as a reader needs it: the number first,
 * because the number is what a UI remembers and refuses to restart across.
 */
function renderStop(marker: StopMarker | null, report: ServiceReport): string {
  if (marker !== null) {
    return (
      `#${marker.sequence} ${marker.kind}${marker.at ? ` at ${marker.at}` : ''}` +
      `${marker.by ? ` by ${marker.by}` : ''}${marker.reason ? ` — ${marker.reason}` : ''}`
    );
  }
  if (report.stopSequence !== null) {
    return (
      `#${report.stopSequence} ${report.stopKind ?? 'unknown'}` +
      `${report.stopAt ? ` at ${report.stopAt}` : ''}${report.stopReason ? ` — ${report.stopReason}` : ''}`
    );
  }
  return 'never (this home has recorded no intentional stop)';
}

/** One progress report while a drain is running. */
export interface StopProgress {
  waitedMs: number;
  state: ServiceState | 'unknown';
  pending: ControlHealth['pending'];
}

/** What `ork daemon stop` and `ork daemon force-stop` answer with. */
export interface StopReport {
  home: string;
  /** Did this command actually ask for a stop, or was it already stopped? */
  accepted: boolean;
  /** Is the service gone — its locks released — by the time this returned? */
  stopped: boolean;
  epoch: string | null;
  stop: StopMarker | null;
  waitedMs: number;
  state: ServiceState | 'unknown';
  pending: ControlHealth['pending'];
  /** Which signal a force-stop delivered, where it delivered one. */
  signal: string | null;
}

/**
 * `ork daemon stop`: ask the elected service to drain, and watch it finish.
 *
 * The drain belongs to the daemon — it closes admission, completes what it
 * accepted, and exits — so this command's whole job is to name the epoch, read
 * the marker back, and report progress until the locks are released. It never
 * signals anything and never gives up on the service: there is no deadline in
 * the specification and there is none here, because a stop that killed a slow
 * sync at some arbitrary second is exactly what draining exists to prevent.
 * The command that ends a service anyway is `ork daemon force-stop`.
 */
export async function stopService(input: {
  by?: string;
  timeoutMs?: number;
  /** How often to report progress; production keeps the specification's 5s. */
  progressEveryMs?: number;
  /** How often to re-read the endpoint. */
  pollMs?: number;
  onProgress?: (progress: StopProgress) => void;
} = {}): Promise<StopReport> {
  const every = input.progressEveryMs ?? 5000;
  const poll = input.pollMs ?? 250;
  const observed = await serviceStatus(input.timeoutMs);
  const empty = { operations: 0, commits: 0 };
  if (observed.socket === null || observed.state === 'stopped') {
    return {
      home: observed.home,
      accepted: false,
      stopped: true,
      epoch: null,
      stop: observed.health?.stop ?? null,
      waitedMs: 0,
      state: 'stopped',
      pending: empty,
      signal: null,
    };
  }
  const socket = observed.socket;
  const health = observed.health;
  if (health === null) {
    // Holding the lock and not answering its own control. Nothing here may
    // signal it — that is force-stop's decision to make, out loud.
    throw new OrkError(
      `the ork service for ${observed.home} holds its lock and does not answer control v${CONTROL_VERSION} ` +
        `(state ${observed.state}) — it cannot be asked to drain; ork daemon force-stop ends it, ` +
        'after checking it is the process the diagnostics describe',
      ORK_SERVICE_STARTING,
    );
  }
  const asked = await control<ControlStopResult | ControlError>({
    socketPath: socket,
    path: controlRoute('stop'),
    method: 'POST',
    body: { epoch: health.epoch, by: input.by ?? 'ork daemon stop' },
  });
  if (asked === null) {
    throw new OrkError(
      `the ork service for ${observed.home} did not answer the stop control`,
      ORK_SERVICE_HOST,
    );
  }
  if (asked.ok !== true) {
    const failed = asked as ControlError;
    throw new OrkError(failed.error.message, failed.error.code);
  }
  const accepted = asked as ControlStopResult;
  const at = Date.now();
  let reported = 0;
  let pending = accepted.pending;
  let state: ServiceState | 'unknown' = accepted.state;
  for (;;) {
    const waited = Date.now() - at;
    const now = await controlHealth(socket, 2000);
    if (now !== null) {
      pending = now.pending;
      state = now.state;
    } else {
      // The endpoint stopped answering. The lock, not the socket, says whether
      // the service is really gone, so the host is asked before it is claimed.
      const after = await serviceStatus(input.timeoutMs);
      if (after.state === 'stopped') {
        return {
          home: observed.home,
          accepted: true,
          stopped: true,
          epoch: accepted.epoch,
          stop: accepted.stop,
          waitedMs: Date.now() - at,
          state: 'stopped',
          pending: { operations: 0, commits: 0 },
          signal: null,
        };
      }
      state = after.state;
    }
    if (waited - reported >= every) {
      reported = Math.floor(waited / every) * every;
      input.onProgress?.({ waitedMs: waited, state, pending });
    }
    await new Promise((done) => setTimeout(done, poll));
  }
}

/**
 * `ork daemon force-stop`: end the service without asking it.
 *
 * Entirely the native host's work, and deliberately so — it records the
 * intentional-stop sequence, verifies the target by PID and kernel start time,
 * and signals the process group without speaking a word of RPC. Which is why
 * it works from a CLI of another build, against a service that answers
 * nothing (specification `01M21RJYQP`, decision 2).
 */
export async function forceStopService(input: { by?: string; graceMs?: number; timeoutMs?: number } = {}): Promise<
  StopReport & { report: ServiceReport }
> {
  const args = ['force-stop', '--by', input.by ?? 'ork daemon force-stop'];
  if (input.graceMs !== undefined) args.push('--grace-ms', String(input.graceMs));
  const host = await runHost(args, input.timeoutMs);
  const report: ServiceReport = { ...host, serving: null, answering: false, health: null };
  return {
    report,
    home: host.home,
    accepted: host.signal !== null,
    stopped: host.state === 'stopped' && host.error === undefined,
    epoch: host.epoch,
    stop:
      host.stopSequence === null
        ? null
        : {
            sequence: host.stopSequence,
            kind: (host.stopKind ?? 'force') as StopMarker['kind'],
            at: host.stopAt ?? '',
            reason: host.stopReason,
            by: input.by ?? 'ork daemon force-stop',
          },
    waitedMs: 0,
    state: host.state,
    pending: { operations: 0, commits: 0 },
    signal: host.signal,
  };
}

/**
 * The code a caller branches on, or null when the service is usable.
 * `ORK_SERVICE_STARTING` is the specification's name for "not ready within the
 * startup wait", and it carries the observed state rather than a guess.
 */
export function refusalOf(report: ServiceReport): { code: string; message: string } | null {
  if (report.error) return report.error;
  if (report.state === 'ready') return null;
  return {
    code: ORK_SERVICE_STARTING,
    message: `the ork service for ${report.home} is ${report.state}`,
  };
}

/** The home this CLI addresses, and whatever is recorded about its service. */
export function localDiagnostics(): { home: string; service: ReturnType<typeof readServiceDiagnostics> } {
  const home = homeOf();
  return { home, service: readServiceDiagnostics(home) };
}

export { ORK_SERVICE_STARTING };
