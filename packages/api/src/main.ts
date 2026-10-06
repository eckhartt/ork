#!/usr/bin/env bun
import { closeSync, constants, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Command } from 'commander';
import { artifactBuild, serviceHostPath } from '@ork/core';
import {
  fenceService,
  initializeManagedService,
  initializeOAuthState,
  inspectManagedState,
  inspectOAuthState,
  migrateInMaintenance,
  reenrollOAuthValidated,
  replaceOAuthState,
  type MaintenanceReport,
  type ServiceFence,
} from '@ork/core/managed-state';
import { activateRestore, selectCheckpoint, stageRestore, type RecoverySource } from './restore.js';
import { artifactIdentity, configuredTransport, loadServeConfig, preStartRefusals, serve, verifyArtifact, type ServeLogRecord } from './serve.js';

/**
 * `ork-api` — the headless API service and its stopped-service maintenance
 * (specification `01M44SZ5ZZ` §9).
 *
 * `serve` runs the service from a configuration file under a supervisor
 * (systemd); `config check` validates one without starting anything;
 * `artifact verify` re-hashes this packaged artifact against its manifest.
 *
 * These commands run with the service stopped: each takes both ownership
 * locks first and refuses, naming the holders, if anything still holds them.
 * Paths are the canonical absolute paths the service was initialized with
 * (see this package's README); a symlinked or relocated root refuses.
 * Online key administration is `ork admin keys …`, through the running
 * service's private socket — not here. The OAuth connector's protected state
 * is created, inspected and replaced here (`maintenance oauth …`); its
 * clients, approvals and grants are online administration
 * (`ork admin oauth …`). Replacing a lost or retired service from its
 * private recovery checkpoints is `maintenance fence` on the former service
 * and `maintenance restore select|stage|activate` on the fresh one
 * (`restore.ts`; the operator's runbook is in `deploy/README.md`).
 */

const program = new Command();
program.name('ork-api').description('the Ork API service: serve, and maintenance of a stopped service');

const maintenance = program.command('maintenance').description('inspect or migrate a stopped service');

function out(value: unknown, json: boolean, human: () => string): void {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : human());
}

