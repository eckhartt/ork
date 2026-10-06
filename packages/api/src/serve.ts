import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_MANIFEST_FILE, ancestors, artifactBuild, parseBuildManifest, serviceHostPath } from '@ork/core';
import type { Diagnosis } from '@ork/core/managed-state';
import type { StopReport } from '@ork/core/supervised';
import { OrkError } from '@ork/core/types';
import { GitHubAppConnector } from './github.js';
import { newEpoch, notAdmittedReport, serviceReport, startHealthListener, type HealthListener, type HealthReport, type ServiceState } from './health.js';
import { LOOPBACK } from './http.js';
import { startApiService, type ApiService, type ApiServiceOptions } from './service.js';

/**
 * `ork-api serve`: the headless service as a supervised process
 * (specification `01M44SZ5ZZ` §9, §12; decision `01M42P6BKR`).
 *
 * **Configuration** is one owner-controlled JSON file (`ServeConfig`), read
 * once at start. It names the service home and protected host state, the
 * Git executable by absolute path, the service's Git identity, the loopback
 * listeners, and optionally the hosted OAuth connector, the GitHub App (by
 * the location of its owner-only private key file, never the key itself)
 * and HTTPS graph publication. Unknown keys refuse. The native runner is
 * never configured: it is this artifact's own (`serviceHostPath`), never
 * found on PATH.
 *
 * **Start never initializes, migrates or adopts.** The process first opens
 * its loopback health listener — liveness is answerable from then on — and
 * then starts the service once. If the start is not admitted the process
 * stays alive, not ready, holding nothing:
 *
 * - held by survivors (a previous artifact, its runner or a Git descendant
 *   still holds the home, host-state or a graph lock): start is retried on a
 *   bounded exponential backoff, never by taking over — the second writer
 *   is the one that waits;
 * - anything else (not initialized, newer schema, witness mismatch, missing
 *   runner, unsupported runtime): it waits for an operator, who stops the
 *   service and uses `ork-api maintenance`.
 *
 * **Stop** (`stop()`, on SIGTERM or SIGINT) marks the process not ready, then
 * closes publication, write admission, the listeners and the administrator
 * socket, settles queued and committing writes, drains every runner and Git
 * descendant, and only then releases ownership; the health listener closes
 * last. Nothing here kills a Git child to make a lock look free.
 */

export const SERVE_CONFIG_VERSION = 1;
/** The artifact manifest's filename at an artifact set's root, beside `ork-build.json`. */
export const ARTIFACT_MANIFEST_FILE = 'artifact-manifest.json';

export interface ServeConfig {
  version: typeof SERVE_CONFIG_VERSION;
  home: string;
  hostState: string;
  /** Git ≥ 2.42, by absolute path. */
  git: string;
  identity: { name: string; email: string };
  http: { hostname: string; port: number; allowedHosts: string[]; allowedOrigins: string[] };
  health: { hostname: string; port: number };
  connector?: { issuer: string; hostname: string; port: number; allowedOrigins: string[] };
  github?: { appId: string; privateKeyFile: string; apiBase?: string };
  publication?: { host: string; attemptDeadlineSeconds: number };
  heldRetry: { initialSeconds: number; maxSeconds: number };
  reconcileIntervalSeconds: number;
}

const ORK_CONFIG = 'ORK_CONFIG';
const fail = (message: string): never => {
  throw new OrkError(message, ORK_CONFIG);
};

type Json = Record<string, unknown>;

function object(value: unknown, where: string, keys: { required: string[]; optional?: string[] }): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${where} must be an object`);
  const o = value as Json;
  const known = new Set([...keys.required, ...(keys.optional ?? [])]);
  const unknown = Object.keys(o).filter((k) => !known.has(k));
  if (unknown.length > 0) fail(`${where} has unknown key${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}`);
  const missing = keys.required.filter((k) => !(k in o));
  if (missing.length > 0) fail(`${where} is missing ${missing.join(', ')}`);
  return o;
}

const text = (value: unknown, where: string, pattern?: RegExp): string => {
  if (typeof value !== 'string' || value === '' || (pattern !== undefined && !pattern.test(value))) fail(`${where} is not valid`);
  return value as string;
};

const absolute = (value: unknown, where: string): string => {
  const path = text(value, where);
  if (!isAbsolute(path) || resolve(path) !== path) fail(`${where} must be a canonical absolute path`);
  return path;
};

const integer = (value: unknown, where: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail(`${where} must be a whole number from ${min} to ${max}`);
  return value as number;
};

const loopback = (value: unknown, where: string): string => {
  const host = text(value, where);
  if (!LOOPBACK.has(host)) fail(`${where} must be a loopback address: the service listens behind the tunnel only`);
  return host;
};

const DNS = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const strings = (value: unknown, where: string, each: (v: unknown, w: string) => string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${where} must be a list`);
  return (value as unknown[]).map((v, i) => each(v, `${where}[${i}]`));
};
const origin = (v: unknown, w: string): string => {
  const o = text(v, w);
  let url: URL;
  try {
    url = new URL(o);
  } catch {
    return fail(`${w} is not an origin`);
  }
  if (url.origin !== o || o === 'null') fail(`${w} must be exactly an origin like https://ork.example.com`);
  return o;
};

