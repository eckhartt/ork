import { spawnSync } from 'node:child_process';
import { OrkError } from '@ork/core';
import { CREDENTIAL_SERVICE, checkCredentialAccount, type CredentialRef } from '@ork/core/remote';

/**
 * Key lookup through the OS credential store (specification `01M44SZ5ZZ` §8).
 *
 * A profile holds only a reference — the store's service name and an account
 * label. The key is read here, when a request needs it, and handed straight
 * to the RemoteClient's `Authorization` header. It is never written by Ork,
 * never logged, never put in a URL, an argument vector, the environment or a
 * diagnostic: the store's tool is given the *label* on its command line and
 * answers the key on its stdout.
 *
 * Ork does not store keys. The person puts the key in the store with the
 * platform's own tool (`secret-tool store`, `security add-generic-password`),
 * reading it from a prompt or stdin rather than a command line.
 */

export const ORK_CREDENTIAL_UNAVAILABLE = 'ORK_CREDENTIAL_UNAVAILABLE';

/** How a key is looked up: the platform tool, given only the reference. */
export interface CredentialLookup {
  (ref: CredentialRef): Promise<string>;
}

const LOOKUP_TIMEOUT_MS = 60_000;

/** The argv for the platform's lookup. No secret is ever in it. */
export function lookupCommand(ref: CredentialRef, platform: NodeJS.Platform = process.platform): string[] {
  const account = checkCredentialAccount(ref.account);
  if (ref.store !== 'os' || ref.service !== CREDENTIAL_SERVICE) {
    throw new OrkError('unsupported credential store reference', ORK_CREDENTIAL_UNAVAILABLE);
  }
  if (platform === 'linux') return ['secret-tool', 'lookup', 'service', ref.service, 'account', account];
  if (platform === 'darwin') return ['/usr/bin/security', 'find-generic-password', '-s', ref.service, '-a', account, '-w'];
  throw new OrkError(`no OS credential store is supported on ${platform}`, ORK_CREDENTIAL_UNAVAILABLE);
}

/** How to put a key in the store, for the message when it is missing. */
export function storeHint(ref: CredentialRef, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') {
    return `security add-generic-password -s ${ref.service} -a ${ref.account} -w   (it prompts for the key)`;
  }
  return `secret-tool store --label='ork ${ref.account}' service ${ref.service} account ${ref.account}   (it reads the key from the prompt)`;
}

/** Look a key up with the platform's tool. Refuses, without detail from the tool, when there is none. */
export const osCredentialLookup: CredentialLookup = async (ref) => {
  const [tool, ...args] = lookupCommand(ref);
  const run = spawnSync(tool!, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: LOOKUP_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  const key = run.status === 0 && typeof run.stdout === 'string' ? run.stdout.replace(/\r?\n$/, '') : '';
  if (key === '') {
    throw new OrkError(
      `no key is stored under credential reference '${ref.account}' (service '${ref.service}'); nothing was sent. ` +
        `store it with: ${storeHint(ref)}`,
      ORK_CREDENTIAL_UNAVAILABLE,
    );
  }
  return key;
};
