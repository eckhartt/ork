import { readFile } from 'node:fs/promises';
import { Command } from 'commander';
import {
  ALL_OPS,
  EXIT_UNKNOWN,
  homeOf,
  isUnknownOutcome,
  DEFAULT_CONFIG_YML,
  DEFAULT_PROMPTS,
  MIGRATION_RECORD_FILE,
  OrkError,
  OrkStore,
  STATUS_CATEGORIES,
  migrateBranch,
  missingSeedTypes,
  parseConfig,
  parseNodeHistory,
  readOverrides,
  statusNames,
  statusesOf,
  type AddTypesResult,
  type BodyConflictDetails,
  type DeclaredStatuses,
  type MigrationResult,
  type NodeSnapshot,
  type NodeStatus,
  type OrkClient,
  type OrkConfig,
  type StatusCategory,
  type TetherResult,
  type TethersResult,
  type UntetherResult,
  ORK_NAV_REFUSED,
  ORK_NAV_TARGET_INVALID,
  type ZoomResult,
} from '@ork/core';
import { homeVersusDaemon, orkHome, probeBun, probeGit, readHome } from './home.js';
import { checkoutFor, connectHomeService, daemonSocketPath, openClient } from './open.js';
import {
  BuildMismatchError,
  SocketClient,
  UnknownOutcomeError,
  cliIdentity,
} from './socket-client.js';
import { EXPORT_FORMAT, backlinksResult, evaluateSearch, frontierResult, searchResult } from '@ork/core/remote';
import { badge, fail, nodeJson, nodeLine, printJson, shortId } from './ui.js';
import { checkFilters, runList, searchQueryFromFlags, type Filters } from './listing.js';
import {
  forceStopService,
  refusalOf,
  renderService,
  serviceStatus,
  startService,
  stopService,
} from './service.js';
import { backlinksOf, frontierOf } from './query.js';
import { registerAdminCommands } from './admin.js';
import { registerHandover } from './handover.js';
import {
  migrationPruneCommand,
  migrationRecoverCommand,
  migrationRestoreCommand,
  migrationResumeCommand,
  migrationStatusCommand,
} from './recovery.js';
import {
  defaultSkillDirs,
  gatedSkillsFor,
  loadDiagramSkill,
  renderImplementSkill,
  renderInterviewSkill,
  renderSkill,
  renderSpecSkill,
  renderTicketsSkill,
  renderWayfinderSkill,
  writeSkill,
  type SkillFiles,
} from './skill.js';
import { renderMcpSkills } from './skillMcp.js';
import { registerDeviceState } from './deviceState.js';
import {
  failRemote,
  openRemote,
  registerRemote,
  remoteCreate,
  remoteInfo,
  remoteShow,
  remoteStore,
  remoteUnsupported,
  selectRoute,
  type Route,
} from './remote.js';
import { registerDrafts, remoteBodyWithDrafts } from './drafts.js';
import { registerDesktopMode, registerGraphBridge } from './graphBridge.js';
import {
  deferredObservation,
  localRefusal,
  remoteAddTypes,
  remoteArchive,
  remoteBacklinks,
  remoteBind,
  remoteClaim,
  remoteCloseout,
  remoteEdge,
  remoteExport,
  remoteFieldWrite,
  remoteFrontier,
  remoteList,
  remoteLog,
  remoteMeta,
  remoteMissingSeedTypes,
  remoteParent,
  remotePrompt,
  remoteRelease,
  remoteSearch,
  remoteSync,
  remoteTaxonomy,
  remoteZoom,
  ORK_NATIVE_UNAVAILABLE,
  type RemoteTypeAdditions,
} from './remoteCommands.js';
import type { RemoteSession } from './remote.js';

/**
 * Readers hang up: `ork export | head`, `ork search … | jq -r '.results[0]'`.
 * The next write raises EPIPE, and an unhandled error event turns an ordinary
 * pipeline into a stack trace. Exiting quietly is the Unix convention.
 *
 * stdout losing its reader means the output is no longer wanted, so exit 0.
 * stderr carries only diagnostics: swallow the hangup there without touching
 * the exit code a failing command already chose.
 */
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EPIPE') throw err;
  process.exit(0);
});
process.stderr.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EPIPE') throw err;
});

const program = new Command();
program
  .name('ork')
  .description('context graph CLI — the plan lives on the orchestrator branch')
  .version('0.2.0')
  /**
   * Which checkout this invocation is about, when it is not the working
   * directory. `ork --repo <path> ls`.
   *
   * A program-level option rather than one on each of sixty commands, and the
   * first of the three selectors the specification names: explicit `--repo`,
   * then `ORK_REPO`, then the working directory (decision 3). `ork daemon
   * start --repo` keeps its own, with the same meaning, because the host takes
   * it as an argument.
   */
  .option('--repo <path>', 'the checkout this command is about (default: ORK_REPO, else cwd)')
  /**
   * An explicit migrated graph, `<profile>:<graphId>`, with no checkout at
   * all (specification `01M44SZ5ZZ` §8). It and `--repo` are alternatives.
   */
  .option('--graph <profile:graphId>', 'a migrated graph on a configured remote profile; needs no checkout');

/**
 * The checkout every graph command resolves against.
 *
 * Read through commander's parsed options rather than off `process.argv`, so
 * `--repo` behaves like an option and not like a string search.
 */
function orkCheckout(): string {
  if (program.opts<{ graph?: string }>().graph !== undefined) {
    throw new OrkError('--graph selects a migrated graph; this command works on a checkout', 'ORK_CAPABILITY_UNSUPPORTED');
  }
  return checkoutFor(program.opts<{ repo?: string }>().repo);
}

/**
 * Where this invocation's graph lives, decided before anything local runs: an
 * explicit `--graph`, or the checkout's explicit association, routes to that
 * service and never to the local daemon; anything else is local, unchanged.
 */
function orkRoute(): Route {
  const { graph, repo } = program.opts<{ graph?: string; repo?: string }>();
  return selectRoute({ graph, repo, store: remoteStore() });
}

/** The route, or the refusal that decided it, reported the way the command would report it. */
function routeOrFail(json: boolean): Route {
  try {
    return orkRoute();
  } catch (err) {
    fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
  }
}

interface Ctx {
  client: OrkClient;
  json: boolean;
}

/**
 * Run one command against its migrated graph's service. The answer — or the
 * refusal, or the unknown outcome with its operation ID — is the command's
 * answer: nothing local runs after it, whatever happened.
 */
async function withRemote(
  route: Extract<Route, { kind: 'remote' }>,
  json: boolean,
  run: (session: RemoteSession) => Promise<void>,
): Promise<void> {
  try {
    await run(openRemote(route));
  } catch (err) {
    failRemote(err, json);
  }
}

/**
 * A local refusal with its typed details — `ORK_NO_UI`, the window's own
 * refusals — exiting 3 for the unknown classes and 1 otherwise, as `fail` does.
 */
function refuseLocal(err: OrkError, json: boolean): never {
  const details = (err as { details?: Record<string, unknown> }).details;
  if (json) printJson({ error: { code: err.code, message: err.message, ...(details === undefined ? {} : { details }) } });
  else process.stderr.write(`ork: ${err.message}\n`);
  process.exit(isUnknownOutcome(err.code) ? EXIT_UNKNOWN : 1);
}

/** Refuse a command for a migrated graph, with whatever typed details the refusal carries. */
function refuseRemote(err: OrkError, json: boolean): never {
  const details = (err as { details?: Record<string, unknown> }).details;
  if (json && details !== undefined) {
    printJson({ error: { code: err.code, message: err.message, details } });
    process.exit(1);
  }
  fail(err.message, json, err.code);
}

async function withClient(json: boolean, run: (ctx: Ctx) => Promise<void>): Promise<void> {
  let client: OrkClient | null = null;
  // A migrated graph is answered by its service or not at all: commands not
  // yet carried remotely refuse here, before any local service is touched.
  const route = routeOrFail(json);
  if (route.kind === 'remote') fail(remoteUnsupported(route).message, json, 'ORK_CAPABILITY_UNSUPPORTED');
  try {
    client = await openClient(orkCheckout());
    await run({ client, json });
  } catch (err) {
    // The build-mismatch verdict carries both builds, both script paths and
    // the recovery steps, and a --json caller needs all of them: fail() can
    // only carry code+message.
    if (err instanceof BuildMismatchError) {
      if (json) printJson({ error: err.toJSON() });
      else process.stderr.write(`ork: ${err.message}\n`);
      process.exit(1);
    }
    // The third class. It carries the op and the reason as well as the code,
    // and it exits 3: neither completed nor refused, and nothing is sent
    // again.
    if (err instanceof UnknownOutcomeError) {
      if (json) printJson({ error: err.toJSON() });
      else process.stderr.write(`ork: ${err.message}\n`);
      process.exit(EXIT_UNKNOWN);
    }
    fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
  } finally {
    await client?.close().catch(() => {});
  }
}

/**
 * The two answers a graph command has: its migrated graph's service, or —
 * for an unmigrated checkout — the local client, unchanged. Decided before
 * anything local runs; there is no path from the first to the second.
 */
function remoteOr(json: boolean, remote: (session: RemoteSession) => Promise<void>, local: (ctx: Ctx) => Promise<void>): Promise<void> {
  const route = routeOrFail(json);
  if (route.kind === 'remote') return withRemote(route, json, remote);
  return withClient(json, local);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function bodyFromFlags(opts: {
  stdin?: boolean;
  file?: string;
  body?: string;
}): Promise<string | undefined> {
  if (opts.stdin) return readStdin();
  if (opts.file) return readFile(opts.file, 'utf8');
  return opts.body;
}

/**
 * `--pr` off the command line, or a clear error. `none` clears the binding.
 *
 * Number() is not a validator: Number('14x') is NaN and Number('0x10') is 16.
 * NaN was the dangerous one, because it did not fail the same way on both
 * transports — the direct client tripped frontmatter validation, but
 * JSON.stringify turns NaN into null on the wire and the daemon reads null as
 * "delete this key", so `--pr 14x` against a running daemon silently DELETED
 * the pr binding and printed the success line. Digits only, checked here,
 * before either transport is chosen.
 */
function parsePr(value: string): number | null {
  if (value === 'none') return null;
  const pr = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(pr) || pr <= 0) {
    throw new Error(`--pr expects a positive PR number or 'none', got '${value}'`);
  }
  return pr;
}

/**
 * Client-side validation, reported the way the command it guards would report
 * it. Runs before a client is opened, so a rejected value never reaches a
 * transport at all — the divergence being fixed lived in the transports.
 */
function validated<T>(json: boolean, run: () => T): T {
  try {
    return run();
  } catch (err) {
    fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_VALIDATION');
  }
}

/**
 * Meta keys the CLI refuses. `__proto__` is the one that bit: assigning it on
 * an object literal reaches Object.prototype's setter instead of creating an
 * entry, so the pair vanished and the command reported success. `constructor`
 * and `prototype` do land, but a graph carrying them is a trap for anything
 * downstream that reads meta back into an object, and no real key is called
 * that.
 */
const UNSAFE_META_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * A meta value's type, when the text says so unambiguously.
 *
 * The rule is round-tripping: a value becomes a number only if printing that
 * number gives back exactly what was typed. `Number()` alone silently rewrote
 * the input — `issue=911992547409934871` stored 911992547409934800, past
 * MAX_SAFE_INTEGER, and `ticket=007` stored 7. Both now stay strings, which is
 * what they were: an id that cannot survive a float is not a number, and a
 * zero-padded ticket is a label.
 */
function metaValue(value: string): unknown {
  if (value === '') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  const asNumber = Number(value);
  // Integers only, as before — 1.5 and 1e3 have always stayed strings.
  if (/^-?\d+$/.test(value) && Number.isSafeInteger(asNumber) && String(asNumber) === value) {
    return asNumber;
  }
  return value;
}

function parseMeta(pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq === -1) throw new Error(`--meta expects key=value, got '${pair}'`);
    const key = pair.slice(0, eq);
    if (UNSAFE_META_KEYS.has(key)) throw new Error(`meta key '${key}' is not allowed`);
    out[key] = metaValue(pair.slice(eq + 1));
  }
  return out;
}

