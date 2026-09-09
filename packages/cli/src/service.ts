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
import {
  ORK_SERVICE_STARTING,
  OrkError,
  artifactBuild,
  daemonEntryPath,
  homeOf,
  noServiceHostMessage,
  readServiceDiagnostics,
  serviceHostPath,
  type ServiceState,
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
  build: string | null;
  repo: string | null;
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
    build: text('build'),
    repo: text('repo'),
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

/** What `ork daemon start`/`status` print and return. */
export interface ServiceReport extends HostReport {
  /** The build the service actually answered with, where it answered at all. */
  serving: string | null;
  /** Did the endpoint answer `/health`? */
  answering: boolean;
}

/**
 * Ask the elected endpoint what it is, over the socket the host named.
 *
 * `probe`, deliberately: a service of another build is a fact this command
 * reports rather than a refusal it raises. The refusal belongs to the ordinary
 * operations that would act on the graph.
 */
async function joinEndpoint(report: HostReport): Promise<{ serving: string | null; answering: boolean }> {
  if (report.socket === null) return { serving: null, answering: false };
  const client = await SocketClient.connect(report.socket, { probe: true });
  return { serving: client?.daemon.build ?? null, answering: client !== null };
}

export async function startService(input: {
  repo?: string;
  timeoutMs?: number;
}): Promise<ServiceReport> {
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
 */
export function renderService(report: ServiceReport): string {
  const lines = [
    `home    ${report.home}`,
    `state   ${report.state}${report.elected ? ' (started by this command)' : ''}`,
  ];
  if (report.socket !== null) lines.push(`socket  ${report.socket}`);
  if (report.pid !== null) lines.push(`pid     ${report.pid}${report.startedAt ? `  started ${report.startedAt}` : ''}`);
  if (report.build !== null) lines.push(`build   ${report.build}`);
  if (report.repo !== null) lines.push(`repo    ${report.repo}`);
  if (report.socket !== null && !report.answering) {
    lines.push('note    the endpoint did not answer /health');
  }
  if (report.error) lines.push(`error   ${report.error.code}: ${report.error.message}`);
  return lines.join('\n') + '\n';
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