/** Validate a parsed configuration document. Pure: reads no file. */
export function parseServeConfig(value: unknown): ServeConfig {
  const c = object(value, 'the configuration', {
    required: ['version', 'home', 'hostState', 'git', 'identity', 'http', 'health'],
    optional: ['connector', 'github', 'publication', 'heldRetry', 'reconcileIntervalSeconds', '$comment'],
  });
  if (c.version !== SERVE_CONFIG_VERSION) fail(`configuration version ${String(c.version)} is not supported (this build reads ${SERVE_CONFIG_VERSION})`);
  const identity = object(c.identity, 'identity', { required: ['name', 'email'] });
  const http = object(c.http, 'http', { required: ['hostname', 'port'], optional: ['allowedHosts', 'allowedOrigins'] });
  const health = object(c.health, 'health', { required: ['hostname', 'port'] });
  const config: ServeConfig = {
    version: SERVE_CONFIG_VERSION,
    home: absolute(c.home, 'home'),
    hostState: absolute(c.hostState, 'hostState'),
    git: absolute(c.git, 'git'),
    identity: { name: text(identity.name, 'identity.name', /^[^\n<>]{1,100}$/), email: text(identity.email, 'identity.email', /^[^\s<>@]+@[^\s<>@]+$/) },
    http: {
      hostname: loopback(http.hostname, 'http.hostname'),
      port: integer(http.port, 'http.port', 0, 65535),
      allowedHosts: strings(http.allowedHosts, 'http.allowedHosts', (v, w) => text(v, w, DNS)),
      allowedOrigins: strings(http.allowedOrigins, 'http.allowedOrigins', origin),
    },
    health: { hostname: loopback(health.hostname, 'health.hostname'), port: integer(health.port, 'health.port', 0, 65535) },
    heldRetry: { initialSeconds: 1, maxSeconds: 60 },
    reconcileIntervalSeconds: 60,
  };
  if (c.connector !== undefined) {
    const k = object(c.connector, 'connector', { required: ['issuer', 'hostname', 'port'], optional: ['allowedOrigins'] });
    config.connector = {
      issuer: origin(k.issuer, 'connector.issuer'),
      hostname: loopback(k.hostname, 'connector.hostname'),
      port: integer(k.port, 'connector.port', 0, 65535),
      allowedOrigins: strings(k.allowedOrigins, 'connector.allowedOrigins', origin),
    };
  }
  if (c.github !== undefined) {
    const g = object(c.github, 'github', { required: ['appId', 'privateKeyFile'], optional: ['apiBase'] });
    config.github = {
      appId: text(g.appId, 'github.appId', /^[1-9][0-9]{0,19}$/),
      privateKeyFile: absolute(g.privateKeyFile, 'github.privateKeyFile'),
      ...(g.apiBase === undefined ? {} : { apiBase: origin(g.apiBase, 'github.apiBase') }),
    };
    if (config.github.apiBase !== undefined && !config.github.apiBase.startsWith('https://')) fail('github.apiBase must be https');
  }
  if (c.publication !== undefined) {
    // HTTPS to one configured host only: the `file` fixture transport is never a service configuration.
    const p = object(c.publication, 'publication', { required: ['host'], optional: ['attemptDeadlineSeconds'] });
    config.publication = {
      host: text(p.host, 'publication.host', DNS),
      attemptDeadlineSeconds: p.attemptDeadlineSeconds === undefined ? 120 : integer(p.attemptDeadlineSeconds, 'publication.attemptDeadlineSeconds', 5, 3600),
    };
    if (config.github === undefined) fail('publication needs the GitHub App (github) for its short-lived credentials');
  }
  if (c.heldRetry !== undefined) {
    const h = object(c.heldRetry, 'heldRetry', { required: ['initialSeconds', 'maxSeconds'] });
    config.heldRetry = { initialSeconds: integer(h.initialSeconds, 'heldRetry.initialSeconds', 1, 600), maxSeconds: integer(h.maxSeconds, 'heldRetry.maxSeconds', 1, 3600) };
    if (config.heldRetry.maxSeconds < config.heldRetry.initialSeconds) fail('heldRetry.maxSeconds must be at least heldRetry.initialSeconds');
  }
  if (c.reconcileIntervalSeconds !== undefined) config.reconcileIntervalSeconds = integer(c.reconcileIntervalSeconds, 'reconcileIntervalSeconds', 0, 3600);
  const ports = [config.http.port, config.health.port, ...(config.connector === undefined ? [] : [config.connector.port])].filter((p) => p !== 0);
  if (new Set(ports).size !== ports.length) fail('http, health and connector listen on distinct ports');
  return config;
}