// ── init / info ───────────────────────────────────────────────────────

program
  .command('init')
  .description('create (or adopt) the orchestrator data branch in this repo')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const route = routeOrFail(!!opts.json);
    if (route.kind === 'remote') {
      refuseRemote(localRefusal(route, 'init', 'its service already owns the graph, and init would seed a local data branch beside it'), !!opts.json);
    }
    let client: OrkClient | null = null;
    try {
      // Through the service, like everything else: "Init, format migration,
      // configuration changes, sync, and session close-out all enter the
      // service coordinator. No production init helper or repair command
      // independently opens a store" (specification `01M21RJYQP`, decision 1).
      // `repo.open --init` is that entry — it registers the repository and
      // takes its lock exactly as an ordinary open does, and seeds the data
      // branch on the way through.
      client = await openClient(orkCheckout(), { init: true });
      const { repoRoot, dataDir, branch } = await client.info();
      const info = { repoRoot, dataDir, branch };
      if (opts.json) printJson(info);
      else {
        process.stdout.write(`initialized '${info.branch}' branch\n`);
        process.stdout.write(`data worktree: ${info.dataDir}\n`);
      }
    } catch (err) {
      fail((err as Error).message, !!opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
    } finally {
      await client?.close().catch(() => {});
    }
  });

/**
 * `ork version` — which CLI is talking to which daemon, and whether they agree.
 *
 * Deliberately service-optional: it resolves the socket path directly rather
 * than through `openClient`, which would start a service and open a
 * repository. A version check that needs a running service cannot run in the
 * situations it exists for — a build mismatch, a wedged home, a machine with
 * nothing started yet.
 *
 * The verdict is build equality and nothing else: every artifact of one build
 * carries the same manifest, so two artifacts either belong to one build or
 * they may not work together at all. The advertised op lists are still printed
 * when they disagree, as a diagnostic — a daemon that cannot say what it
 * speaks predates the handshake — but no verdict is computed from them.
 *
 * It connects with `probe`, which is what lets it describe a mismatch instead
 * of refusing one: every other command refuses at connect.
 *
 * It also reports the machine around the two of them: the ork home the shim on
 * PATH resolves through (decision `01M1WGV04P`) and the Bun and git ork does
 * not ship. A `home` build that differs from the daemon's is its own finding —
 * the app installed a newer build than the daemon that is still running came
 * from, and the fix is a relaunch.
 */
program
  .command('version')
  .description('build IDs for this CLI and the daemon serving this repo')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const json = !!opts.json;
    const cli = cliIdentity();
    const home = readHome(orkHome());
    const bun = probeBun();
    const git = probeGit();
    // argv[1] before realpath: the symlink on PATH is what the user typed,
    // and the bundle it lands in is what they have to replace.
    const invoked = process.argv[1] ?? '';
    const socketPath = await daemonSocketPath();
    // `probe`: a mismatched daemon is exactly what this command exists to
    // describe, so connecting to one must report rather than refuse.
    const client = socketPath ? await SocketClient.connect(socketPath, { probe: true }) : null;
    const daemon = client?.daemon ?? null;
    await client?.close();
    const known = daemon?.ops;
    const missingOps = known ? ALL_OPS.filter((op) => !known.includes(op)) : [];
    const extraOps = known
      ? known.filter((op) => !(ALL_OPS as readonly string[]).includes(op))
      : [];
    // A pre-handshake daemon cannot say what it speaks, and that silence is
    // itself the finding: it is older than the feature that would have told us.
    const preHandshake = daemon !== null && known === undefined;
    // The verdict, and it is the only one: artifacts of one build work
    // together and artifacts of two do not. The op lists below are reported as
    // diagnostics, never as the test.
    const mismatch = daemon !== null && !client!.matchesBuild();
    const drift = homeVersusDaemon(home.build, daemon?.build ?? null);
    if (json) {
      printJson({
        cli: { build: cli.build, manifest: cli.manifest, invoked, script: cli.script },
        daemon: daemon && {
          build: daemon.build,
          manifest: daemon.manifest,
          script: daemon.script,
          pid: daemon.pid,
          ops: known ?? null,
        },
        home,
        bun,
        git,
        mismatch,
        preHandshake,
        missingOps,
        extraOps,
        drift,
      });
      return;
    }
    const link = invoked && invoked !== cli.script ? `${invoked} -> ${cli.script}` : cli.script;
    process.stdout.write(`cli     ${cli.build}  ${cli.manifest.label}  ${link}\n`);
    if (!daemon) {
      process.stdout.write('daemon  none running for this repo\n');
      writeMachine(home, bun, git);
      return;
    }
    const pid = daemon.pid === null ? '' : `  (pid ${daemon.pid})`;
    const build = daemon.build ?? 'unknown (names no build)';
    const label = daemon.manifest === null ? '' : `${daemon.manifest.label}  `;
    process.stdout.write(`daemon  ${build}  ${label}${daemon.script ?? 'unknown script'}${pid}\n`);
    if (mismatch) {
      process.stdout.write(
        new BuildMismatchError(daemon, { build: cli.build, script: cli.script, manifest: cli.manifest })
          .message + '\n',
      );
    }
    if (preHandshake) {
      process.stdout.write(
        'the daemon does not advertise the ops it speaks — it predates the handshake\n',
      );
    } else if (missingOps.length > 0) {
      process.stdout.write(`note: ops this CLI knows that the daemon does not: ${missingOps.join(', ')}\n`);
    }
    if (extraOps.length > 0) {
      // Not a failure: an older CLI on a newer daemon works for every op it
      // can name. Worth saying, because it means the app moved and this did not.
      process.stdout.write(`note: the daemon speaks ops this CLI does not: ${extraOps.join(', ')}\n`);
    }
    writeMachine(home, bun, git);
    if (drift !== null) process.stdout.write(`${drift}\n`);
  });

/**
 * The three rows under the two build columns: what is installed, and the two
 * prerequisites. Printed even with no daemon up, because "ork is not
 * installed" and "bun is not on this PATH" are the answers someone runs this
 * command to get.
 */
function writeMachine(
  home: ReturnType<typeof readHome>,
  bun: ReturnType<typeof probeBun>,
  git: ReturnType<typeof probeGit>,
): void {
  const installed =
    home.current === null
      ? `${home.path}  (nothing installed — launch the ork app)`
      : `${home.current}${home.manifest === null ? '  (no build manifest)' : ''}`;
  const label = home.manifest === null ? 'unknown' : `${home.manifest.id}  ${home.manifest.label}`;
  process.stdout.write(`home    ${label}  ${installed}\n`);
  process.stdout.write(`bun     ${bun.version ?? 'not bun'}  ${bun.path ?? ''}\n`);
  process.stdout.write(
    git.version === null
      ? 'git     not found — ork needs git on this PATH\n'
      : `git     ${git.version}  ${git.path ?? ''}\n`,
  );
}

/**
 * `ork daemon` — the shared service under this Ork home.
 *
 * Both subcommands go through the native service host, which is what makes
 * them safe to run simultaneously: election is a nonblocking kernel advisory
 * `flock` on one file under the home, so any number of cold starters produce
 * exactly one owner and every loser is told the winner's endpoint and state
 * (specification `01M21RJYQP`, decision 2). Nothing here opens a store, and
 * nothing here can start a second one.
 *
 * The host is found through this CLI's own build manifest, inside the artifact
 * set that manifest identifies, and never on PATH — so the host that elects,
 * the daemon it launches and this CLI are one build by construction.
 */
registerAdminCommands(program);

const daemonCommand = program
  .command('daemon')
  .description('the shared ork service under this ork home');

daemonCommand
  .command('start')
  .description('elect one owner for this ork home and launch the service')
  .option('--repo <path>', 'the repository the service opens (default: this checkout)')
  .option('--json', 'machine-readable output')
  .action(async (opts: { repo?: string; json?: boolean }) => {
    const json = !!opts.json;
    // A migrated checkout is never opened by a local service: that would be a
    // second, stale writer of a graph the service owns.
    let route: Route;
    try {
      // `--graph` names a migrated graph outright, whatever --repo says; otherwise the checkout decides.
      const { graph, repo } = program.opts<{ graph?: string; repo?: string }>();
      route = selectRoute(graph !== undefined ? { graph, store: remoteStore() } : { repo: opts.repo ?? repo, store: remoteStore() });
    } catch (err) {
      fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
    }
    if (route.kind === 'remote') {
      refuseRemote(localRefusal(route, 'daemon start', 'the checkout is associated with a migrated graph, and a local service would be a second writer of it'), json);
    }
    try {
      const report = await startService({ repo: opts.repo ?? process.cwd() });
      const refusal = refusalOf(report);
      if (json) printJson(refusal === null ? report : { ...report, error: refusal });
      else process.stdout.write(renderService(report));
      if (refusal !== null) process.exit(1);
    } catch (err) {
      fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
    }
  });

daemonCommand
  .command('status')
  .description('what the service under this ork home is doing, without starting one')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const json = !!opts.json;
    try {
      const report = await serviceStatus();
      if (json) printJson(report);
      else process.stdout.write(renderService(report));
      // Status reports; it does not refuse. A stopped home is the answer to
      // the question, not a failure to answer it.
    } catch (err) {
      fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
    }
  });

daemonCommand
  .command('stop')
  .description('ask the service to drain the work it accepted, and stop')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const json = !!opts.json;
    try {
      // Progress on the specification's cadence: the first report five seconds
      // in, and one every five seconds after that. It is printed to stderr so
      // that `--json` stays one document on stdout while a human running the
      // plain form still sees the drain moving.
      const report = await stopService({
        onProgress: ({ waitedMs, state, pending }) =>
          process.stderr.write(
            `draining ${Math.round(waitedMs / 1000)}s: ${pending.operations} operation(s), ` +
              `${pending.commits} commit(s) outstanding (${state})\n`,
          ),
      });
      if (json) printJson(report);
      else if (!report.accepted) process.stdout.write(`${report.home}: no service is running\n`);
      else
        process.stdout.write(
          `stopped ${report.home} after ${Math.round(report.waitedMs / 1000)}s ` +
            `(intentional stop #${report.stop?.sequence ?? '?'})\n`,
        );
    } catch (err) {
      fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
    }
  });

/**
 * Its own verb, not `stop --force`.
 *
 * The specification calls force-stop "a separately named operator action", and
 * a name is what keeps it separate: a flag one character away from the ordinary
 * stop is a flag somebody eventually types by accident, and this one ends
 * accepted work with its outcome unknown. It also goes somewhere else entirely
 * — the native host, no RPC — so making the two read as one command with an
 * option would misdescribe what happens.
 */
daemonCommand
  .command('force-stop')
  .description('end the service without asking it: records the marker, verifies the process, signals it')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const json = !!opts.json;
    try {
      const report = await forceStopService();
      if (json) printJson({ ...report, report: undefined, host: report.report });
      else process.stdout.write(renderService(report.report));
      if (!report.stopped) process.exit(1);
    } catch (err) {
      fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
    }
  });

/**
 * The credentials mode: one JSON line naming the UI's loopback endpoint, then
 * exit.
 *
 * This is the exchange the native chassis uses to find the window's endpoint
 * (specification `01M21RJYQP`, decision 2). The chassis never opens
 * `daemon.sock` itself — the runtime can address a socket path past the
 * platform's `sun_path` field and Rust's own connect cannot, and a second
 * implementation of the wire protocol in another language is a second thing to
 * keep in step — so it spawns this, on Bun, out of its own artifact set, and
 * reads one line.
 *
 * The output shape is the supervised daemon's hello, deliberately: `ui` is the
 * same `{port, token}` object the chassis already parses off that line, so the
 * two ways it can learn an endpoint produce one shape. The token is a
 * credential and this is the only place it is ever printed — it is not logged,
 * not echoed on failure, and not put in any URL.
 *
 * It starts the service if none is running, because a chassis asking for the
 * endpoint is a user opening the window and there is only one way to start a
 * service.
 */
