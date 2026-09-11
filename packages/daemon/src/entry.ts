import { OrkError } from '@ork/core';

/**
 * Conventions shared by this package's executable body (serve.ts, behind the
 * runtime gate in main.ts).
 */

/**
 * The checkout an invocation names: `--repo`, else `ORK_REPO`, else the working
 * directory. The same order the CLI uses (specification `01M21RJYQP`, decision
 * 3); for the daemon it is only ever a hint recorded in the diagnostics.
 */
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