const uid = (): number => (typeof process.getuid === 'function' ? process.getuid() : -1);

/**
 * A file the service trusts: a regular file, not a symlink, owned by this
 * user, not writable by anyone else — and with `secret`, not readable by
 * anyone else either. Its directory is owned by this user or root and not
 * writable by others.
 */
export function checkProtectedFile(path: string, what: string, secret: boolean): void {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return fail(`${what} ${path} does not exist`);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) fail(`${what} ${path} must be a regular file, not a link`);
  if (stats.uid !== uid()) fail(`${what} ${path} must be owned by the service user`);
  if ((stats.mode & 0o022) !== 0) fail(`${what} ${path} must not be writable by group or others`);
  if (secret && (stats.mode & 0o077) !== 0) fail(`${what} ${path} must be readable by its owner only (mode 0600)`);
  const parent = statSync(dirname(path));
  if ((parent.uid !== uid() && parent.uid !== 0) || (parent.mode & 0o022) !== 0) fail(`${what}'s directory must not be writable by anyone but its owner`);
}

/** Read and validate the configuration file. */
export function loadServeConfig(path: string): ServeConfig {
  if (!isAbsolute(path)) fail('name the configuration file by absolute path');
  checkProtectedFile(path, 'the configuration file', false);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fail(`the configuration file ${path} is not JSON`);
  }
  return parseServeConfig(parsed);
}

// ── the artifact this process runs from ──────────────────────────────────

export interface ArtifactFile {
  path: string;
  sha256: string;
  size: number;
  mode: string;
}

/** The parts of `artifact-manifest.json` the running service reads. */
export interface ArtifactManifest {
  schema: 1;
  artifact: string;
  buildId: string;
  runtime: { bun: string; platform: string; arch: string };
  files: ArtifactFile[];
  [key: string]: unknown;
}

/** Where this build's artifact set is, and its artifact manifest, if it was packaged. */
export function artifactIdentity(): { root: string | null; manifest: ArtifactManifest | null } {
  const build = artifactBuild().id;
  const starts: string[] = [];
  const entry = process.argv[1];
  if (typeof entry === 'string' && entry !== '') starts.push(dirname(entry));
  try {
    starts.push(dirname(fileURLToPath(import.meta.url)));
  } catch {
    // No module URL: the entry alone.
  }
  for (const start of starts) {
    for (const dir of ancestors(start)) {
      let manifest;
      try {
        manifest = parseBuildManifest(readFileSync(join(dir, BUILD_MANIFEST_FILE), 'utf8'));
      } catch {
        continue;
      }
      if (manifest === null || manifest.id !== build) continue;
      try {
        const artifact = JSON.parse(readFileSync(join(dir, ARTIFACT_MANIFEST_FILE), 'utf8')) as ArtifactManifest;
        if (artifact?.schema === 1 && artifact.buildId === build) return { root: dir, manifest: artifact };
      } catch {
        // A checkout's build: no artifact manifest.
      }
      return { root: dir, manifest: null };
    }
  }
  return { root: null, manifest: null };
}

/** Re-hash every file an artifact manifest lists. Returns the mismatches (empty: intact). */
export function verifyArtifact(root: string, manifest: ArtifactManifest): string[] {
  const problems: string[] = [];
  for (const file of manifest.files) {
    const at = join(root, file.path);
    let bytes: Buffer;
    try {
      if (lstatSync(at).isSymbolicLink()) {
        problems.push(`${file.path}: is a link`);
        continue;
      }
      bytes = readFileSync(at);
    } catch {
      problems.push(`${file.path}: missing`);
      continue;
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== file.sha256 || bytes.length !== file.size) problems.push(`${file.path}: content differs from the manifest`);
    const mode = (statSync(at).mode & 0o777).toString(8).padStart(4, '0');
    if (mode !== file.mode) problems.push(`${file.path}: mode ${mode}, manifest ${file.mode}`);
  }
  return problems;
}