program
  .command('ui-credentials')
  .description("the running service's loopback endpoint for the desktop chassis, as one JSON line")
  .action(async () => {
    let client: SocketClient | null = null;
    try {
      const route = orkRoute();
      if (route.kind === 'remote') {
        throw localRefusal(route, 'ui-credentials', 'it starts the local service, which never opens a migrated checkout');
      }
      client = await connectHomeService(orkCheckout());
      await client.openSession();
      const credentials = await client.uiCredentials();
      process.stdout.write(
        JSON.stringify({
          ork: 'ui-credentials',
          ui: { port: credentials.port, token: credentials.token },
          build: credentials.build,
          home: credentials.home,
          socket: client.socketPath,
        }) + '\n',
      );
    } catch (err) {
      // The same one-line contract on the way out, so a caller parsing stdout
      // has exactly one thing to parse whatever happened.
      process.stdout.write(
        JSON.stringify({
          ork: 'ui-credentials',
          build: cliIdentity().build,
          error: {
            code: (err as { code?: string }).code ?? 'ORK_ERROR',
            message: (err as Error).message,
          },
        }) + '\n',
      );
      process.exitCode = 1;
    } finally {
      await client?.close().catch(() => {});
    }
  });

program
  .command('info')
  .description('where the data lives and what the taxonomy is')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const route = routeOrFail(!!opts.json);
    if (route.kind === 'remote') {
      try {
        return await remoteInfo(openRemote(route), { json: !!opts.json });
      } catch (err) {
        failRemote(err, !!opts.json);
      }
    }
    return withClient(!!opts.json, async ({ client, json }) => {
      const info = await client.info();
      if (json) printJson(info);
      else {
        process.stdout.write(`branch:  ${info.branch}\n`);
        process.stdout.write(`data:    ${info.dataDir}\n`);
        process.stdout.write(`edges:   ${info.config.edgeTypes.join(', ')}\n`);
        // Statuses are per type now, so the flat list a reader used to get from
        // `types:` would be a lie. This is where `ork status` sends someone who
        // named a status their node's type does not declare, so it prints the
        // legal set for every type rather than making them go and read config.
        const types = Object.keys(info.config.types);
        const width = Math.max(...types.map((name) => name.length));
        process.stdout.write('types:\n');
        for (const name of types) {
          const statuses = statusNames(name, info.config).join(' | ');
          process.stdout.write(`  ${name.padEnd(width)}  ${statuses}\n`);
        }
      }
    });
  });

// ── reading ───────────────────────────────────────────────────────────

program
  .command('ls [ref]')
  .description('list children of a node (roots when omitted)')
  .option('--tree', 'recurse into the subtree')
  .option('--all', 'include archived and hidden-by-default nodes')
  .option('--archived', 'only archived nodes')
  .option('--hidden', 'include hidden-by-default types (config hiddenByDefault, e.g. sessions)')
  .option('--type <type>', 'filter by node type (naming a hidden type reveals it)')
  .option('--status <status>', 'filter by status name (per type; see ork info)')
  .option('--category <category>', `filter by status category (${STATUS_CATEGORIES.join('|')})`)
  .option('--since <when>', 'only nodes touched since — <n>d (7d, 30d, 90d) or YYYY-MM-DD')
  .option('--json', 'machine-readable output')
  .action(async (ref: string | undefined, opts: Record<string, unknown>) => {
    validated(!!opts.json, () => checkFilters(opts as Filters));
    const route = routeOrFail(!!opts.json);
    if (route.kind === 'remote') {
      return withRemote(route, !!opts.json, (session) => remoteList(session, ref, opts as Filters & { tree?: boolean }, !!opts.json));
    }
    // The listing is the RemoteContract `list` query answered by the shared
    // adapter over this client's snapshot — see `listing.ts`. What default
    // visibility hides, how a named root anchors the walk, and how the hidden
    // count is attributed are the adapter's, so a server answering `list`
    // and this command cannot disagree.
    return withClient(!!opts.json, async ({ client, json }) =>
      runList(client, ref, opts as Filters & { tree?: boolean }, json),
    );
  });

program
  .command('show <ref>')
  .description('print one node')
  .option('--body', 'include the markdown body')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { body?: boolean; json?: boolean }) => {
    const route = routeOrFail(!!opts.json);
    if (route.kind === 'remote') {
      try {
        return await remoteShow(openRemote(route), ref, { body: opts.body, json: !!opts.json });
      } catch (err) {
        failRemote(err, !!opts.json);
      }
    }
    return withClient(!!opts.json, async ({ client, json }) => {
      const node = await client.resolve(ref);
      if (json) {
        printJson(nodeJson(node, true));
        return;
      }
      process.stdout.write(`${nodeLine(node)}\n`);
      process.stdout.write(`  id:     ${node.fm.id}\n`);
      process.stdout.write(`  file:   ${node.file}\n`);
      if (node.fm.parent) process.stdout.write(`  parent: ${node.fm.parent}\n`);
      for (const edge of node.fm.edges ?? []) {
        process.stdout.write(`  edge:   -${edge.type}→ ${edge.to}\n`);
      }
      for (const [key, value] of Object.entries(node.fm.bindings ?? {})) {
        process.stdout.write(`  bind:   ${key} = ${value}\n`);
      }
      for (const [key, value] of Object.entries(node.fm.meta ?? {})) {
        process.stdout.write(`  meta:   ${key} = ${JSON.stringify(value)}\n`);
      }
      if (opts.body && node.body) process.stdout.write(`\n${node.body}\n`);
    });
  });

/**
 * The one command that writes nothing and prints nothing: it drives the app.
 *
 * `show` prints a node to stdout, for the agent. This points the *person* at
 * one — the agent already holds the ref, and until now the only way to say
 * "look at this" was to read the title out and let them find it themselves.
 *
 * Two failures, both loud, because a zoom that quietly went nowhere is worse
 * than no zoom at all: an unknown ref is `ORK_NOT_FOUND` exactly as `ork show`
 * would report it, and a repo with no window open is `ORK_NO_UI`. Success is
 * the frame reaching N windows — not N windows moving. A locked camera refuses
 * a zoom asked for by name (that is what the lock is for) and the CLI cannot
 * see that from out here.
 *
 * `--new-tab` is the answer to the one no-op the plain command cannot report:
 * a node the reader's filter is hiding has no card to frame, so the camera
 * holds and the zoom lands nowhere. The flag opens a tab of its own on the
 * node's neighbourhood instead, which is a view that cannot be filtered out
 * from under it (decision `01m12qxf1r` §6, amending `01m11eymwk`'s "never
 * spawns" for this flag alone). It is opt-in because the default must stay
 * polite: an agent may point at the canvas somebody is reading, not add
 * windows to it uninvited.
 *
 * The flag rides the same op and is not interpreted here. Where the tab is
 * rooted and how near "near" is are the webview's rulings, and a CLI that
 * spelled them out would be a second copy of them.
 */
program
  .command('zoom <ref>')
  .description('frame and select a node in the open ork window')
  .option('--new-tab', "open a new tab on the node's neighbourhood instead of using the one on screen")
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { newTab?: boolean; json?: boolean }) => {
    const route = routeOrFail(!!opts.json);
    if (route.kind === 'remote') {
      // Local desktop navigation by owner-only IPC to this home's window; the
      // daemon is never its stand-in, and the service only resolves the ref.
      try {
        return await remoteZoom(openRemote(route), ref, { newTab: !!opts.newTab, json: !!opts.json, home: orkHome() });
      } catch (err) {
        if (err instanceof OrkError) refuseLocal(err, !!opts.json);
        failRemote(err, !!opts.json);
      }
    }
    return withClient(!!opts.json, async ({ client, json }) => {
      // Resolved first, so a typo is a typo whether or not the app is running.
      const node = await client.resolve(ref);
      // Every client is a socket client now, so this is a type assertion
      // rather than a branch a user can reach — kept because `send` is not an
      // `OrkClient` method and the compiler has to know which one this is.
      if (!(client instanceof SocketClient)) {
        fail('no ork daemon is running for this repo — open the app first', json, 'ORK_NO_UI');
      }
      const newTab = !!opts.newTab;
      const response = await client.send('zoom', [node.fm.id, newTab]);
      // `ORK_NO_UI` — nobody is watching, and nothing was launched.
      // `ORK_UNKNOWN_DELIVERY` — the window was sent this and did not answer;
      // `fail` reads the code and exits 3, because the move may have happened.
      if (!response.ok) fail(response.error.message, json, response.error.code);
      const { navigation, outcome, reason } = response.result as ZoomResult;
      const where = newTab ? ' in a new tab' : '';
      // The window's own three answers, and only the first is a success. A
      // refusal reported as a zoom would be the CLI claiming a move nobody
      // made — which is the whole reason the result replaced a delivery count.
      // The failures are answered BEFORE anything is printed, so `--json`
      // produces one document rather than a success followed by an error.
      if (outcome === 'refused') {
        fail(
          `the ork window would not navigate to ${shortId(node.fm.id)}: ` +
            `${reason ?? 'it did not say why'}`,
          json,
          ORK_NAV_REFUSED,
        );
      }
      if (outcome === 'invalid') {
        fail(
          `the ork window reached that repository and its graph does not hold ` +
            `${shortId(node.fm.id)}: ${reason ?? 'the node is not there'}`,
          json,
          ORK_NAV_TARGET_INVALID,
        );
      }
      if (json) printJson({ id: node.fm.id, newTab, navigation, outcome, reason });
      else process.stdout.write(`zoomed ${shortId(node.fm.id)}${where} — ${node.fm.title}\n`);
    });
  });

/**
 * The tether surface — a worker session declaring the node it is working on.
 *
 * A tether is daemon state, machine-local by design (the ork daemon persists
 * it beside its socket, never in node files), so no direct-client path exists
 * on purpose — a CLI that wrote its own tether file would be a second writer
 * of session state nobody reconciles.
 *
 * `ORK_NO_DAEMON` is now unreachable from here, and that is the change rather
 * than a gap: since the CLI goes through the elected home service
 * (`01M21W82GR`) there is no non-socket client to fall back to, so a command
 * either reaches a service or fails saying why it could not —
 * `ORK_SERVICE_STARTING`, `ORK_SERVICE_HOST`, `ORK_SOCKET_OVERRIDE_STALE`. The
 * guard below stays as the type assertion it also is; the skill's rule for all
 * of these is the same one ("log it and proceed untethered").
 *
 * The session is named by `$ATC_SESSION_ID` (atc injects it at spawn) or by
 * `--session` from an orchestrator; the daemon resolves it to the durable
 * agent session UUID, polling atc while a known session's hook has not
 * reported in. The error codes are a contract the ork-implement skill
 * branches on: ORK_NO_ATC, ORK_NO_ATC_SESSION, ORK_ATC_TIMEOUT, ORK_TETHERED
 * — "this session already holds another node; --retether if you mean it" —
 * and ORK_TETHER_HELD, which `--retether` does not fix: the target node is
 * another session's until that session lets it go, and the refusal leaves
 * both bindings exactly as they were.
 *
 * The daemon's resolution polling runs up to 15s; the CLI's 30s default op
 * timeout sits comfortably above that deadline, so the daemon's verdict —
 * not a transport hangup — is always the answer the caller sees.
 */
function requireDaemon(client: OrkClient, json: boolean): asserts client is SocketClient {
  if (!(client instanceof SocketClient)) {
    fail(
      'no ork daemon is running for this repo — a tether is daemon state; open the app or start the daemon first',
      json,
      'ORK_NO_DAEMON',
    );
  }
}

/**
 * The observation commands: daemon tethers locally, and for a migrated graph
 * unsupported with liveness unknown — v1 has no tether, presence or Follow,
 * and an invented "untethered" would be a fabricated liveness answer.
 */
function observationOrLocal(command: string, json: boolean, run: (ctx: Ctx) => Promise<void>): Promise<void> {
  const route = routeOrFail(json);
  if (route.kind === 'remote') refuseRemote(deferredObservation(route, command), json);
  return withClient(json, run);
}

