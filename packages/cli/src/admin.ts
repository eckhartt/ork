import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import { fail, printJson } from './ui.js';

/**
 * `ork admin keys …` — the API service's named-key administration
 * (specification `01M44SZ5ZZ` §3) — `ork admin graphs …`, its explicit
 * GitHub repository registration (§2) — and `ork admin oauth …`, its OAuth
 * connector: manual client registration, the owner's list of pending
 * authorization requests, approving or denying one exact request, and
 * grant revocation (§3).
 *
 * A thin client of the service's private administrator socket: the service
 * checks who is calling from the kernel, not from anything sent here, and
 * keeps every record. The host-state directory is named explicitly; there is
 * no default, so a command never reaches a service it was not pointed at.
 *
 * `issue` and `rotate` print the new key's secret exactly once. It is never
 * shown again — not by `list`, not by the service's logs or audit. Likewise
 * `oauth approve` prints the one-time approval code for that request only.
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

async function call(opts: { hostState: string; json?: boolean }, command: AdminCommand, args: Record<string, unknown>, timeoutMs?: number) {
  try {
    return await adminRequest(socketFor(opts.hostState), command, args, timeoutMs === undefined ? {} : { timeoutMs });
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
  releasedAt?: string | null;
}

function graphLine(g: GraphRegistrationView): string {
  const access = g.accessState === 'suspended' ? `suspended (${g.accessReason})` : 'connected';
  const health = g.verificationHealth === 'degraded' ? `, verification degraded (${g.verificationReason})` : '';
  const lifecycle = g.lifecycleReason === null ? g.lifecycle : `${g.lifecycle} (${g.lifecycleReason})`;
  const released = g.releasedAt == null ? '' : `, released ${g.releasedAt}`;
  return `${g.graphId}  github:${g.repositoryId} ${g.displayOwner}/${g.displayName}  ${lifecycle}, ${access}${health}${released}`;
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

  registerHandoverCommands(graphs, hostState);
  registerOAuthCommands(admin, hostState);
  registerOperatingCommands(admin, hostState);
}

/** Long administrator commands: an import verifies a whole history, so the answer may take minutes. */
const IMPORT_TIMEOUT_MS = 30 * 60_000;
const ACTIVATE_TIMEOUT_MS = 10 * 60_000;

const readJsonFile = (path: string, what: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (err) {
    throw Object.assign(new Error(`${what} ${path} is not readable JSON: ${(err as Error).message}`), { code: 'ORK_VALIDATION' });
  }
};

/** Write a record to a new file only: the abandon proof is carried to the laptop, never overwritten. */
const writeNewFile = (path: string, value: unknown): void => {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
};

interface ImportHistoryOptions {
  hostState: string;
  capture: string;
  importId?: string;
  publicationRef?: string;
  publishPublic?: boolean;
  recoveryRepository?: string;
  recoveryRef?: string;
  json?: boolean;
}

/**
 * `ork admin graphs import-history | activate-import | abandon-import |
 * release-abandoned` — the server half of the stopped-service cutover
 * (specification `01M44SZ5ZZ` §10). The capture directory is named by its
 * absolute path on the server host (the operator copies it there); the fence
 * record is the file the laptop's `ork handover fence` wrote; the abandon
 * answer is written to a new file for the laptop's `ork handover
 * resume-original`. `release-abandoned` is the maintenance before another
 * attempt: it frees the repository from an abandoned import, which stays
 * abandoned, so a new `import-history` may reserve it as a new graph.
 */