/** What `preStartRefusals` reads about this process; injectable so every branch is testable on one host. */
export interface StartProbe {
  platform: string;
  arch: string;
  bun: string | null;
  /** The native runner this artifact resolves to (`serviceHostPath`), or null. */
  host: string | null;
  /** SHA-256 and size of a file, or null when it cannot be read. */
  digest: (path: string) => { sha256: string; size: number } | null;
}

const fileDigest = (path: string): { sha256: string; size: number } | null => {
  try {
    if (lstatSync(path).isSymbolicLink()) return null;
    const bytes = readFileSync(path);
    return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
  } catch {
    return null;
  }
};

export const processProbe = (): StartProbe => ({
  platform: process.platform,
  arch: process.arch,
  bun: typeof Bun === 'undefined' ? null : Bun.version,
  host: serviceHostPath(),
  digest: fileDigest,
});

/** The packaged runner's path inside an artifact set. */
export const ARTIFACT_HOST = 'host/ork-service-host';

/**
 * Why this process cannot start the service at all, as safe codes; empty
 * when it may try. Checked before every start attempt:
 *
 * - **Linux only**, packaged or from a checkout: survivor identity, lock
 *   holders and the cancellation that bounds a publication attempt all read
 *   `/proc`, and without it a deadline would silently stop nothing
 *   (`ORK_RUNTIME_UNSUPPORTED`). The local CLI and daemon are unaffected.
 * - A packaged artifact runs only on the runtime it is locked to.
 * - A packaged artifact runs only **its own** native runner: the resolved
 *   host must be the artifact's `host/ork-service-host`, and its bytes must
 *   hash to the manifest's entry. A runnable host from another build — a
 *   mixed or half-copied upgrade — refuses (`ORK_ARTIFACT_MISMATCH`) before
 *   any lock is taken or Git is run.
 */
export function preStartRefusals(
  identity: { root?: string | null; manifest: ArtifactManifest | null },
  probe: StartProbe = processProbe(),
): Array<{ code: string; message: string }> {
  const refusals: Array<{ code: string; message: string }> = [];
  if (probe.platform !== 'linux') {
    refusals.push({
      code: 'ORK_RUNTIME_UNSUPPORTED',
      message: `the API service runs on Linux only (its supervision and cancellation read /proc); this is ${probe.platform}-${probe.arch}`,
    });
  }
  if (identity.manifest !== null) {
    const want = identity.manifest.runtime;
    if (probe.bun !== want.bun || probe.platform !== want.platform || probe.arch !== want.arch) {
      refusals.push({
        code: 'ORK_RUNTIME_UNSUPPORTED',
        message: `this artifact is locked to Bun ${want.bun} on ${want.platform}-${want.arch}; running Bun ${probe.bun ?? 'none'} on ${probe.platform}-${probe.arch}`,
      });
    }
  }
  if (probe.host === null) {
    refusals.push({ code: 'ORK_RUNNER_UNAVAILABLE', message: "this artifact's native runner (host/ork-service-host) is missing or not executable" });
  } else if (identity.manifest !== null) {
    const entry = identity.manifest.files.find((f) => f.path === ARTIFACT_HOST);
    const root = identity.root ?? null;
    const actual = probe.digest(probe.host);
    const problem =
      entry === undefined
        ? 'the artifact manifest lists no native runner'
        : root === null || resolve(probe.host) !== resolve(root, ARTIFACT_HOST)
          ? 'the native runner resolved is not this artifact\'s own host/ork-service-host'
          : actual === null
            ? 'the native runner could not be read to verify it'
            : actual.sha256 !== entry.sha256 || actual.size !== entry.size
              ? 'the native runner is not the one this artifact was built with (its hash differs from the manifest)'
              : null;
    if (problem !== null) refusals.push({ code: 'ORK_ARTIFACT_MISMATCH', message: problem });
  }
  return refusals;
}

// ── the supervising process ─────────────────────────────────────────────

/** One structured line for the journal. Never a secret, body, token, key or request. */
export interface ServeLogRecord {
  at: string;
  source: 'serve' | 'http' | 'admin' | 'connector' | 'mcp' | 'publication';
  [key: string]: unknown;
}