program
  .command('tether <ref>')
  .description('tether the calling atc session to a node — its work, declared')
  .option('--session <atc-id>', 'tether on behalf of another atc session (orchestrator fallback)')
  .option('--retether', 'move an existing tether to this node')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { session?: string; retether?: boolean; json?: boolean }) =>
    observationOrLocal('tether', !!opts.json, async ({ client, json }) => {
      // Resolved first, so a typo is a typo whether or not a daemon is up.
      const node = await client.resolve(ref);
      requireDaemon(client, json);
      // Empty counts as absent: an emptied-out inherited variable names nothing.
      const sessionId = opts.session ?? (process.env.ATC_SESSION_ID || undefined);
      if (!sessionId) {
        fail(
          'no atc session to tether — $ATC_SESSION_ID is not set and --session was not given',
          json,
          'ORK_NO_ATC_SESSION',
        );
      }
      const response = await client.send('tether', [node.fm.id, sessionId, !!opts.retether]);
      if (!response.ok) fail(response.error.message, json, response.error.code);
      const result = response.result as TetherResult;
      if (json) printJson({ ...result, title: node.fm.title });
      else {
        const verb = result.noop ? 'already tethered to' : result.moved ? 'retethered to' : 'tethered';
        process.stdout.write(`${verb} ${shortId(node.fm.id)} — ${node.fm.title}\n`);
      }
    }),
  );

program
  .command('untether <ref>')
  .description("clear a node's tether, whoever holds it — the close-out step")
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { json?: boolean }) =>
    observationOrLocal('untether', !!opts.json, async ({ client, json }) => {
      const node = await client.resolve(ref);
      requireDaemon(client, json);
      const response = await client.send('untether', [node.fm.id]);
      if (!response.ok) fail(response.error.message, json, response.error.code);
      const result = response.result as UntetherResult;
      if (json) printJson({ ...result, title: node.fm.title });
      else if (result.cleared > 0) {
        process.stdout.write(`untethered ${shortId(node.fm.id)} — ${node.fm.title}\n`);
      } else {
        // Idempotent by design: a close-out step must be safe to run twice.
        process.stdout.write(`no tether on ${shortId(node.fm.id)} — ${node.fm.title}\n`);
      }
    }),
  );

program
  .command('tethers')
  .description('list live tethers — which atc session works on which node')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) =>
    observationOrLocal('tethers', !!opts.json, async ({ client, json }) => {
      requireDaemon(client, json);
      const response = await client.send('tethers', []);
      if (!response.ok) fail(response.error.message, json, response.error.code);
      const result = response.result as TethersResult;
      // Titles are joined here, not in the daemon: the CLI already owns how a
      // node is named to a human, and a tether to a vanished node still lists
      // under its bare id rather than erroring the whole table.
      // The listing spans every repository this home knows, and a title can
      // only be resolved out of the graph the node is actually in: this
      // client holds one repository's handle, so it names its own rows and
      // leaves the rest under their bare id and their repository's name. A
      // node ID resolved against the wrong clone would be worse than no title
      // — it would be a confident one for a different node.
      const mine = client.repo?.registration.id ?? null;
      const rows = await Promise.all(
        result.tethers.map(async (entry) => {
          let title: string | null = null;
          if (entry.registration === mine) {
            try {
              title = (await client.resolve(entry.node)).fm.title;
            } catch {
              /* archived or gone: the id alone names it */
            }
          }
          return { ...entry, title };
        }),
      );
      if (json) {
        printJson({ atc: result.atc, count: rows.length, tethers: rows });
        return;
      }
      if (result.atc !== 'connected') {
        process.stderr.write(`ork: atc is not connected (${result.atc}) — tethers are unverified\n`);
      }
      if (rows.length === 0) {
        process.stdout.write('(no tethers)\n');
        return;
      }
      for (const row of rows) {
        const state = row.unusable !== null ? 'unusable' : row.verified ? (row.state ?? 'unknown') : 'unverified';
        const name = row.title ?? row.node;
        const tail = row.verified && row.lastMsg ? `  ${row.lastMsg}` : '';
        // The repository is named on every row, not only the foreign ones: a
        // reader scanning a fleet across two clones needs to see which is
        // which without counting which lines lack a column.
        process.stdout.write(
          `${shortId(row.node)}  ${state.padEnd(10)}  ${row.repo}  ${name}${tail}\n`,
        );
      }
    }),
  );

program
  .command('log <ref>')
  .description('git history of a node (the audit log is git itself)')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteLog(session, ref, !!opts.json), async ({ client, json }) => {
      const node = await client.resolve(ref);
      const history = await client.nodeHistory(node.fm.id);
      if (json) {
        printJson({ id: node.fm.id, commits: parseNodeHistory(history) });
        return;
      }
      if (history) process.stdout.write(history + '\n');
    }),
  );

program
  .command('search <query>')
  .description('substring search over titles, bodies and ids')
  .option('--all', 'include archived nodes')
  .option('--archived', 'only archived nodes')
  .option('--type <type>', 'filter by node type')
  .option('--status <status>', 'filter by status name (per type; see ork info)')
  .option('--category <category>', `filter by status category (${STATUS_CATEGORIES.join('|')})`)
  .option('--since <when>', 'only nodes touched since — <n>d (7d, 30d, 90d) or YYYY-MM-DD')
  .option('--json', 'machine-readable output')
  .action(async (query: string, opts: Filters & { json?: boolean }) => {
    validated(!!opts.json, () => checkFilters(opts));
    return remoteOr(!!opts.json, (session) => remoteSearch(session, query, opts, !!opts.json), async ({ client, json }) => {
      if (query.trim() === '') throw new Error('search needs a non-empty query');
      const snapshot = await client.snapshot();
      // The RemoteContract `search` query, answered by the shared adapter. It
      // has no hidden-type gate: an explicit query is not a default listing —
      // someone searching for the word a session record holds asked for that
      // record, and a search that could not find it would be a search people
      // stop using. (Archived keeps its own flags here: that axis predates
      // this one and filters matches, not questions.) Backlinks answer
      // everything for the same reason, and `ork show <ref>` always resolves.
      const hits = evaluateSearch(snapshot, searchQueryFromFlags(query, opts));
      if (json) {
        printJson(searchResult(query, hits));
        return;
      }
      if (hits.length === 0) {
        process.stdout.write('(no matches)\n');
        return;
      }
      for (const hit of hits) {
        process.stdout.write(`${nodeLine(hit.node)}\n`);
        if (hit.excerpt) process.stdout.write(`    ${hit.excerpt}\n`);
      }
    });
  });

program
  .command('backlinks <ref>')
  .description('nodes whose edges point at this one — the inverse frontmatter cannot express')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteBacklinks(session, ref, !!opts.json), async ({ client, json }) => {
      const node = await client.resolve(ref);
      const snapshot = await client.snapshot();
      const links = backlinksOf(snapshot, node.fm.id);
      if (json) {
        printJson(backlinksResult(node.fm.id, links));
        return;
      }
      if (links.length === 0) {
        process.stdout.write('(none)\n');
        return;
      }
      for (const link of links) {
        process.stdout.write(`←${link.edgeType.padEnd(11)} ${nodeLine(link.node)}\n`);
      }
    }),
  );

program
  .command('frontier <ref>')
  .description(
    'takeable children of a map: an actionable type at a todo status, unblocked, unclaimed, not archived',
  )
  .option('--tree', 'the whole subtree under the map, not just direct children')
  .option('--blocked', 'the complement: children still in play that are blocked, and by what')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { tree?: boolean; blocked?: boolean; json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteFrontier(session, ref, opts, !!opts.json), async ({ client, json }) => {
      const map = await client.resolve(ref);
      // Takeability is a function of the node AND the config that declares
      // which types are actionable and what each status means, so the frontier
      // reads both rather than assuming a vocabulary.
      const [info, snapshot] = await Promise.all([client.info(), client.snapshot()]);
      const entries = frontierOf(snapshot, map.fm.id, info.config, {
        tree: opts.tree,
        blocked: opts.blocked,
      });
      // One walk, two renderings: a script reading --json sees the set the
      // terminal printed, down to the order.
      if (json) {
        printJson(frontierResult(map.fm.id, opts.blocked ? 'blocked' : 'frontier', entries));
        return;
      }
      if (entries.length === 0) {
        process.stdout.write('(none)\n');
        return;
      }
      for (const entry of entries) {
        process.stdout.write(`${nodeLine(entry.node)}\n`);
        for (const blocker of entry.blockers) {
          process.stdout.write(`    blocked by ${shortId(blocker.fm.id)}  ${blocker.fm.title}\n`);
        }
      }
    }),
  );