function registerHandoverCommands(graphs: Command, hostState: readonly [string, string]): void {
  graphs
    .command('import-history [repository]')
    .description('stage and verify a captured local history as an inactive graph, or resume one by --import-id; never activates')
    .requiredOption(...hostState)
    .requiredOption('--capture <dir>', 'the capture directory (manifest.json + history.bundle), absolute path on this host')
    .option('--import-id <id>', 'resume the import that reserved this ID, with the same capture')
    .option('--publication-ref <ref>', 'publish graph history to this branch ref once active')
    .option('--publish-public', 'allow publication to a public repository')
    .option('--recovery-repository <repository>', 'the private repository for recovery checkpoints (only when the import is reserved)')
    .option('--recovery-ref <ref>', 'the branch ref for recovery checkpoints')
    .option('--json', 'machine-readable output')
    .action(async (repository: string | undefined, opts: ImportHistoryOptions) => {
      const args: Record<string, unknown> = { capture: opts.capture };
      if (repository !== undefined) args.repository = repository;
      if (opts.importId !== undefined) args.importId = opts.importId;
      if (opts.publicationRef !== undefined) args.publicationRef = opts.publicationRef;
      if (opts.publishPublic) args.publishPublic = true;
      if (opts.recoveryRepository !== undefined) args.recoveryRepository = opts.recoveryRepository;
      if (opts.recoveryRef !== undefined) args.recoveryRef = opts.recoveryRef;
      const report = (await call(opts, 'graphs.importHistory', args, IMPORT_TIMEOUT_MS)) as {
        registration: GraphRegistrationView;
        manifestDigest: string;
        verification: { candidateHead: string };
        inactive: { statement: string };
      };
      if (opts.json) printJson(report);
      else
        process.stdout.write(
          `verified ${graphLine(report.registration)}\nimport ${report.registration.importId}  capture ${report.manifestDigest.slice(0, 12)}  candidate ${report.verification.candidateHead}\n${report.inactive.statement}\n`,
        );
    });

  graphs
    .command('activate-import <graphId>')
    .description("activate a verified import once the laptop's former copy is fenced and routed: fresh generation, active lifecycle, one transaction")
    .requiredOption(...hostState)
    .requiredOption('--capture <dir>', 'the capture the import is bound to, absolute path on this host')
    .requiredOption('--fence <file>', 'the fence record `ork handover fence` wrote on the laptop')
    .option('--json', 'machine-readable output')
    .action(async (graphId: string, opts: { hostState: string; capture: string; fence: string; json?: boolean }) => {
      let fence: unknown;
      try {
        fence = readJsonFile(opts.fence, 'the fence record');
      } catch (err) {
        return fail((err as Error).message, !!opts.json, 'ORK_VALIDATION');
      }
      const report = (await call(opts, 'graphs.activateImport', { graph: graphId, capture: opts.capture, fence }, ACTIVATE_TIMEOUT_MS)) as {
        registration: GraphRegistrationView;
        generation: string;
        acceptedHead: string;
      };
      if (opts.json) printJson(report);
      else process.stdout.write(`activated ${graphLine(report.registration)}\naccepted head ${report.acceptedHead}; fresh generation issued\n`);
    });

  graphs
    .command('abandon-import <graphId>')
    .description('before activation only: end a verified import for good, so the laptop may resume its original authority')
    .requiredOption(...hostState)
    .option('--reason <text>', 'why (recorded)')
    .option('--out <file>', 'write the abandon record (the proof the laptop needs) to this new file')
    .option('--json', 'machine-readable output')
    .action(async (graphId: string, opts: { hostState: string; reason?: string; out?: string; json?: boolean }) => {
      const proof = await call(opts, 'graphs.abandonImport', opts.reason === undefined ? { graph: graphId } : { graph: graphId, reason: opts.reason });
      if (opts.out !== undefined) {
        try {
          writeNewFile(opts.out, proof);
        } catch (err) {
          return fail(`the import is abandoned, but ${opts.out} could not be written: ${(err as Error).message}; rerun to read the record again`, !!opts.json, 'ORK_IO');
        }
      }
      if (opts.json) printJson(proof);
      else process.stdout.write(`abandoned import of ${graphId}: it never activated and never will${opts.out === undefined ? '' : `; proof written to ${opts.out}`}\n`);
    });

  graphs
    .command('release-abandoned <graphId>')
    .description('maintenance before another attempt: free the repository from an abandoned, never-activated import (which stays abandoned for good)')
    .requiredOption(...hostState)
    .option('--reason <text>', 'why (recorded)')
    .option('--json', 'machine-readable output')
    .action(async (graphId: string, opts: { hostState: string; reason?: string; json?: boolean }) => {
      const record = (await call(opts, 'graphs.releaseAbandoned', opts.reason === undefined ? { graph: graphId } : { graph: graphId, reason: opts.reason })) as {
        repositoryId: string;
        importId: string;
        releasedAt: string;
      };
      if (opts.json) printJson(record);
      else
        process.stdout.write(
          `released abandoned import ${record.importId} (graph ${graphId}) from repository ${record.repositoryId} at ${record.releasedAt}; it stays abandoned.\n` +
            'another attempt is a new import-history of the repository, from a fresh capture after the laptop resumed its original authority\n',
        );
    });
}