function fail(err: unknown, json: boolean): never {
  const code = (err as { code?: string }).code ?? 'ORK_ERROR';
  const message = (err as Error).message;
  if (json) process.stdout.write(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
  else process.stderr.write(`ork-api: ${message}\n`);
  process.exit(1);
}

const summary = (r: MaintenanceReport): string =>
  [
    `classification: ${r.classification} (permits ${r.permits})`,
    `database: ${r.database === null ? 'none' : `incarnation ${r.database.incarnation} sequence ${r.database.sequence} schema ${r.database.schema} digest ${r.database.digest}`}`,
    `witness:  ${r.witness === null ? 'none' : `sequence ${r.witness.sequence} schema ${r.witness.schema}${r.witness.committed ? '' : ' (unconfirmed)'}`}`,
    ...(r.database !== null && r.database.ledger.verdict === 'behind' ? [`missing migrations: ${r.database.ledger.missing.join(', ')}`] : []),
    ...(r.homeDrift.length + r.databaseFileDrift.length > 0 ? [`drift: ${[...r.homeDrift, ...r.databaseFileDrift].join('; ')}`] : []),
  ].join('\n') + '\n';

maintenance
  .command('inspect')
  .description('how the service metadata stands against its witness; changes nothing')
  .requiredOption('--home <dir>', 'the service home (canonical absolute path)')
  .requiredOption('--host-state <dir>', 'the protected host state (canonical absolute path)')
  .option('--json', 'machine-readable output')
  .action((opts: { home: string; hostState: string; json?: boolean }) => {
    try {
      const report = inspectManagedState({ home: opts.home, hostState: opts.hostState });
      out(report, !!opts.json, () => summary(report));
    } catch (err) {
      fail(err, !!opts.json);
    }
  });

maintenance
  .command('migrate')
  .description('back up, then apply missing metadata migrations to the state you inspected')
  .requiredOption('--home <dir>', 'the service home (canonical absolute path)')
  .requiredOption('--host-state <dir>', 'the protected host state (canonical absolute path)')
  .requiredOption('--expect-incarnation <hex>', 'the database incarnation inspection reported')
  .requiredOption('--expect-sequence <n>', 'the database sequence inspection reported')
  .requiredOption('--expect-digest <hex>', 'the database digest inspection reported')
  .option('--backup-dir <dir>', 'a private directory for the consistent backup (default: the service home)')
  .option('--backup-file <path>', 'or the backup\'s exact path in a private directory; it must not exist')
  .option('--json', 'machine-readable output')
  .action(
    (opts: {
      home: string;
      hostState: string;
      expectIncarnation: string;
      expectSequence: string;
      expectDigest: string;
      backupDir?: string;
      backupFile?: string;
      json?: boolean;
    }) => {
      try {
        if (!/^\d+$/.test(opts.expectSequence)) throw Object.assign(new Error('--expect-sequence must be a whole number'), { code: 'ORK_VALIDATION' });
        const report = migrateInMaintenance(
          { home: opts.home, hostState: opts.hostState },
          {
            expect: { incarnation: opts.expectIncarnation, sequence: Number(opts.expectSequence), digest: opts.expectDigest },
            ...(opts.backupDir === undefined ? {} : { backupDir: opts.backupDir }),
            ...(opts.backupFile === undefined ? {} : { backupFile: opts.backupFile }),
          },
        );
        out(report, !!opts.json, () => `applied: ${report.applied.join(', ')}\nbackup: ${report.backup.path}\n${summary(report)}`);
      } catch (err) {
        fail(err, !!opts.json);
      }
    },
  );

maintenance
  .command('init')
  .description('create the service metadata in two empty private directories; ordinary start never does')
  .requiredOption('--home <dir>', 'the service home: an existing, empty, owner-only directory (canonical absolute path)')
  .requiredOption('--host-state <dir>', 'the protected host state: an existing, empty, owner-only directory outside the home')
  .option('--json', 'machine-readable output')
  .action((opts: { home: string; hostState: string; json?: boolean }) => {
    try {
      const report = initializeManagedService({ home: opts.home, hostState: opts.hostState });
      out(report, !!opts.json, () => `initialized service ${report.serviceId}: incarnation ${report.incarnation} sequence ${report.sequence}\n`);
    } catch (err) {
      fail(err, !!opts.json);
    }
  });

const oauth = maintenance.command('oauth').description("the OAuth connector's protected state (stopped service only)");

const roots = (c: Command): Command =>
  c
    .requiredOption('--home <dir>', 'the service home (canonical absolute path)')
    .requiredOption('--host-state <dir>', 'the protected host state (canonical absolute path)')
    .option('--json', 'machine-readable output');

roots(oauth.command('init').description('create the OAuth state beside a consistent, stopped service; never adopts an existing one')).action(
  (opts: { home: string; hostState: string; json?: boolean }) => {
    try {
      const report = initializeOAuthState({ home: opts.home, hostState: opts.hostState });
      out(report, !!opts.json, () => `OAuth state initialized: incarnation ${report.incarnation} sequence ${report.sequence}\nwitness: ${report.witness}\n`);
    } catch (err) {
      fail(err, !!opts.json);
    }
  },
);

roots(oauth.command('inspect').description('how the OAuth state stands against its witness and this service database; changes nothing')).action(
  (opts: { home: string; hostState: string; json?: boolean }) => {
    try {
      const report = inspectOAuthState({ home: opts.home, hostState: opts.hostState });
      out(
        report,
        !!opts.json,
        () =>
          `classification: ${report.classification}${report.enrolled ? '' : ' (not enrolled)'}\n` +
          `bound to this service database: ${report.boundToService === null ? 'n/a' : report.boundToService ? 'yes' : 'no — replace it'}\n` +
          `permits: ${report.permits}\n` +
          (report.database === null ? '' : `database: incarnation ${report.database.incarnation} sequence ${report.database.sequence} digest ${report.database.digest}\n`) +
          (report.databaseFileDrift.length > 0 ? `drift: ${report.databaseFileDrift.join('; ')}\n` : ''),
      );
    } catch (err) {
      fail(err, !!opts.json);
    }
  },
);

roots(
  oauth
    .command('reenroll')
    .description('re-establish the witness over the OAuth state you inspected, when its witness vouches for it; clients and grants are kept')
    .requiredOption('--expect-incarnation <hex>', 'the OAuth database incarnation inspection reported')
    .requiredOption('--expect-sequence <n>', 'the OAuth database sequence inspection reported')
    .requiredOption('--expect-digest <hex>', 'the OAuth database digest inspection reported'),
).action((opts: { home: string; hostState: string; expectIncarnation: string; expectSequence: string; expectDigest: string; json?: boolean }) => {
  try {
    if (!/^\d+$/.test(opts.expectSequence)) throw Object.assign(new Error('--expect-sequence must be a whole number'), { code: 'ORK_VALIDATION' });
    const report = reenrollOAuthValidated(
      { home: opts.home, hostState: opts.hostState },
      { incarnation: opts.expectIncarnation, sequence: Number(opts.expectSequence), digest: opts.expectDigest },
    );
    out(report, !!opts.json, () => `OAuth state re-enrolled: ${report.classification}, sequence ${report.database?.sequence}\n`);
  } catch (err) {
    fail(err, !!opts.json);
  }
});

roots(
  oauth
    .command('replace')
    .description('set the OAuth state aside (kept, never deleted) and create a fresh, empty one: every connector is registered and approved again')
    .requiredOption('--reason <text>', 'why it is replaced (recorded)'),
).action((opts: { home: string; hostState: string; reason: string; json?: boolean }) => {
  try {
    const report = replaceOAuthState({ home: opts.home, hostState: opts.hostState, reason: opts.reason });
    out(report, !!opts.json, () => `OAuth state replaced: incarnation ${report.incarnation}\nkept aside:\n${report.superseded.map((p) => `  ${p}`).join('\n')}\n`);
  } catch (err) {
    fail(err, !!opts.json);
  }
});

// ── replacing a service from a recovery checkpoint (stopped services only) ──

/** Write a report or record once: owner-only, exclusive, never over an existing file. */
function writeRecord(path: string, value: unknown): void {
  if (!isAbsolute(path)) throw Object.assign(new Error('a record path is absolute'), { code: 'ORK_VALIDATION' });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

maintenance
  .command('fence')
  .description('fence a stopped service a restore replaces: it never starts or is maintained again (recorded in its host state)')
  .requiredOption('--home <dir>', 'the former service home (canonical absolute path)')
  .requiredOption('--host-state <dir>', 'the former protected host state (canonical absolute path)')
  .requiredOption('--mode <mode>', 'planned (refuses unless every accepted change is checkpointed) or catastrophic')
  .requiredOption('--reason <text>', 'why it is replaced (recorded)')
  .option('--out <path>', 'also write the fence record here (a new file), to carry to the restoring host')
  .option('--json', 'machine-readable output')
  .action((opts: { home: string; hostState: string; mode: string; reason: string; out?: string; json?: boolean }) => {
    try {
      if (opts.mode !== 'planned' && opts.mode !== 'catastrophic') throw Object.assign(new Error('--mode is planned or catastrophic'), { code: 'ORK_VALIDATION' });
      const fence = fenceService({ home: opts.home, hostState: opts.hostState }, { mode: opts.mode, reason: opts.reason });
      const { alreadyFenced, ...record } = fence;
      if (opts.out !== undefined) writeRecord(opts.out, record);
      out(fence, !!opts.json, () =>
        `${alreadyFenced ? 'already fenced' : 'fenced'}: service ${fence.serviceId} (${fence.mode}) at ${fence.fencedAt}\n` +
          (fence.graphs ?? []).map((g) => `  ${g.graphId}: ${g.covered ? 'covered' : 'NOT covered'} by ${g.lastCheckpoint?.checkpointId ?? 'no checkpoint'}\n`).join(''),
      );
    } catch (err) {
      fail(err, !!opts.json);
    }
  });

const restore = maintenance.command('restore').description('restore a service from its private recovery checkpoints into a fresh home (manual, stopped service)');

/** The restoring service's configuration: its roots, Git, identity, and the GitHub transport retrieval uses. */
function restoreConfig(path: string, needTransport: boolean) {
  const config = loadServeConfig(path);
  const runner = serviceHostPath();
  if (runner === null) throw Object.assign(new Error("this artifact's native runner is missing"), { code: 'ORK_RUNNER_UNAVAILABLE' });
  const runtime = { runner, git: config.git, identity: config.identity };
  if (!needTransport) return { config, runtime, transport: null };
  const transport = configuredTransport(config);
  if (transport === null) {
    throw Object.assign(new Error('restore retrieves from GitHub through the configured App and publication host; the configuration names neither'), { code: 'ORK_CONFIG' });
  }
  return { config, runtime, transport };
}

/** `<repository ID>:<installation ID>:<refs/heads/…>[@<checkpoint ID>]` */
function parseSource(value: string, previous: RecoverySource[] = []): RecoverySource[] {
  const at = value.lastIndexOf('@');
  const [body, checkpointId] = at < 0 ? [value, undefined] : [value.slice(0, at), value.slice(at + 1)];
  const [repositoryId, installationId, ...ref] = body.split(':');
  return [...previous, { repositoryId: repositoryId ?? '', installationId: installationId ?? '', ref: ref.join(':'), ...(checkpointId === undefined ? {} : { checkpointId }) }];
}

restore
  .command('select')
  .description('fetch and verify the last complete checkpoint of each recovery target into a private empty workspace; writes selection.json there')
  .requiredOption('--config <file>', "the restoring service's configuration (absolute path)")
  .requiredOption('--workspace <dir>', 'a private, empty directory outside the service home (canonical absolute path)')
  .requiredOption('--source <spec>', '<recovery repository ID>:<installation ID>:<refs/heads/…>[@<checkpoint ID>], once per graph', parseSource)
  .option('--expect-service <id>', 'refuse checkpoints of any other service')
  .option('--json', 'machine-readable output')
  .action(async (opts: { config: string; workspace: string; source: RecoverySource[]; expectService?: string; json?: boolean }) => {
    try {
      const { runtime, transport } = restoreConfig(opts.config, true);
      const selection = await selectCheckpoint({ ...runtime, ...transport! }, { workspace: opts.workspace, sources: opts.source, ...(opts.expectService === undefined ? {} : { expectServiceId: opts.expectService }) });
      out(selection, !!opts.json, () =>
        `selected for service ${selection.serviceId}:\n` +
          selection.graphs.map((g) => `  ${g.graphId}: checkpoint ${g.checkpointId} (${g.checkpointCreatedAt}) at ${g.graph.revision.slice(0, 12)}, sequence ${g.capturedSequence}\n`).join('') +
          `verified manifest: ${opts.workspace}/selection.json\n`,
      );
    } catch (err) {
      fail(err, !!opts.json);
    }
  });

restore
  .command('stage')
  .description("stage a verified selection into the configuration's empty home and host state: inactive until activated")
  .requiredOption('--config <file>', "the restoring service's configuration (absolute path); its home and host state must be empty")
  .requiredOption('--workspace <dir>', 'the workspace `restore select` verified')
  .option('--report <path>', 'also write the stage report here (a new file)')
  .option('--json', 'machine-readable output')
  .action(async (opts: { config: string; workspace: string; report?: string; json?: boolean }) => {
    try {
      const { config, runtime, transport } = restoreConfig(opts.config, true);
      const report = await stageRestore({ ...runtime, ...transport! }, { home: config.home, hostState: config.hostState, workspace: opts.workspace });
      if (opts.report !== undefined) writeRecord(opts.report, report);
      out(report, !!opts.json, () =>
        `restore ${report.restoreId} staged for service ${report.serviceId} (${report.complete ? 'complete' : 'INCOMPLETE'}), inactive:\n` +
          report.graphs.map((g) => `  ${g.graphId}: ${g.outcome}${g.reason === undefined ? '' : ` (${g.reason})`}\n`).join(''),
      );
      if (!report.complete) process.exit(1);
    } catch (err) {
      fail(err, !!opts.json);
    }
  });

restore
  .command('activate')
  .description('make a staged restore the authority, with fresh generations, once the former service is fenced or declared lost')
  .requiredOption('--config <file>', "the restoring service's configuration (absolute path)")
  .option('--fence <file>', "the former service's fence record (`maintenance fence --out`)")
  .option('--former-lost <reason>', 'declare the former service and its storage permanently gone')
  .option('--accept-loss', 'accept the loss of any change after each graph\'s restored checkpoint (catastrophic recovery)')
  .option('--report <path>', 'also write the activation report here (a new file)')
  .option('--json', 'machine-readable output')
  .action(async (opts: { config: string; fence?: string; formerLost?: string; acceptLoss?: boolean; report?: string; json?: boolean }) => {
    try {
      if ((opts.fence === undefined) === (opts.formerLost === undefined)) {
        throw Object.assign(new Error('name exactly one of --fence <file> or --former-lost <reason>'), { code: 'ORK_VALIDATION' });
      }
      const { config, runtime } = restoreConfig(opts.config, false);
      const former = opts.fence !== undefined ? { fence: JSON.parse(readFileSync(opts.fence, 'utf8')) as ServiceFence } : { lost: { reason: opts.formerLost! } };
      const report = await activateRestore(runtime, { home: config.home, hostState: config.hostState, former, acceptLoss: opts.acceptLoss === true });
      if (opts.report !== undefined) writeRecord(opts.report, report);
      out(report, !!opts.json, () =>
        `restore ${report.restoreId} activated (${report.mode}) for service ${report.serviceId}:\n` +
          report.graphs.map((g) => `  ${g.graphId}: active, fresh generation, head ${g.acceptedHead.slice(0, 12)}\n`).join('') +
          report.loss.map((l) => `  ${l.statement}\n`).join('') +
          `next:\n${report.next.map((n) => `  - ${n}\n`).join('')}`,
      );
    } catch (err) {
      fail(err, !!opts.json);
    }
  });

program
  .command('serve')
  .description('run the service from its configuration; SIGTERM drains it gracefully')
  .requiredOption('--config <file>', 'the configuration file (absolute path; owner-controlled)')
  .action(async (opts: { config: string }) => {
    let config;
    try {
      config = loadServeConfig(opts.config);
    } catch (err) {
      fail(err, false);
    }
    const write = (record: ServeLogRecord): void => {
      process.stdout.write(`${JSON.stringify(record)}\n`);
    };
    let running;
    try {
      running = serve({ config, log: write });
    } catch (err) {
      fail(err, false);
    }
    let signalled = false;
    const shutdown = (signal: string): void => {
      if (signalled) return; // a stop is already draining; the supervisor's timeout is the backstop
      signalled = true;
      write({ at: new Date().toISOString(), source: 'serve', event: 'signal', signal });
      void running.stop().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGHUP', () => undefined);
    await running.firstAttempt;
  });

program
  .command('config')
  .description('the service configuration')
  .command('check')
  .description('validate a configuration and this artifact without starting anything')
  .requiredOption('--config <file>', 'the configuration file (absolute path)')
  .option('--json', 'machine-readable output')
  .action((opts: { config: string; json?: boolean }) => {
    try {
      const config = loadServeConfig(opts.config);
      const identity = artifactIdentity();
      const refusals = preStartRefusals(identity);
      const report = {
        ok: refusals.length === 0,
        build: artifactBuild(),
        packaged: identity.manifest !== null,
        refusals,
        config: { ...config, ...(config.github === undefined ? {} : { github: { ...config.github, privateKey: 'not read by check' } }) },
      };
      out(report, !!opts.json, () =>
        `${report.ok ? 'ok' : 'not startable'}: build ${report.build.id}${report.packaged ? ' (packaged)' : ' (checkout)'}\n` +
          refusals.map((r) => `  ${r.code}: ${r.message}\n`).join(''),
      );
      if (!report.ok) process.exit(1);
    } catch (err) {
      fail(err, !!opts.json);
    }
  });

program
  .command('artifact')
  .description('this packaged artifact')
  .command('verify')
  .description("re-hash this artifact's files against its manifest")
  .option('--json', 'machine-readable output')
  .action((opts: { json?: boolean }) => {
    try {
      const identity = artifactIdentity();
      if (identity.root === null || identity.manifest === null) {
        throw Object.assign(new Error('this is not a packaged artifact: no artifact manifest beside its build manifest'), { code: 'ORK_NOT_FOUND' });
      }
      const problems = verifyArtifact(identity.root, identity.manifest);
      const report = { ok: problems.length === 0, buildId: identity.manifest.buildId, root: identity.root, files: identity.manifest.files.length, problems };
      out(report, !!opts.json, () => `${report.ok ? 'intact' : 'MODIFIED'}: ${report.files} files, build ${report.buildId}\n${problems.map((p) => `  ${p}\n`).join('')}`);
      if (!report.ok) process.exit(1);
    } catch (err) {
      fail(err, !!opts.json);
    }
  });

await program.parseAsync(process.argv);