program
  .command('prompt <name>')
  .description('print a template from the data branch (wayfinder-map.md, close.md, feature.md …)')
  .option('--json', 'machine-readable output')
  .action(async (name: string, opts: { json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remotePrompt(session, name, !!opts.json), async ({ client, json }) => {
      // Templates are seeded once, by `init`. A repo initialized before a
      // template existed has no branch copy of it, and the template being
      // unreachable in every existing repo would make shipping a new one
      // pointless — so the seed default stands in, announced on stderr and
      // never on stdout. The branch copy still wins wherever there is one.
      let body: string;
      let source: 'graph' | 'defaults' = 'graph';
      try {
        body = await client.readPrompt(name);
      } catch (err) {
        const seed = DEFAULT_PROMPTS[name];
        if (seed === undefined) throw err;
        body = seed;
        source = 'defaults';
        process.stderr.write(`note: '${name}' is not on the data branch — built-in default\n`);
      }
      if (json) printJson({ name, source, body });
      else process.stdout.write(body + (body.endsWith('\n') ? '' : '\n'));
    }),
  );

program
  .command('export')
  .description('the whole graph as one JSON document — agent context in one shot')
  .option('--json', 'machine-readable output (export is JSON either way)')
  .action(async () =>
    // Export IS the JSON contract, so failures report as JSON regardless.
    remoteOr(true, (session) => remoteExport(session), async ({ client }) => {
      const [info, snapshot] = await Promise.all([client.info(), client.snapshot()]);
      printJson({
        format: EXPORT_FORMAT,
        branch: info.branch,
        repoRoot: info.repoRoot,
        dataDir: info.dataDir,
        config: info.config,
        nodes: snapshot.nodes.map((node) => nodeJson(node, true)),
        problems: snapshot.problems,
      });
    }),
  );

// ── writing ───────────────────────────────────────────────────────────

program
  .command('create <type> <title>')
  .description('create a node')
  .option('--parent <ref>', 'parent node')
  .option('--status <status>', "initial status (default: the type's first declared name)")
  .option('--body <text>', 'body text')
  .option('--body-stdin', 'read body from stdin')
  .option('--body-file <path>', 'read body from a file')
  .option('--edge <type:target>', 'typed edge, repeatable', (v: string, acc: string[]) => [...acc, v], [])
  .option('--meta <k=v>', 'meta entry, repeatable', (v: string, acc: string[]) => [...acc, v], [])
  .option('--pr <number>', 'bindings.pr')
  .option('--branch <name>', 'bindings.branch')
  .option('--operation-id <id>', 'migrated graphs: the durable operation ID to send under (default: a new random UUID)')
  .option('--json', 'machine-readable output')
  .action(async (type: string, title: string, opts: Record<string, any>) => {
    // Same gate as `bind`, and for the same reason: no transport ever sees a
    // --pr that is not a PR number.
    const pr = validated(!!opts.json, () => (opts.pr === undefined ? null : parsePr(opts.pr)));
    const route = routeOrFail(!!opts.json);
    if (route.kind === 'remote') {
      try {
        const edges = (opts.edge as string[]).map((spec) => {
          const colon = spec.indexOf(':');
          if (colon === -1) throw new OrkError(`--edge expects type:target, got '${spec}'`, 'ORK_VALIDATION');
          return { type: spec.slice(0, colon), ref: spec.slice(colon + 1) };
        });
        const bindings: Record<string, number | string> = {};
        if (pr !== null) bindings.pr = pr;
        if (opts.branch) bindings.branch = opts.branch;
        const body = await bodyFromFlags({ stdin: opts.bodyStdin, file: opts.bodyFile, body: opts.body });
        return await remoteCreate(
          openRemote(route),
          {
            type,
            title,
            edges,
            ...(body !== undefined ? { body } : {}),
            ...(opts.status ? { status: opts.status as string } : {}),
            ...(opts.parent ? { parentRef: opts.parent as string } : {}),
            ...(Object.keys(bindings).length ? { bindings } : {}),
            ...(opts.meta.length ? { meta: parseMeta(opts.meta) } : {}),
          },
          { json: !!opts.json, ...(opts.operationId ? { operationId: opts.operationId as string } : {}) },
        );
      } catch (err) {
        failRemote(err, !!opts.json);
      }
    }
    if (opts.operationId !== undefined) {
      fail('--operation-id applies to migrated graphs only', !!opts.json, 'ORK_VALIDATION');
    }
    return withClient(!!opts.json, async ({ client, json }) => {
      const body = await bodyFromFlags({
        stdin: opts.bodyStdin,
        file: opts.bodyFile,
        body: opts.body,
      });
      const edges = [];
      for (const spec of opts.edge as string[]) {
        const colon = spec.indexOf(':');
        if (colon === -1) throw new Error(`--edge expects type:target, got '${spec}'`);
        const target = await client.resolve(spec.slice(colon + 1));
        edges.push({ type: spec.slice(0, colon), to: target.fm.id });
      }
      const bindings: Record<string, number | string> = {};
      if (pr !== null) bindings.pr = pr;
      if (opts.branch) bindings.branch = opts.branch;
      const node = await client.create({
        type,
        title,
        ...(body !== undefined ? { body } : {}),
        ...(opts.status ? { status: opts.status as NodeStatus } : {}),
        ...(opts.parent ? { parent: (await client.resolve(opts.parent)).fm.id } : {}),
        ...(edges.length ? { edges } : {}),
        ...(Object.keys(bindings).length ? { bindings } : {}),
        ...(opts.meta.length ? { meta: parseMeta(opts.meta) } : {}),
      });
      if (json) printJson(nodeJson(node));
      else process.stdout.write(`${node.fm.id}  ${node.file}\n`);
    });
  });

const simpleMutations: [string, 'status' | 'retitle' | 'retype', string, (client: OrkClient, id: string, arg: string) => Promise<unknown>][] = [
  ['status <ref> <status>', 'status', "set status (the node type's own names — `ork info` lists them)", (c, id, s) => c.setStatus(id, s as NodeStatus)],
  ['retitle <ref> <title>', 'retitle', 'set the title (frontmatter is authoritative; slug never changes)', (c, id, t) => c.setTitle(id, t)],
  ['retype <ref> <type>', 'retype', 'retype a node (validated against the target type)', (c, id, t) => c.retype(id, t)],
];

for (const [signature, verb, description, run] of simpleMutations) {
  program
    .command(signature)
    .description(description)
    .option('--json', 'machine-readable output')
    .action(async (ref: string, arg: string, opts: { json?: boolean }) =>
      remoteOr(!!opts.json, (session) => remoteFieldWrite(session, verb, ref, arg, !!opts.json), async ({ client, json }) => {
        const node = await client.resolve(ref);
        const updated = (await run(client, node.fm.id, arg)) as Awaited<ReturnType<OrkClient['resolve']>>;
        if (json) printJson(nodeJson(updated));
        else process.stdout.write(`${nodeLine(updated)}\n`);
      }),
    );
}

program
  .command('parent <ref> [newParent]')
  .description('reparent a node; --root moves it to the top level')
  .option('--root', 'make the node a root')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, newParent: string | undefined, opts: { root?: boolean; json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteParent(session, ref, newParent, !!opts.root, !!opts.json), async ({ client, json }) => {
      const node = await client.resolve(ref);
      if (!opts.root && !newParent) throw new Error('pass a new parent ref or --root');
      const parent = opts.root ? null : (await client.resolve(newParent!)).fm.id;
      const updated = await client.setParent(node.fm.id, parent);
      if (json) printJson(nodeJson(updated));
      else process.stdout.write(`${nodeLine(updated)}\n`);
    }),
  );

const edge = program.command('edge').description('typed edges between nodes');
for (const [verb, method] of [
  ['add', 'addEdge'],
  ['rm', 'removeEdge'],
] as const) {
  edge
    .command(`${verb} <ref> <type> <target>`)
    .description(`${verb === 'add' ? 'add' : 'remove'} an edge (relates|implements|supersedes|blocks)`)
    .option('--json', 'machine-readable output')
    .action(async (ref: string, type: string, target: string, opts: { json?: boolean }) =>
      remoteOr(!!opts.json, (session) => remoteEdge(session, verb, ref, type, target, !!opts.json), async ({ client, json }) => {
        const from = await client.resolve(ref);
        const to = await client.resolve(target);
        const updated = await client[method](from.fm.id, { type, to: to.fm.id });
        if (json) printJson(nodeJson(updated));
        else process.stdout.write(`${nodeLine(updated)}\n`);
      }),
    );
}

program
  .command('bind <ref>')
  .description('set repo-truth bindings (pr, branch); value "none" clears')
  .option('--pr <number>', 'PR number or none')
  .option('--branch <name>', 'branch name or none')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { pr?: string; branch?: string; json?: boolean }) => {
    const patch = validated(!!opts.json, () => {
      const built: Record<string, number | string | null> = {};
      if (opts.pr !== undefined) built.pr = parsePr(opts.pr);
      if (opts.branch !== undefined) built.branch = opts.branch === 'none' ? null : opts.branch;
      if (Object.keys(built).length === 0) throw new Error('pass --pr and/or --branch');
      return built;
    });
    return remoteOr(!!opts.json, (session) => remoteBind(session, ref, patch, !!opts.json), async ({ client, json }) => {
      const node = await client.resolve(ref);
      const updated = await client.setBindings(node.fm.id, patch);
      if (json) printJson(nodeJson(updated));
      else process.stdout.write(`${nodeLine(updated)}\n`);
    });
  });

program
  .command('meta <ref> <pairs...>')
  .description('set meta entries (k=v; empty value deletes the key)')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, pairs: string[], opts: { json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteMeta(session, ref, parseMeta(pairs), !!opts.json), async ({ client, json }) => {
      const node = await client.resolve(ref);
      const updated = await client.setMeta(node.fm.id, parseMeta(pairs));
      if (json) printJson(nodeJson(updated));
      else process.stdout.write(`${nodeLine(updated)}\n`);
    }),
  );

// ── claims ────────────────────────────────────────────────────────────
//
// `ork claim` and `ork release` are the whole of claim ownership. `ork meta`
// refuses `claimed` and `claimToken` now, so there is no second way in and no
// idiom left to teach (specification `01M21RJYQP`, decision 5).

program
  .command('claim <ref>')
  .description('claim a node with --owner, or read the claim that is on it')
  .option('--owner <label>', 'take the claim under this owner label')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { owner?: string; json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteClaim(session, ref, opts.owner, !!opts.json), async ({ client, json }) => {
      const node = await client.resolve(ref);
      // No owner is inspection, not a claim with a missing argument: it is the
      // recovery path after an acquisition whose response was lost, and the
      // one thing that must never be the recovery is asking again.
      if (opts.owner === undefined) {
        const read = await client.claimInfo(node.fm.id);
        if (json) {
          printJson({
            id: read.node.fm.id,
            claimed: read.owner !== null,
            owner: read.owner,
            token: read.token,
            node: nodeJson(read.node),
          });
          return;
        }
        process.stdout.write(`${nodeLine(read.node)}\n`);
        if (read.owner === null) process.stdout.write('unclaimed\n');
        else {
          process.stdout.write(`claimed by ${read.owner}\n`);
          process.stdout.write(`node    ${read.node.fm.id}\n`);
          process.stdout.write(
            read.token === null
              ? 'token   none — a claim from before tokens; `ork release <ref> --force` is its only exit\n'
              : `token   ${read.token}\n`,
          );
        }
        return;
      }
      let held;
      try {
        held = await client.claim(node.fm.id, opts.owner);
      } catch (err) {
        const code = (err as { code?: string }).code ?? 'ORK_ERROR';
        // A conflict carries the current owner. In prose it is in the message
        // the store wrote; for a script it is a field, read back through the
        // inspection this failure is telling the caller to use anyway.
        if (code === 'ORK_CLAIM_CONFLICT' && json) {
          const theirs = await client.claimInfo(node.fm.id).catch(() => null);
          printJson({
            error: { code, message: (err as Error).message },
            id: node.fm.id,
            owner: theirs?.owner ?? null,
          });
          process.exit(1);
        }
        throw err;
      }
      if (json) {
        printJson({
          id: held.node.fm.id,
          claimed: true,
          owner: held.owner,
          token: held.token,
          node: nodeJson(held.node),
        });
        return;
      }
      process.stdout.write(`${nodeLine(held.node)}\n`);
      process.stdout.write(`claimed by ${held.owner}\n`);
      process.stdout.write(`node    ${held.node.fm.id}\n`);
      process.stdout.write(`token   ${held.token}\n`);
    }),
  );

program
  .command('release <ref>')
  .description('give a claim back with --token, or break it with --force')
  .option('--token <token>', 'the token acquisition returned')
  .option('--force', 'break the claim without its token')
  .option('--json', 'machine-readable output')
  .action(async (ref: string, opts: { token?: string; force?: boolean; json?: boolean }) => {
    const json = !!opts.json;
    // The two are separate operations and naming both is a mistake worth
    // refusing: a force that also carried a token would look like the token
    // had been checked.
    if (opts.force === true && opts.token !== undefined) {
      fail('--force breaks a claim without checking its token; do not pass --token with it', json, 'ORK_VALIDATION');
    }
    if (opts.force !== true && opts.token === undefined) {
      fail(
        'release needs the claim token: `ork release <ref> --token <token>` (read it with ' +
          '`ork claim <ref> --json`), or break the claim deliberately with --force',
        json,
        'ORK_VALIDATION',
      );
    }
    return remoteOr(json, (session) => remoteRelease(session, ref, opts, json), async ({ client, json }) => {
      const node = await client.resolve(ref);
      const given =
        opts.force === true
          ? await client.forceRelease(node.fm.id)
          : await client.release(node.fm.id, opts.token as string);
      if (json) {
        printJson({
          id: given.node.fm.id,
          released: true,
          owner: given.owner,
          forced: given.forced,
          node: nodeJson(given.node),
        });
        return;
      }
      process.stdout.write(`${nodeLine(given.node)}\n`);
      process.stdout.write(
        given.owner === null
          ? 'nothing was claimed\n'
          : `released ${given.owner}'s claim${given.forced ? ' (forced — its token was not checked)' : ''}\n`,
      );
    });
  });

/**
 * Read a body, or replace the body you read (`01M21W85DD`).
 *
 * The replacement half is conditional and there is no unconditional form:
 * `--expect-body-version` names the version the new text was written against,
 * and a replacement without it is refused with `ORK_PRECONDITION_REQUIRED`.
 *
 * This command deliberately does **not** read the current version for you when
 * one is missing. It could — it has the node in hand, one line above — and
 * that is exactly the failure the precondition exists to prevent: a save that
 * fetches its own precondition is an unconditional overwrite of whatever the
 * competing editor wrote in the meantime. So the version has to come from a
 * read the *caller* made, which is what makes it evidence of anything.
 *
 * `--json` answers with `body` and `bodyVersion` together, in one read, which
 * is the safe way to prepare an edit: two reads — the version, then the text —
 * can straddle somebody else's commit.
 */