/**
 * `ork admin service status` — the running service's full diagnosis and
 * readiness — and `ork admin publication status|resume <graphId>`: a
 * graph's publication state, and the audited resume of a publication paused
 * on divergence, once the administrator has reconciled it by hand
 * (specification `01M44SZ5ZZ` §9, §11). Resume adopts nothing: the next
 * attempt inspects the remote afresh and pauses again unless it is a
 * fast-forward of the accepted history.
 */
function registerOperatingCommands(admin: Command, hostState: readonly [string, string]): void {
  admin
    .command('service')
    .description('the running service')
    .command('status')
    .description('readiness, epoch, artifact/runtime identities and the full diagnosis; never a secret')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'service.status', {})) as {
        readiness: { ready: boolean; state: string; reasons: string[] };
        epoch: string;
        build: { id: string; label: string };
        git: string;
        diagnosis: { graphs: Record<string, { state: string; generation: string; acceptedHead: string }> };
      };
      if (opts.json) {
        printJson(result);
        return;
      }
      const r = result.readiness;
      process.stdout.write(
        `${r.ready ? 'ready' : `not ready: ${r.state}${r.reasons.length ? ` (${r.reasons.join(', ')})` : ''}`}\n` +
          `epoch ${result.epoch}, build ${result.build.id} (${result.build.label}), ${result.git}\n` +
          Object.entries(result.diagnosis.graphs)
            .map(([id, g]) => `${id}  ${g.state}  head ${g.acceptedHead.slice(0, 12)}\n`)
            .join(''),
      );
    });

  const publication = admin.command('publication').description("a graph's automatic publication to its configured GitHub ref");
  for (const [verb, command, description] of [
    ['status', 'publication.status', "the graph's publication state: accepted, target and verified published revisions"],
    ['resume', 'publication.resume', 'resume a publication paused on divergence, after reconciling it by hand (audited)'],
  ] as const) {
    publication
      .command(`${verb} <graphId>`)
      .description(description)
      .requiredOption(...hostState)
      .option('--json', 'machine-readable output')
      .action(async (graphId: string, opts: { hostState: string; json?: boolean }) => {
        const result = (await call(opts, command, { graph: graphId })) as {
          status: { state: string; ref: string | null; acceptedRevision: string | null; publishedRevision: string | null; reason?: string };
        };
        if (opts.json) printJson(result);
        else {
          const st = result.status;
          process.stdout.write(
            `${graphId}  ${st.state}${st.reason ? ` (${st.reason})` : ''}  ref ${st.ref ?? 'none'}  ` +
              `accepted ${st.acceptedRevision?.slice(0, 12) ?? '-'}  published ${st.publishedRevision?.slice(0, 12) ?? '-'}\n`,
          );
        }
      });
  }
}

interface OAuthClientView {
  clientId: string;
  actorId: string;
  name: string;
  redirectUris: string[];
  registeredAt: string;
  revokedAt: string | null;
}

interface PendingRequestView {
  requestId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  state: string;
}

