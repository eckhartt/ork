import { isAbsolute, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import { fail, printJson } from './ui.js';

/**
 * `ork admin keys …` — the API service's named-key administration
 * (specification `01M44SZ5ZZ` §3) — and `ork admin graphs …`, its explicit
 * GitHub repository registration (§2).
 *
 * A thin client of the service's private administrator socket: the service
 * checks who is calling from the kernel, not from anything sent here, and
 * keeps every record. The host-state directory is named explicitly; there is
 * no default, so a command never reaches a service it was not pointed at.
 *
 * `issue` and `rotate` print the new key's secret exactly once. It is never
 * shown again — not by `list`, not by the service's logs or audit.
 */

interface KeyRecordView {
  credentialId: string;
  actorId: string;
  name: string;
  tier: string;
  issuedAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  replaces: string | null;
  replacedBy: string | null;
  token?: string;
}

const socketFor = (hostState: string): string => join(isAbsolute(hostState) ? hostState : resolve(hostState), ADMIN_SOCKET_NAME);

async function call(opts: { hostState: string; json?: boolean }, command: AdminCommand, args: Record<string, unknown>) {
  try {
    return await adminRequest(socketFor(opts.hostState), command, args);
  } catch (err) {
    const details = (err as { details?: Record<string, unknown> }).details;
    if (details !== undefined && !opts.json) process.stderr.write(`details: ${JSON.stringify(details)}\n`);
    return fail((err as Error).message, !!opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
  }
}

interface GraphRegistrationView {
  graphId: string;
  repositoryId: string;
  displayOwner: string;
  displayName: string;
  lifecycle: string;
  lifecycleReason: string | null;
  accessState: string;
  accessReason: string | null;
  verificationHealth: string;
  verificationReason: string | null;
  importId: string;
}

function graphLine(g: GraphRegistrationView): string {
  const access = g.accessState === 'suspended' ? `suspended (${g.accessReason})` : 'connected';
  const health = g.verificationHealth === 'degraded' ? `, verification degraded (${g.verificationReason})` : '';
  const lifecycle = g.lifecycleReason === null ? g.lifecycle : `${g.lifecycle} (${g.lifecycleReason})`;
  return `${g.graphId}  github:${g.repositoryId} ${g.displayOwner}/${g.displayName}  ${lifecycle}, ${access}${health}`;
}

function keyLine(k: KeyRecordView): string {
  const state = k.revokedAt === null ? 'active' : `revoked (${k.revokedReason})`;
  return `${k.name.padEnd(20)} ${k.tier.padEnd(10)} ${k.credentialId}  ${state}`;
}

function revealOnce(k: KeyRecordView, verb: string): string {
  return (
    `${verb} key ${k.name} (${k.tier}), credential ${k.credentialId}, actor ${k.actorId}\n` +
    `secret — shown once, store it now in the client's credential store:\n${k.token}\n`
  );
}

export function registerAdminCommands(program: Command): void {
  const admin = program.command('admin').description("administer the Ork API service through its private local socket");
  const keys = admin.command('keys').description('named read-only and read/write data keys');
  const hostState = ['--host-state <dir>', "the service's protected host-state directory (holds the admin socket)"] as const;

  keys
    .command('issue <name>')
    .description('issue a named key; its secret is shown once')
    .requiredOption(...hostState)
    .requiredOption('--tier <tier>', 'read or read-write')
    .option('--json', 'machine-readable output')
    .action(async (name: string, opts: { hostState: string; tier: string; json?: boolean }) => {
      const key = (await call(opts, 'keys.issue', { name, tier: opts.tier })) as KeyRecordView;
      if (opts.json) printJson(key);
      else process.stdout.write(revealOnce(key, 'issued'));
    });

  keys
    .command('list')
    .description('every key, revoked ones included; never a secret')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'keys.list', {})) as { keys: KeyRecordView[] };
      if (opts.json) printJson(result);
      else process.stdout.write(result.keys.length === 0 ? 'no keys\n' : `${result.keys.map(keyLine).join('\n')}\n`);
    });

  keys
    .command('revoke <key>')
    .description('revoke a key by credential ID or name')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (key: string, opts: { hostState: string; json?: boolean }) => {
      const revoked = (await call(opts, 'keys.revoke', { key })) as KeyRecordView;
      if (opts.json) printJson(revoked);
      else process.stdout.write(`revoked ${keyLine(revoked)}\n`);
    });

  keys
    .command('rotate <key>')
    .description('replace a key for the same principal and revoke the old one; --tier read narrows')
    .requiredOption(...hostState)
    .option('--tier <tier>', 'the replacement tier: the same or narrower, never broader')
    .option('--json', 'machine-readable output')
    .action(async (key: string, opts: { hostState: string; tier?: string; json?: boolean }) => {
      const rotated = (await call(opts, 'keys.rotate', opts.tier === undefined ? { key } : { key, tier: opts.tier })) as KeyRecordView & {
        revoked: KeyRecordView;
      };
      if (opts.json) printJson(rotated);
      else process.stdout.write(`${revealOnce(rotated, 'rotated')}revoked ${keyLine(rotated.revoked)}\n`);
    });

  const graphs = admin.command('graphs').description('explicit GitHub repository registration; App access alone enrolls nothing');

  graphs
    .command('list')
    .description('every registration, with lifecycle, access and verification health')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'graphs.list', {})) as { graphs: GraphRegistrationView[] };
      if (opts.json) printJson(result);
      else process.stdout.write(result.graphs.length === 0 ? 'no registered graphs\n' : `${result.graphs.map(graphLine).join('\n')}\n`);
    });

  graphs
    .command('register [repository]')
    .description('register owner/name (or a repository ID) as a new graph, or resume one by --import-id; ends verified')
    .requiredOption(...hostState)
    .option('--import-id <id>', 'resume the interrupted registration that reserved this import ID')
    .option('--publication-ref <ref>', 'publish graph history to this branch ref of the registered repository')
    .option('--publish-public', 'allow publication to a public repository')
    .option('--recovery-repository <repository>', 'the private repository for recovery checkpoints')
    .option('--recovery-ref <ref>', 'the branch ref for recovery checkpoints')
    .option('--json', 'machine-readable output')
    .action(
      async (
        repository: string | undefined,
        opts: {
          hostState: string;
          importId?: string;
          publicationRef?: string;
          publishPublic?: boolean;
          recoveryRepository?: string;
          recoveryRef?: string;
          json?: boolean;
        },
      ) => {
        const args: Record<string, unknown> = {};
        if (repository !== undefined) args.repository = repository;
        if (opts.importId !== undefined) args.importId = opts.importId;
        if (opts.publicationRef !== undefined) args.publicationRef = opts.publicationRef;
        if (opts.publishPublic) args.publishPublic = true;
        if (opts.recoveryRepository !== undefined) args.recoveryRepository = opts.recoveryRepository;
        if (opts.recoveryRef !== undefined) args.recoveryRef = opts.recoveryRef;
        const report = (await call(opts, 'graphs.register', args)) as {
          registration: GraphRegistrationView;
          keyCoverage: { statement: string };
        };
        if (opts.json) printJson(report);
        else process.stdout.write(`registered ${graphLine(report.registration)}\nimport ${report.registration.importId}\n${report.keyCoverage.statement}\n`);
      },
    );

  for (const [verb, command, describe] of [
    ['activate', 'graphs.activate', 'activate a verified graph with no previous authority, under a fresh generation'],
    ['disconnect', 'graphs.disconnect', "suspend a graph's access; its identity, content and history are kept"],
  ] as const) {
    graphs
      .command(`${verb} <graphId>`)
      .description(describe)
      .requiredOption(...hostState)
      .option('--json', 'machine-readable output')
      .action(async (graphId: string, opts: { hostState: string; json?: boolean }) => {
        const result = (await call(opts, command, { graph: graphId })) as GraphRegistrationView | { registration: GraphRegistrationView };
        if (opts.json) printJson(result);
        else process.stdout.write(`${verb}d ${graphLine('registration' in result ? result.registration : result)}\n`);
      });
  }

  graphs
    .command('reconnect <graphId>')
    .description('restore a suspended graph after a fresh check of the same repository; never imports or rebinds')
    .requiredOption(...hostState)
    .option('--repository <repository>', 'assert the repository (it must be the registered one)')
    .option('--json', 'machine-readable output')
    .action(async (graphId: string, opts: { hostState: string; repository?: string; json?: boolean }) => {
      const view = (await call(opts, 'graphs.reconnect', opts.repository === undefined ? { graph: graphId } : { graph: graphId, repository: opts.repository })) as GraphRegistrationView;
      if (opts.json) printJson(view);
      else process.stdout.write(`reconnected ${graphLine(view)}\n`);
    });

  graphs
    .command('verify [graphId]')
    .description("check registrations' GitHub App access now (the background check's pass)")
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (graphId: string | undefined, opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'graphs.verify', graphId === undefined ? {} : { graph: graphId })) as {
        outcomes: Array<{ graphId: string; evidence: string; reason?: string; changed: string[] }>;
      };
      if (opts.json) printJson(result);
      else
        process.stdout.write(
          result.outcomes.length === 0
            ? 'nothing to verify\n'
            : `${result.outcomes.map((o) => `${o.graphId}  ${o.evidence}${o.reason ? ` (${o.reason})` : ''}${o.changed.length ? `  changed: ${o.changed.join(', ')}` : ''}`).join('\n')}\n`,
        );
    });
}