program
  .command('body <ref>')
  .description('print the body, or replace it with --stdin / --file / --text')
  .option('--stdin', 'read new body from stdin')
  .option('--file <path>', 'read new body from a file')
  .option('--text <text>', 'new body text')
  .option(
    '--expect-body-version <version>',
    'the bodyVersion this replacement was written against (required to replace)',
  )
  .option('--operation-id <id>', 'migrated graphs: the durable operation ID to send under (default: a new random UUID)')
  .option('--json', 'machine-readable output')
  .action(async (
    ref: string,
    opts: {
      stdin?: boolean;
      file?: string;
      text?: string;
      expectBodyVersion?: string;
      operationId?: string;
      json?: boolean;
    },
  ) => {
    const route = routeOrFail(!!opts.json);
    if (route.kind === 'remote') {
      try {
        const body = await bodyFromFlags({ stdin: opts.stdin, file: opts.file, body: opts.text });
        // Online it is the remote body path; unreachable before anything is
        // sent, a replacement with a recorded base becomes a local draft.
        return await remoteBodyWithDrafts(route, ref, body, {
          json: !!opts.json,
          ...(opts.expectBodyVersion === undefined ? {} : { expectBodyVersion: opts.expectBodyVersion }),
          ...(opts.operationId === undefined ? {} : { operationId: opts.operationId }),
        });
      } catch (err) {
        failRemote(err, !!opts.json);
      }
    }
    if (opts.operationId !== undefined) {
      fail('--operation-id applies to migrated graphs only', !!opts.json, 'ORK_VALIDATION');
    }
    return withClient(!!opts.json, async ({ client, json }) => {
      const node = await client.resolve(ref);
      const body = await bodyFromFlags({ stdin: opts.stdin, file: opts.file, body: opts.text });
      if (body === undefined) {
        if (opts.expectBodyVersion !== undefined) {
          fail(
            '--expect-body-version is for a replacement; a read needs no precondition',
            json,
            'ORK_VALIDATION',
          );
        }
        // The version rides `--json` only: the plain read keeps the textual
        // output it has always had, and the display newline it adds is not
        // part of the body and does not change the version.
        if (json) printJson({ id: node.fm.id, body: node.body, bodyVersion: node.bodyVersion });
        else process.stdout.write(node.body + (node.body.endsWith('\n') ? '' : '\n'));
        return;
      }
      try {
        const updated = await client.setBody(node.fm.id, body, opts.expectBodyVersion ?? '');
        if (json) printJson(nodeJson(updated, true));
        else process.stdout.write(`${nodeLine(updated)}\n`);
      } catch (err) {
        const code = (err as { code?: string }).code ?? 'ORK_ERROR';
        // The refusal carries the body it protected. A script gets it as a
        // field; a person gets told to read again, because the current text
        // could be a whole document and stderr is not where it belongs.
        if (code === 'ORK_BODY_CONFLICT' && json) {
          const details = (err as { details?: BodyConflictDetails }).details;
          printJson({
            error: { code, message: (err as Error).message },
            id: node.fm.id,
            body: details?.body ?? null,
            bodyVersion: details?.bodyVersion ?? null,
            expected: details?.expected ?? opts.expectBodyVersion ?? null,
          });
          process.exit(1);
        }
        throw err;
      }
    });
  });

/**
 * Archiving is visibility housekeeping, not a verdict: it sets a flag and
 * leaves the status alone, so the graph still says what happened to the node,
 * and `restore` puts it back. Ruling something out of scope is two acts now —
 * set its dropped-category status, then archive it. There is still no delete.
 */
for (const [verb, method, description] of [
  ['archive', 'archive', 'hide a node from listings, status untouched (there is no delete)'],
  ['restore', 'restore', 'unhide an archived node — the reverse of archive'],
] as const) {
  program
    .command(`${verb} <ref>`)
    .description(description)
    .option('--json', 'machine-readable output')
    .action(async (ref: string, opts: { json?: boolean }) =>
      remoteOr(!!opts.json, (session) => remoteArchive(session, verb, ref, !!opts.json), async ({ client, json }) => {
        const node = await client.resolve(ref);
        const updated = await client[method](node.fm.id);
        if (json) printJson(nodeJson(updated));
        else process.stdout.write(`${nodeLine(updated)}\n`);
      }),
    );
}

program
  .command('sync')
  .description('pull --rebase and push the data branch (a migrated graph: request publication catch-up)')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteSync(session, !!opts.json), async ({ client, json }) => {
      const result = await client.sync();
      if (json) printJson(result);
      else {
        const line = result.note ?? `pulled: ${result.pulled}  pushed: ${result.pushed}`;
        process.stdout.write(line + '\n');
      }
    }),
  );

// ── taxonomy ──────────────────────────────────────────────────────────

/**
 * Node types are data on the data branch, seeded once at `ork init`. When the
 * seed taxonomy gains a type, an existing repo has no way in short of editing
 * `config.yml` inside the hidden worktree by hand — which is how a repo ends up
 * with a taxonomy the validator rejects, or with a type that looks right and
 * unlocks nothing because the name is a near-miss.
 *
 * `add-type` is the primitive: one type, seed block verbatim when the seed
 * knows the name, a minimal scaffold when it does not. `migrate
 * --adopt-seed-types` is that primitive run over the whole diff.
 */
function renderTypeAdditions(result: AddTypesResult, nothingToDo: string): void {
  const out = process.stdout;
  if (result.added.length === 0) {
    out.write(`${nothingToDo}\n`);
    return;
  }
  for (const addition of result.added) {
    if (addition.source === 'seed') {
      out.write(`added type ${addition.name} — the seed block, verbatim\n`);
    } else if (addition.source === 'declared') {
      out.write(`added type ${addition.name} — with its declared statuses, this block was written:\n`);
      out.write(`${addition.block}\n`);
    } else {
      // The seed has no opinion about this name, so what landed is a guess the
      // author has to be shown before they can correct it.
      out.write(
        `added type ${addition.name} — the seed taxonomy has no such type, so this block was written:\n`,
      );
      out.write(`${addition.block}\n`);
    }
  }
  if (result.present.length > 0) {
    out.write(`already on branch: ${result.present.join(', ')}\n`);
  }
  if (result.commit) out.write(`committed ${result.commit.slice(0, 9)}\n`);
  // The skills are generated from the taxonomy, so every one of them is a
  // sentence out of date now. Naming what a vendored skill would newly install
  // is the part a reader cannot work out for themselves — but running it is
  // their call: one command, one effect.
  const gated = result.added.flatMap((addition) => gatedSkillsFor(addition.name));
  out.write(
    gated.length > 0
      ? `hint: run \`ork write-skill\` to regenerate the skills — it now installs ${gated.join(', ')} too\n`
      : 'hint: run `ork write-skill` to regenerate the skills from the new taxonomy\n',
  );
}

/**
 * A migrated graph's taxonomy write, in the local lines. The service answers
 * with the names it added and the new configuration version; the block it
 * wrote is the graph's (`ork info` shows it), not echoed here.
 */
function renderRemoteTypeAdditions(result: RemoteTypeAdditions, nothingToDo: string): void {
  const out = process.stdout;
  if (result.added.length === 0) {
    out.write(`${nothingToDo}\n`);
    return;
  }
  for (const name of result.added) out.write(`added type ${name}\n`);
  if (result.present.length > 0) out.write(`already on branch: ${result.present.join(', ')}\n`);
  const gated = result.added.flatMap((name) => gatedSkillsFor(name));
  out.write(
    gated.length > 0
      ? `hint: run \`ork write-skill\` to regenerate the skills — it now installs ${gated.join(', ')} too\n`
      : 'hint: run `ork write-skill` to regenerate the skills from the new taxonomy\n',
  );
}

/** Said by the adopt path whichever way it is reached — dry run or not. */
const NOTHING_TO_ADOPT = 'every seed type is already on this branch — nothing to do';

/** `ork config add-type` for a migrated graph: the service's `addTypes`, in the local lines. */
function remoteAddType(session: RemoteSession, name: string, json: boolean, statuses?: DeclaredStatuses): Promise<void> {
  return remoteAddTypes(session, [name], json, (result) => renderRemoteTypeAdditions(result, `${name} is already on this branch — nothing to do`), statuses);
}

/**
 * `--status name:category`, repeated, in the order given — the first is the
 * type's default. None at all is no declaration: the seed block or the
 * scaffold, exactly as before. The names and categories themselves are
 * checked where every route checks them, beside the edit.
 */
function declaredStatuses(name: string, specs: readonly string[]): DeclaredStatuses | undefined {
  if (specs.length === 0) return undefined;
  const statuses = specs.map((spec) => {
    const colon = spec.indexOf(':');
    if (colon === -1) throw new OrkError(`--status expects name:category, got '${spec}'`, 'ORK_VALIDATION');
    const category = spec.slice(colon + 1);
    if (!(STATUS_CATEGORIES as readonly string[]).includes(category)) {
      throw new OrkError(`--status ${spec}: '${category}' is not one of ${STATUS_CATEGORIES.join(' | ')}`, 'ORK_VALIDATION');
    }
    return { name: spec.slice(0, colon), category: category as StatusCategory };
  });
  return { [name]: statuses };
}

const configCmd = program.command('config').description("the data branch's taxonomy");