export interface ServeOptions {
  config: ServeConfig;
  log?: (record: ServeLogRecord) => void;
  /** Test control: the service options after composition (faults, hooks). Production passes none. */
  adjust?: (options: ApiServiceOptions) => ApiServiceOptions;
}

export interface ServeProcess {
  readonly health: HealthListener;
  report(): HealthReport;
  /** The running service, while one is admitted. */
  readonly service: ApiService | null;
  /** Resolves when the first start attempt has finished (admitted or not). */
  readonly firstAttempt: Promise<void>;
  stop(): Promise<StopReport | null>;
}

/** Read the App key from its owner-only file and hand it to the connector alone. */
function appConnector(config: NonNullable<ServeConfig['github']>): GitHubAppConnector {
  checkProtectedFile(config.privateKeyFile, 'the GitHub App private key', true);
  let pem: string;
  try {
    pem = readFileSync(config.privateKeyFile, 'utf8');
  } catch {
    return fail('the GitHub App private key could not be read');
  }
  try {
    return new GitHubAppConnector({ appId: config.appId, privateKeyPem: pem, ...(config.apiBase === undefined ? {} : { apiBase: config.apiBase }) });
  } catch (err) {
    if (err instanceof OrkError) throw err;
    return fail('the GitHub App private key is not a usable private key');
  }
}

/**
 * The trusted GitHub transport and App credentials a configuration names —
 * what stopped-service restore retrieval reaches the private recovery
 * repositories through, exactly as checkpoints were uploaded. Null when the
 * configuration names no HTTPS publication host or no App.
 */
export function configuredTransport(config: ServeConfig): { transport: { scheme: 'https'; host: string }; credentials: GitHubAppConnector } | null {
  if (config.publication === undefined || config.github === undefined) return null;
  return { transport: { scheme: 'https', host: config.publication.host }, credentials: appConnector(config.github) };
}

/** The service options a configuration composes to. */
export function serviceOptions(config: ServeConfig, log: (record: ServeLogRecord) => void): ApiServiceOptions {
  const runner = serviceHostPath();
  if (runner === null) throw new OrkError("this artifact's native runner is missing", 'ORK_RUNNER_UNAVAILABLE');
  const at = (): string => new Date().toISOString();
  const github = config.github === undefined ? undefined : appConnector(config.github);
  return {
    home: config.home,
    hostState: config.hostState,
    runner,
    git: config.git,
    identity: config.identity,
    http: {
      hostname: config.http.hostname,
      port: config.http.port,
      allowedHosts: config.http.allowedHosts,
      allowedOrigins: config.http.allowedOrigins,
    },
    httpLog: (r) => log({ ...r, at: r.at ?? at(), source: 'http' }),
    adminLog: (r) => log({ ...r, at: r.at ?? at(), source: 'admin' }),
    ...(github === undefined ? {} : { github }),
    reconcileIntervalMs: config.reconcileIntervalSeconds * 1000,
    ...(config.connector === undefined
      ? {}
      : {
          connector: {
            issuer: config.connector.issuer,
            hostname: config.connector.hostname,
            port: config.connector.port,
            allowedOrigins: config.connector.allowedOrigins,
            log: (r) => log({ ...r, at: at(), source: 'connector' }),
            mcpLog: (r) => log({ ...r, at: at(), source: 'mcp' }),
          },
        }),
    ...(config.publication === undefined || github === undefined
      ? {}
      : {
          publication: {
            transport: { scheme: 'https' as const, host: config.publication.host },
            credentials: github,
            attemptDeadlineMs: config.publication.attemptDeadlineSeconds * 1000,
            log: (r) => log({ ...r, at: at(), source: 'publication' }),
          },
        }),
  };
}

/**
 * Run the service as this process: health listener first, then one start,
 * retried only while survivors hold it. Throws only for what makes the
 * process itself unusable (configuration, the health listener's port).
 */
