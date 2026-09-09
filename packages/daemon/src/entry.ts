import { OrkError } from '@ork/core';

/**
 * Conventions shared by this package's executable bodies (serve.ts,
 * initialize.ts, behind the runtime gates in main.ts and init.ts).
 * The chassis parses both of their outputs the same way, so "same as the
 * daemon" is kept structural here rather than copied between them.
 */

/** Repo root the way every entry takes it: --repo flag, else ORK_REPO, else cwd. */
export function repoRootFrom(args: string[]): string {
  const at = args.indexOf('--repo');
  return (at !== -1 ? args[at + 1] : undefined) ?? process.env.ORK_REPO ?? process.cwd();
}

/**
 * The machine-readable code for a startup failure: the store's typed code when
 * the error carries one, the generic ORK_DAEMON for everything else — a port
 * in use, an unexpected exception.
 */
export function failureCode(err: unknown): string {
  return err instanceof OrkError ? err.code : 'ORK_DAEMON';
}