configCmd
  .command('add-type')
  .argument('<name>', 'the node type to add')
  .description('add a node type to this branch — the seed block if the name is a seed type')
  .option(
    '--status <name:category>',
    `declare a new type's statuses in order, the first its default (${STATUS_CATEGORIES.join('|')}); repeatable`,
    (v: string, acc: string[]) => [...acc, v],
    [],
  )
  .option('--json', 'machine-readable output')
  .action(async (name: string, opts: { status: string[]; json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteAddType(session, name, !!opts.json, declaredStatuses(name, opts.status)), async ({ client, json }) => {
      const statuses = declaredStatuses(name, opts.status);
      const result = statuses === undefined ? await client.addTypes([name]) : await client.addTypes([name], statuses);
      if (json) printJson(result);
      else {
        // Idempotent on purpose, and the same shape as `migrate`'s
        // already-migrated line: the adopt loop is built on this exit code.
        renderTypeAdditions(result, `${name} is already on this branch — nothing to do`);
      }
    }),
  );

// ── migration ─────────────────────────────────────────────────────────

/**
 * The one-shot rewrite the format gate's "migrate first" names. It lives on the
 * CLI rather than in a script beside it for exactly that reason: the error
 * every old-format branch now prints tells the reader to migrate, and the thing
 * it tells them to run has to be part of the binary that printed it.
 *
 * It bypasses the daemon and the format gate both — the daemon would refuse a
 * branch this build cannot open, and that branch is the only kind worth
 * migrating.
 */
function renderMigration(result: MigrationResult): void {
  const out = process.stdout;
  if (result.noop) {
    out.write(`already migrated — format ${result.format.to}, nothing to do\n`);
    return;
  }
  out.write(
    `migrate: format ${JSON.stringify(result.format.from)} → ${result.format.to} on '${result.branch}'\n`,
  );
  const counts = { subject: 0, blob: 0, fallback: 0 };
  for (const change of result.changes) if (change.recovery) counts[change.recovery] += 1;
  const overrides = result.changes.filter((change) => change.reason === 'override').length;
  const archived = result.changes.filter((change) => change.to.archived).length;
  out.write(`  ${result.changes.length} nodes restated, ${archived} of them archived\n`);
  out.write(`    ${counts.subject} recovered from commit subjects\n`);
  out.write(`    ${counts.blob} recovered from an earlier version of the node file\n`);
  out.write(`    ${counts.fallback} from the per-type fallback\n`);
  out.write(`    ${overrides} set by the override table\n`);
  if (result.configChanged) out.write('  config.yml flipped to the seed taxonomy\n');
  if (result.addedPrompts.length) out.write(`  prompts added: ${result.addedPrompts.join(', ')}\n`);
  // A dry run is where someone checks the recovered outcomes before they become
  // the graph's official account of its own past, so it prints every one.
  if (result.commit === null) {
    for (const change of result.changes) {
      const flag = change.to.archived ? ' 📦' : '';
      out.write(
        `  ${shortId(change.id)}  ${change.type.padEnd(8)} ${change.from.status} → ${change.to.status}` +
          `  (${change.reason}${change.recovery ? ` via ${change.recovery}` : ''})${flag}\n`,
      );
    }
  }
  for (const warning of result.warnings) process.stderr.write(`warn: ${warning}\n`);
  if (result.commit === null) out.write('dry run — nothing written\n');
  else out.write(`committed ${result.commit.slice(0, 9)}  (record: ${MIGRATION_RECORD_FILE})\n`);
}

/**
 * `ork migrate --shared-daemon`: the format-3 conversion, run as
 * repository-scoped maintenance inside the ready service (`01M21W89QQ`).
 *
 * Through the daemon and not around it, which is the opposite of the taxonomy
 * migration below it and for a reason worth stating: that one converts a
 * branch the service declines to open *as a graph*, and it is the only writer
 * in the world at that moment. This one converts a repository the service is
 * holding — it has its lock, its context and its supervised runner — and the
 * one thing that must not happen is a second writer taking that repository
 * while a conversion is in it. So the conversion runs inside the owner.
 */
async function runSharedDaemonMigration(json: boolean): Promise<void> {
  let client: OrkClient | null = null;
  try {
    // A maintenance open: it reaches a repository this home has already fenced
    // with an interrupted conversion, which an ordinary open cannot.
    client = await openClient(orkCheckout(), { maintenance: true });
    if (!(client instanceof SocketClient)) {
      fail(
        'ork migrate --shared-daemon runs inside the ork service, and this client is not talking ' +
          'to one. start it with `ork daemon start`',
        json,
        'ORK_NO_DAEMON',
      );
      return;
    }
    const response = await client.send('migration.start', []);
    if (!response.ok) {
      fail(response.error.message, json, response.error.code);
      return;
    }
    const result = response.result as {
      migration: string;
      commit: string | null;
      sourceHead: string;
      format: { from: unknown; to: number };
      claimsCleared: number;
      retainedUnmigrated: number;
      backupDir: string | null;
      resumed: boolean;
      recognized: boolean;
    };
    if (json) {
      printJson(result);
      return;
    }
    const out = process.stdout;
    if (result.commit === null) {
      out.write(`already format ${result.format.to} — nothing to convert\n`);
      return;
    }
    out.write(
      `${result.resumed ? 'resumed' : 'migrate'}: graph format ${JSON.stringify(result.format.from)} → ` +
        `${result.format.to}  (migration ${result.migration})\n`,
    );
    out.write(`  ${result.claimsCleared} legacy claims cleared\n`);
    out.write(`  ${result.retainedUnmigrated} layout documents retained unmigrated, byte-identical\n`);
    if (result.recognized) {
      out.write('  the graph commit was already there: recognized by its marker and diff\n');
    }
    out.write(`  backups: ${result.backupDir}\n`);
    out.write(`committed ${result.commit.slice(0, 9)}  (from ${result.sourceHead.slice(0, 9)})\n`);
  } catch (err) {
    fail((err as Error).message, json, (err as { code?: string }).code ?? 'ORK_ERROR');
  } finally {
    await client?.close().catch(() => {});
  }
}

/**
 * `ork migrate --shared-daemon --initial`: this home's one-time cutover.
 *
 * The whole-home batch, and the one command that runs while the service is in
 * whole-home maintenance — which is what makes it both the cutover and its own
 * resume. A cutover that died between checkpoints left this home in
 * maintenance, and running this again picks up at the phase it reached.
 *
 * No repository is opened here. Its subject is the home: the service opens
 * what it converts itself, under an internal session, so this is a session and
 * one op.
 */
async function runInitialCutoverCommand(opts: {
  json: boolean;
  declared: readonly string[];
  recents: string | null;
  tabExport: string | null;
}): Promise<void> {
  let client: SocketClient | null = null;
  try {
    client = await connectHomeService(orkCheckout());
    await client.openSession();
    const response = await client.send('cutover.start', [
      {
        declared: [...opts.declared],
        ...(opts.recents === null ? {} : { recents: opts.recents }),
        ...(opts.tabExport === null ? {} : { tabExport: opts.tabExport }),
      },
    ]);
    if (!response.ok) {
      fail(response.error.message, opts.json, response.error.code);
      return;
    }
    const result = response.result as {
      migration: string;
      home: string;
      state: string;
      repositories: {
        declared: string;
        commonDir: string | null;
        available: boolean;
        reason: string | null;
        displayName: string;
      }[];
      converted: { commonDir: string; commit: string | null; claimsCleared: number }[];
      seed: { source: string | null; why: string };
      notes: string[];
      published: { registrations: number; views: number; legacyRecents: number; open: number } | null;
      agentInstructions: string[];
      resumed: boolean;
    };
    if (opts.json) {
      printJson(result);
      return;
    }
    const out = process.stdout;
    out.write(
      `${result.resumed ? 'resumed' : 'cutover'}: ${result.home} is ${result.state} ` +
        `(migration ${result.migration})\n`,
    );
    for (const repository of result.repositories) {
      const converted = result.converted.find((entry) => entry.commonDir === repository.commonDir);
      if (!repository.available) {
        out.write(`  unresolved  ${repository.declared} — ${repository.reason ?? 'unavailable'}\n`);
        continue;
      }
      const commit = converted?.commit ?? null;
      out.write(
        `  imported    ${repository.displayName}  ` +
          (commit === null
            ? 'already format 3'
            : `${commit.slice(0, 9)}, ${converted?.claimsCleared ?? 0} legacy claims cleared`) +
          '\n',
      );
    }
    out.write(`  seeded from ${result.seed.source ?? 'the defaults'} — ${result.seed.why}\n`);
    if (result.published !== null) {
      out.write(
        `  published   ${result.published.registrations} registrations, ` +
          `${result.published.views} views, ${result.published.legacyRecents} legacy recents, ` +
          `${result.published.open} open\n`,
      );
    }
    for (const note of result.notes) out.write(`  note: ${note}\n`);
    out.write('\nactive agents must, before resuming:\n');
    for (const line of result.agentInstructions) out.write(`  - ${line}\n`);
  } catch (err) {
    fail((err as Error).message, opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
  } finally {
    await client?.close().catch(() => {});
  }
}

const migrate = program
  .command('migrate')
  .description('rewrite this data branch to the current format, in one commit')
  .option(
    '--shared-daemon',
    'convert this repository to graph format 3 inside the running ork service',
  )
  .option(
    '--initial',
    "run this home's one-time cutover instead of one repository: inventory, quiescence, staged " +
      'import and publication for every declared repository (with --shared-daemon)',
  )
  .option(
    '--recents <path>',
    "the legacy application's recent-repos.json (with --initial; default: where the old app kept it)",
  )
  .option(
    '--tab-export <path>',
    'a tab snapshot exported from the old UI while it was still open (with --initial)',
  )
  .option(
    '--adopt-seed-types',
    'add every seed node type this branch is missing — a taxonomy change, not a format one',
  )
  .option('--overrides <path>', 'per-node status exceptions (YAML or JSON: id → status)')
  .option('--dry-run', 'compute and print the whole migration without writing it')
  .option('--json', 'machine-readable output')
  .action(
    async (opts: {
      sharedDaemon?: boolean;
      initial?: boolean;
      recents?: string;
      tabExport?: string;
      adoptSeedTypes?: boolean;
      overrides?: string;
      dryRun?: boolean;
      json?: boolean;
    }) => {
      const route = routeOrFail(!!opts.json);
      if (route.kind === 'remote') return migrateRemote(route, opts);
      // The format-3 conversion. First, because it is the one this build's
      // migrate-required refusal names, and because the flags below belong to
      // the older conversion and have no meaning for it.
      if (opts.sharedDaemon) {
        if (opts.adoptSeedTypes || opts.overrides || opts.dryRun) {
          fail(
            '--shared-daemon is the format-3 conversion and takes no other flags: ' +
              '--adopt-seed-types, --overrides and --dry-run belong to the taxonomy migration',
            !!opts.json,
            'ORK_USAGE',
          );
        }
        // The whole-home batch. It is a flag on the same command rather than a
        // command of its own because it is the same operation at a different
        // scope: this one converts every declared repository *and* imports the
        // legacy application's state once, and afterwards a repository this
        // home has not seen is a later import through the line below.
        if (opts.initial) {
          const declared = program.opts<{ repo?: string }>().repo;
          return runInitialCutoverCommand({
            json: !!opts.json,
            declared: declared ? [declared] : [],
            recents: opts.recents ?? null,
            tabExport: opts.tabExport ?? null,
          });
        }
        if (opts.recents || opts.tabExport) {
          fail(
            '--recents and --tab-export are the whole-home cutover\'s inputs and mean nothing ' +
              'for one repository. add --initial, or drop them',
            !!opts.json,
            'ORK_USAGE',
          );
        }
        return runSharedDaemonMigration(!!opts.json);
      }
      // Adopting seed types is the other sense of "make this branch current",
      // and it is a different operation: the branch is already at this format,
      // so it goes through the client — a daemon, if one is up — rather than
      // around it the way the format rewrite has to.
      if (opts.adoptSeedTypes) {
        if (opts.overrides) {
          fail(
            '--overrides sets per-node statuses in the format migration; it has no meaning for --adopt-seed-types',
            !!opts.json,
            'ORK_USAGE',
          );
        }
        return withClient(!!opts.json, async ({ client, json }) => {
          if (opts.dryRun) {
            const { config } = await client.info();
            const missing = missingSeedTypes(Object.keys(config.types));
            if (json) {
              printJson({ adoptSeedTypes: true, dryRun: true, missing });
              return;
            }
            if (missing.length === 0) {
              process.stdout.write(`${NOTHING_TO_ADOPT}\n`);
              return;
            }
            for (const name of missing) {
              process.stdout.write(`would add type ${name} — the seed block, verbatim\n`);
            }
            process.stdout.write('dry run — nothing written\n');
            return;
          }
          const result = await client.adoptSeedTypes();
          if (json) printJson(result);
          else {
            renderTypeAdditions(result, NOTHING_TO_ADOPT);
          }
        });
      }
      try {
        const overrides = opts.overrides ? await readOverrides(opts.overrides) : {};
        // Not openClient: a daemon speaks the graph, and a branch that needs
        // migrating is one this build declines to load as a graph at all.
        const store = await OrkStore.openUnchecked(orkCheckout());
        const result = await migrateBranch(store.dataDir, store.branch, {
          overrides,
          ...(opts.dryRun ? { dryRun: true } : {}),
        });
        if (opts.json) printJson(result);
        else renderMigration(result);
      } catch (err) {
        fail((err as Error).message, !!opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
      }
    },
  );

/**
 * `ork migrate` for a migrated graph. Adopting seed types is a taxonomy write
 * the service serves (`adoptSeedTypes`; `--dry-run` reads only). The format
 * rewrite and the shared-daemon conversion are local maintenance of a branch
 * the service now owns, and refuse.
 */
function migrateRemote(
  route: Extract<Route, { kind: 'remote' }>,
  opts: { sharedDaemon?: boolean; adoptSeedTypes?: boolean; overrides?: string; dryRun?: boolean; json?: boolean },
): Promise<void> {
  const json = !!opts.json;
  if (!opts.adoptSeedTypes || opts.sharedDaemon) {
    refuseRemote(localRefusal(route, 'ork migrate', 'its format and conversion are the service\'s to manage; only --adopt-seed-types is a graph operation'), json);
  }
  if (opts.overrides) {
    fail('--overrides sets per-node statuses in the format migration; it has no meaning for --adopt-seed-types', json, 'ORK_USAGE');
  }
  return withRemote(route, json, async (session) => {
    if (opts.dryRun) {
      const { missing, labels } = await remoteMissingSeedTypes(session);
      if (json) {
        printJson({ adoptSeedTypes: true, dryRun: true, missing, ...labels });
        return;
      }
      if (missing.length === 0) {
        process.stdout.write(`${NOTHING_TO_ADOPT}\n`);
        return;
      }
      for (const name of missing) process.stdout.write(`would add type ${name} — the seed block, verbatim\n`);
      process.stdout.write('dry run — nothing written\n');
      return;
    }
    await remoteAddTypes(session, 'seed', json, (result) => renderRemoteTypeAdditions(result, NOTHING_TO_ADOPT));
  });
}

/**
 * The two options a `migrate` subcommand shares with its ancestors.
 *
 * Commander gives an option to the outermost command that declares it, so
 * `--json` on `ork migrate status` lands on `migrate` (which declares one for
 * the conversion) and `--repo` lands on the program (whose `--repo` selects
 * the checkout). Declaring them on the subcommands as well is what puts them
 * in `--help` where an operator looks; reading through to the ancestor is what
 * makes them work.
 */
function migrateFlags(opts: { json?: boolean; repo?: string }): { json: boolean; repo: string | null } {
  return {
    json: !!(opts.json ?? migrate.opts<{ json?: boolean }>().json),
    repo: opts.repo ?? program.opts<{ repo?: string }>().repo ?? null,
  };
}

/**
 * The operator's commands for a migration that did not finish.
 *
 * Subcommands of `migrate` rather than a family of their own, because they are
 * the same operation's other faces: `--shared-daemon` converts, and these five
 * are how a conversion that stopped is read, continued, inspected, undone and
 * eventually forgotten. Every one of them answers without ordinary graph
 * admission — `status` reads files and starts nothing at all — because the
 * home they are run against is in maintenance by definition and its database
 * may be the reason (specification `01M21RJYQP`, decision 9).
 */
migrate
  .command('status')
  .description('what this home\'s migrations are, read from the retained manifest — no service needed')
  .argument('[id]', 'the migration id, or an unambiguous prefix of one')
  .option('--repo <path>', 'inspect the maintenance fence on one repository instead')
  .option('--json', 'machine-readable output')
  .action(async (id: string | undefined, opts: { repo?: string; json?: boolean }) =>
    migrationStatusCommand({ home: homeOf(), id: id ?? null, ...migrateFlags(opts) }),
  );

migrate
  .command('resume')
  .description('continue a migration that stopped, under the ownership that makes it safe')
  .argument('<id>', 'the migration id, or an unambiguous prefix of one')
  .option('--json', 'machine-readable output')
  .action(async (id: string, opts: { json?: boolean }) =>
    migrationResumeCommand({ home: homeOf(), id, json: migrateFlags(opts).json }),
  );

migrate
  .command('recover')
  .description('stage the retained backups into a recovery location and report both heads — changes nothing live')
  .argument('[id]', 'the migration id, or an unambiguous prefix of one')
  .option('--repo <path>', 'inspect one repository\'s fence, for a migration another home owns')
  .option('--delete-fence', 'refused: a fence is removed by a resume that verified publication, and by nothing else')
  .option('--register-afresh', 'refused: a second registration of a half-converted repository is a second live authority')
  .option('--json', 'machine-readable output')
  .action(
    async (
      id: string | undefined,
      opts: { repo?: string; deleteFence?: boolean; registerAfresh?: boolean; json?: boolean },
    ) =>
      migrationRecoverCommand({
        home: homeOf(),
        id: id ?? null,
        deleteFence: !!opts.deleteFence,
        registerAfresh: !!opts.registerAfresh,
        ...migrateFlags(opts),
      }),
  );

migrate
  .command('restore')
  .description('put a retained backup back over live data, capturing the current state first')
  .argument('<id>', 'the migration whose backups to restore from')
  .option('--repo <path>', 'the repository to restore')
  .option('--local-state', "restore this home's state.sqlite3 instead")
  .option('--json', 'machine-readable output')
  .action(async (id: string, opts: { repo?: string; localState?: boolean; json?: boolean }) =>
    migrationRestoreCommand({
      home: homeOf(),
      id,
      localState: !!opts.localState,
      ...migrateFlags(opts),
    }),
  );

migrate
  .command('prune')
  .description('remove retained recovery sets, on your explicit say-so — never the last one')
  .argument('[ids...]', 'the migrations to prune; default is every finished one')
  .option('--keep <n>', 'keep this many of the newest (at least one, always)', '1')
  .option('--json', 'machine-readable output')
  .action(async (ids: string[], opts: { keep?: string; json?: boolean }) =>
    migrationPruneCommand({
      home: homeOf(),
      ids,
      keep: Number.parseInt(opts.keep ?? '1', 10),
      json: migrateFlags(opts).json,
    }),
  );

// ── device state ──────────────────────────────────────────────────────

registerDeviceState(program);

// ── remote graphs ─────────────────────────────────────────────────────

registerRemote(program, { checkout: () => checkoutFor(program.opts<{ repo?: string }>().repo) });
registerHandover(program, { checkout: () => checkoutFor(program.opts<{ repo?: string }>().repo) });
registerDrafts(program, { route: orkRoute });
registerGraphBridge(program);
registerDesktopMode(program.commands.find((command) => command.name() === 'remote')!);

// ── sessions ──────────────────────────────────────────────────────────

const session = program.command('session').description('worker session records');

/** `ork session close` for a migrated graph: the same checks, then the service's sanctioned `closeout`. */
async function remoteSessionClose(
  remote: RemoteSession,
  opts: { node: string; title?: string; stdin?: boolean; file?: string; json?: boolean },
): Promise<void> {
  const summary = (await bodyFromFlags({ stdin: opts.stdin, file: opts.file })) ?? '';
  return remoteCloseout(remote, opts.node, summary, opts.title, !!opts.json);
}

session
  .command('close')
  .description('write the mandatory close-out summary as a session node')
  .requiredOption('--node <ref>', 'the node this session worked on')
  .option('--title <title>', 'session node title')
  .option('--stdin', 'read the summary from stdin')
  .option('--file <path>', 'read the summary from a file')
  .option('--json', 'machine-readable output')
  .action(async (opts: { node: string; title?: string; stdin?: boolean; file?: string; json?: boolean }) =>
    remoteOr(!!opts.json, (session) => remoteSessionClose(session, opts), async ({ client, json }) => {
      const target = await client.resolve(opts.node);
      const summary = ((await bodyFromFlags({ stdin: opts.stdin, file: opts.file })) ?? '').trim();
      if (summary === '') {
        throw new Error('a close-out summary is required — pass --stdin or --file (blank refused)');
      }
      const template = await client.readPrompt('close.md').catch(() => null);
      if (template && summary === template.trim()) {
        throw new Error('summary is the untouched template — fill it in');
      }
      const filled = summary.replace(/\s/g, '');
      if (filled.length < 40) {
        throw new Error('summary is too thin to be a durable artifact — say what changed');
      }
      // A session record is born terminal — it records something that already
      // happened, so it has no earlier state to be in — and the session type
      // declares exactly one status for it. Reading that name from config
      // rather than writing a literal is what keeps the record honest when the
      // vocabulary is renamed; a type that predates the taxonomy declares none,
      // and the legacy done-category name is still the right answer there.
      const { config } = await client.info();
      const status = statusesOf('session', config).find((s) => s.category === 'done')?.name;
      const node = await client.create({
        type: 'session',
        title: opts.title ?? `session: ${target.fm.title}`,
        ...(status ? { status } : {}),
        parent: target.fm.id,
        body: summary,
      });
      if (json) printJson(nodeJson(node, true));
      else process.stdout.write(`closed → ${node.fm.id}  ${node.file}\n`);
    }),
  );

// ── skill ─────────────────────────────────────────────────────────────

/**
 * The taxonomy the skill documents. Live config when this is an ork repo;
 * the seed defaults otherwise, so `write-skill` still works before `ork init`
 * — with the substitution announced on stderr, never on stdout.
 */
async function taxonomyConfig(): Promise<{ config: OrkConfig; source: 'graph' | 'defaults' }> {
  // A migrated graph's taxonomy is its service's — and an answer the service
  // could not give is the command's answer, never the defaults standing in
  // for a graph that exists.
  const route = orkRoute();
  if (route.kind === 'remote') return { config: await remoteTaxonomy(openRemote(route)), source: 'graph' };
  let client: OrkClient | null = null;
  try {
    client = await openClient(orkCheckout());
    return { config: (await client.info()).config, source: 'graph' };
  } catch {
    return { config: parseConfig(DEFAULT_CONFIG_YML), source: 'defaults' };
  } finally {
    await client?.close().catch(() => {});
  }
}

/**
 * Where `write-skill` puts files when no `--dir` names a place.
 *
 * Locally, the repository the checkout is in, as always. For a migrated graph
 * it is a source-checkout action, so it needs this device's explicit
 * association (ticket `01M44WRW8H`; specification `01M44SZ5ZZ` §8): the
 * association's own checkout, or — selected by `--graph` with none — an
 * unavailable result. Never the working directory standing in for one.
 */
async function skillCheckout(): Promise<string> {
  const route = orkRoute();
  if (route.kind === 'remote') {
    if (route.checkout !== undefined) return route.checkout;
    throw new OrkError(
      `no local checkout is associated with graph ${route.selection.graphId} (service ${route.selection.serviceId}) on this device, ` +
        'so there is nowhere to install skill files: run it in an associated checkout, associate one with `ork remote associate`, ' +
        'name the directories with --dir, or use --print. nothing was written',
      ORK_NATIVE_UNAVAILABLE,
    );
  }
  return OrkStore.repoRootOf(orkCheckout()).catch(() => orkCheckout());
}

program
  .command('write-skill')
  .description('install the ork skill files (generated from live config)')
  .option('--dir <path...>', 'explicit target skill directories')
  .option('--print [skill]', 'print one skill file instead of writing (default: ork)')
  .option('--flavor <flavor>', 'cli (the default) or mcp: the six workflow skills in Ork MCP tool calls', 'cli')
  .option('--json', 'machine-readable output')
  .action(async (opts: { dir?: string[]; print?: boolean | string; flavor: string; json?: boolean }) => {
    try {
      if (opts.flavor !== 'cli' && opts.flavor !== 'mcp') {
        throw new OrkError(`unknown --flavor '${opts.flavor}' — expected cli or mcp`, 'ORK_VALIDATION');
      }
      const { config, source } = await taxonomyConfig();
      if (source === 'defaults') {
        process.stderr.write('note: no ork graph here — taxonomy from built-in defaults\n');
      }
      // A taxonomy that cannot express wayfinding — no `blocks` edge, or no
      // type frozen at done — generates no wayfinder skill at all, and none of
      // the workflows downstream of a map either: the interview is how a ticket
      // resolves, and the spec is what a map full of resolved tickets becomes.
      // Shipping half a workflow would be worse than shipping none.
      const wayfinder = renderWayfinderSkill(config);
      const interview = renderInterviewSkill(config);
      const spec = renderSpecSkill(config);
      // `ork-tickets` has one gate of its own on top of those: a type that can
      // hold a branch and a PR. A taxonomy with nothing buildable in it can
      // still plan and still spec — it just has nowhere to put a build ticket.
      const tickets = renderTicketsSkill(config);
      // The worker's own skill answers to the same gate, from the other end of
      // it: what `ork-tickets` cuts is what `ork-implement` works, so a
      // taxonomy with nothing buildable has neither a queue nor a session to
      // take from one.
      const implement = renderImplementSkill(config);
      // Vendored, not rendered: installs only when the taxonomy has a
      // `diagram` type to hold the drawings the skill produces.
      const diagram = await loadDiagramSkill(config);
      // The MCP flavour is the six workflow skills and nothing else: the
      // vendored diagram skill draws through the CLI, and an MCP agent has none.
      const skills: Record<string, SkillFiles> = opts.flavor === 'mcp' ? renderMcpSkills(config) : {
        ork: renderSkill(config),
        ...(wayfinder ? { 'ork-wayfinder': wayfinder } : {}),
        ...(interview ? { 'ork-interview': interview } : {}),
        ...(spec ? { 'ork-spec': spec } : {}),
        ...(tickets ? { 'ork-tickets': tickets } : {}),
        ...(implement ? { 'ork-implement': implement } : {}),
        ...(diagram ? { 'diagram-design': diagram } : {}),
      };
      if (opts.print !== undefined) {
        const name = opts.print === true ? 'ork' : String(opts.print);
        const entry = skills[name];
        // A multi-file skill prints its SKILL.md — the routing document is
        // what --print is for.
        const text = typeof entry === 'string' ? entry : entry?.['SKILL.md'];
        if (text === undefined) {
          throw new Error(
            `no skill '${name}' for this taxonomy — generated here: ${Object.keys(skills).join(', ')}`,
          );
        }
        process.stdout.write(text);
        return;
      }
      const dirs = opts.dir?.length ? opts.dir : defaultSkillDirs(await skillCheckout());
      const result = await writeSkill(dirs, skills);
      if (opts.json) printJson({ ...result, source, skills: Object.keys(skills) });
      else for (const file of result.written) process.stdout.write(`wrote ${file}\n`);
    } catch (err) {
      fail((err as Error).message, !!opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
    }
  });

program.parseAsync().catch((err: Error) => fail(err.message, false));