export function serve(options: ServeOptions): ServeProcess {
  const config = options.config;
  const log = (record: Omit<ServeLogRecord, 'at'> & { at?: string }): void => {
    try {
      options.log?.({ ...record, at: record.at ?? new Date().toISOString() } as ServeLogRecord);
    } catch {
      // Logging never changes an outcome.
    }
  };
  const build = artifactBuild().id;
  const identity = artifactIdentity();
  const processEpoch = newEpoch();
  const components = {
    connector: config.connector === undefined ? ('not-configured' as const) : ('unavailable' as const),
    publication: config.publication === undefined ? ('not-configured' as const) : ('configured' as const),
  };

  let service: ApiService | null = null;
  let waiting: { state: ServiceState; diagnosis: Diagnosis | null; codes: string[] } = { state: 'starting', diagnosis: null, codes: [] };
  let phase: 'running' | 'stopping' | 'stopped' = 'running';
  let retry: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  let starting: Promise<void> | null = null;

  const report = (): HealthReport => {
    if (service !== null) return serviceReport(service, build, phase === 'running' ? undefined : 'stopping');
    return notAdmittedReport({
      state: phase === 'running' ? waiting.state : phase,
      epoch: processEpoch,
      build,
      diagnosis: waiting.diagnosis,
      codes: phase === 'running' ? waiting.codes : ['ORK_UNAVAILABLE', ...waiting.codes],
      ...components,
    });
  };

  const health = startHealthListener({ hostname: config.health.hostname, port: config.health.port, report });
  log({ source: 'serve', event: 'listening', health: health.port, build, packaged: identity.manifest !== null });

  const attempt = async (): Promise<void> => {
    if (phase !== 'running') return;
    attempts += 1;
    const refusals = preStartRefusals(identity);
    if (refusals.length > 0) {
      waiting = { state: 'maintenance', diagnosis: null, codes: refusals.map((r) => r.code) };
      log({ source: 'serve', event: 'not-ready', state: 'maintenance', reasons: waiting.codes });
      return;
    }
    let started: Awaited<ReturnType<typeof startApiService>>;
    try {
      const composed = serviceOptions(config, (r) => options.log?.(r));
      started = await startApiService(options.adjust?.(composed) ?? composed);
    } catch (err) {
      const code = (err as { code?: string }).code;
      waiting = { state: 'maintenance', diagnosis: null, codes: [typeof code === 'string' ? code : 'ORK_UNAVAILABLE'] };
      log({ source: 'serve', event: 'not-ready', state: 'maintenance', reasons: waiting.codes });
      return;
    }
    if (started.service !== null) {
      if (phase !== 'running') {
        // Stopped while starting: let the start go at once.
        await started.service.stop();
        return;
      }
      service = started.service;
      const now = serviceReport(service, build);
      log({
        source: 'serve',
        event: 'started',
        epoch: service.epoch,
        state: now.state,
        reasons: now.reasons,
        attempts,
        build,
        ports: { http: service.http.port, health: health.port, ...(service.connector === null ? {} : { connector: service.connector.port }) },
      });
      return;
    }
    const d = started.diagnosis;
    waiting = { state: d.state, diagnosis: d, codes: [] };
    const reasons = notAdmittedReport({ state: d.state, epoch: processEpoch, build, diagnosis: d, ...components }).reasons;
    if (d.state === 'held-by-survivors') {
      // Ownership is still held by something that outlived its owner: wait for it to exit. Never take over.
      const delay = Math.min(config.heldRetry.maxSeconds, config.heldRetry.initialSeconds * 2 ** Math.min(attempts - 1, 16)) * 1000;
      log({ source: 'serve', event: 'held', state: d.state, reasons, retryInMs: delay, holders: d.holders?.holders.length ?? 0 });
      retry = setTimeout(() => {
        retry = null;
        starting = attempt();
      }, delay);
      return;
    }
    log({ source: 'serve', event: 'not-ready', state: d.state, reasons });
  };

  starting = attempt();
  const firstAttempt = starting;
  let stopping: Promise<StopReport | null> | null = null;

  return {
    health,
    report,
    get service() {
      return service;
    },
    firstAttempt,
    stop() {
      stopping ??= (async () => {
        phase = 'stopping';
        log({ source: 'serve', event: 'stopping' });
        if (retry !== null) clearTimeout(retry);
        retry = null;
        await starting;
        let drained: StopReport | null = null;
        const running = service;
        if (running !== null) {
          drained = await running.stop();
          const survivors = Object.values(drained.graphs).reduce((n, g) => n + g.survivors.length, drained.home.survivors.length);
          const holders = Object.values(drained.graphs).reduce((n, g) => n + g.holders.holders.length, drained.home.holders.holders.length);
          log({ source: 'serve', event: 'stopped', epoch: running.epoch, survivors, holders });
        } else {
          log({ source: 'serve', event: 'stopped' });
        }
        service = null;
        phase = 'stopped';
        await health.stop();
        return drained;
      })();
      return stopping;
    },
  };
}
