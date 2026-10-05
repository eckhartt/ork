import { isAbsolute, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { ADMIN_SOCKET_NAME, adminRequest, type AdminCommand } from '@ork/core/service-admin';
import { fail, printJson } from './ui.js';

/**
 * `ork admin keys …` — the API service's named-key administration
 * (specification `01M44SZ5ZZ` §3).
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
    return fail((err as Error).message, !!opts.json, (err as { code?: string }).code ?? 'ORK_ERROR');
  }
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
}