interface OAuthGrantView {
  grantId: string;
  clientId: string;
  clientName: string;
  actorId: string;
  tier: string;
  grantedAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

const clientLine = (c: OAuthClientView): string =>
  `${c.name.padEnd(20)} ${c.clientId}  ${c.revokedAt === null ? 'active' : `revoked ${c.revokedAt}`}\n${c.redirectUris.map((u) => `    redirect ${u}`).join('\n')}`;

const pendingBlock = (p: PendingRequestView): string =>
  [
    `${p.requestId}  ${p.state}`,
    `    client    ${p.clientName} (${p.clientId})`,
    `    redirect  ${p.redirectUri}`,
    `    resource  ${p.resource}`,
    `    scopes    ${p.scopes.join(' ')}`,
    `    expires   ${p.expiresAt}`,
  ].join('\n');

const grantLine = (g: OAuthGrantView): string =>
  `${g.grantId}  ${g.clientName.padEnd(16)} ${g.tier.padEnd(10)} ${g.revokedAt === null ? 'active' : `revoked (${g.revokedReason})`}`;

function registerOAuthCommands(admin: Command, hostState: readonly [string, string]): void {
  const oauth = admin.command('oauth').description("the OAuth connector: clients, the owner's approval of one exact request, and grants");
  const clients = oauth.command('clients').description('manually registered public clients (no dynamic registration)');

  clients
    .command('register <name>')
    .description('register a public client with its exact redirect URIs')
    .requiredOption(...hostState)
    .requiredOption('--redirect <uri...>', 'each exact redirect URI the client may use')
    .option('--json', 'machine-readable output')
    .action(async (name: string, opts: { hostState: string; redirect: string[]; json?: boolean }) => {
      const client = (await call(opts, 'oauth.clients.register', { name, redirectUris: opts.redirect })) as OAuthClientView;
      if (opts.json) printJson(client);
      else process.stdout.write(`registered ${clientLine(client)}\n`);
    });

  clients
    .command('list')
    .description('every registered client, revoked ones included')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'oauth.clients.list', {})) as { clients: OAuthClientView[] };
      if (opts.json) printJson(result);
      else process.stdout.write(result.clients.length === 0 ? 'no clients\n' : `${result.clients.map(clientLine).join('\n')}\n`);
    });

  clients
    .command('revoke <client>')
    .description('revoke a client by ID or name, and every grant it holds')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (client: string, opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'oauth.clients.revoke', { client })) as { client: OAuthClientView; revokedGrants: string[] };
      if (opts.json) printJson(result);
      else process.stdout.write(`revoked ${clientLine(result.client)}\nrevoked grants: ${result.revokedGrants.length === 0 ? 'none' : result.revokedGrants.join(', ')}\n`);
    });

  oauth
    .command('pending')
    .description('authorization requests waiting for the owner, with client, redirect, resource, scopes and expiry')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'oauth.pending', {})) as { pending: PendingRequestView[] };
      if (opts.json) printJson(result);
      else process.stdout.write(result.pending.length === 0 ? 'no pending requests\n' : `${result.pending.map(pendingBlock).join('\n')}\n`);
    });

  oauth
    .command('approve <requestId>')
    .description("approve one exact pending request: prints its one-time approval code, for that request's login page only")
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (requestId: string, opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'oauth.approve', { request: requestId })) as { request: PendingRequestView; approvalCode: string; expiresAt: string };
      if (opts.json) printJson(result);
      else
        process.stdout.write(
          `${pendingBlock(result.request)}\n` +
            `approval code — shown once, valid once, for this request only, until ${result.expiresAt}:\n${result.approvalCode}\n`,
        );
    });

  oauth
    .command('deny <requestId>')
    .description('deny one pending request')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (requestId: string, opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'oauth.deny', { request: requestId })) as { request: PendingRequestView };
      if (opts.json) printJson(result);
      else process.stdout.write(`denied ${result.request.requestId}\n`);
    });

  const grants = oauth.command('grants').description("Ork grants: each connector authorization's actor, tier and revocation");

  grants
    .command('list')
    .description('every grant, revoked ones included; never a token')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'oauth.grants.list', {})) as { grants: OAuthGrantView[] };
      if (opts.json) printJson(result);
      else process.stdout.write(result.grants.length === 0 ? 'no grants\n' : `${result.grants.map(grantLine).join('\n')}\n`);
    });

  grants
    .command('revoke <grantId>')
    .description('revoke a grant: every carrier it issued is refused from now on')
    .requiredOption(...hostState)
    .option('--json', 'machine-readable output')
    .action(async (grantId: string, opts: { hostState: string; json?: boolean }) => {
      const result = (await call(opts, 'oauth.grants.revoke', { grant: grantId })) as { grant: OAuthGrantView };
      if (opts.json) printJson(result);
      else process.stdout.write(`revoked ${grantLine(result.grant)}\n`);
    });
}
