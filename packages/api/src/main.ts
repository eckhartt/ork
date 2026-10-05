#!/usr/bin/env bun
import { Command } from 'commander';
import {
  initializeOAuthState,
  inspectManagedState,
  inspectOAuthState,
  migrateInMaintenance,
  reenrollOAuthValidated,
  replaceOAuthState,
  type MaintenanceReport,
} from '@ork/core/managed-state';

/**
 * `ork-api` — stopped-service maintenance for the API server
 * (specification `01M44SZ5ZZ` §9).
 *
 * These commands run with the service stopped: each takes both ownership
 * locks first and refuses, naming the holders, if anything still holds them.
 * Paths are the canonical absolute paths the service was initialized with
 * (see this package's README); a symlinked or relocated root refuses.
 * Online key administration is `ork admin keys …`, through the running
 * service's private socket — not here. The OAuth connector's protected state
 * is created, inspected and replaced here (`maintenance oauth …`); its
 * clients, approvals and grants are online administration
 * (`ork admin oauth …`).
 */

const program = new Command();
program.name('ork-api').description('Ork API service maintenance (stopped service only)');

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

await program.parseAsync(process.argv);
