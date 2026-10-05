import { MANIFEST_FORMAT, MIN_MANIFEST_FORMAT, SERVER_AUTHORITY_CAPABILITY, SERVER_MANIFEST_FORMAT, TAXONOMY_FORMAT } from './defaults.js';
import { ORK_GRAPH_FORMAT_UNSUPPORTED, ORK_MIGRATE_REQUIRED, ORK_SERVER_AUTHORITY_REQUIRED } from './protocol.js';
import { OrkError } from './types.js';

/**
 * What this build makes of a data branch's format stamp.
 *
 * The cutover splits the one refusal the format gate used to give into three
 * answers, because the remedies are three different things (specification
 * `01M21RJYQP`, decision 2's repository-state table):
 *
 * - **current** — the stamp is in range and the repository serves.
 * - **migrate-required** — the stamp is below the floor. The repository is
 *   intact, one command converts it, and until it does the handle answers
 *   `info`, `migration.status` and `migration.start` and nothing else.
 * - **unsupported** — the stamp is above the ceiling, or is not a format stamp
 *   at all. There is no command; the remedy is a newer build.
 *
 * A missing or non-numeric stamp lands in `unsupported` rather than in
 * `migrate-required`, deliberately. "Convert it" is advice that presumes the
 * thing is an ork data branch, and a manifest with no readable format is not
 * one this build may make that presumption about.
 */
export type FormatVerdict = 'current' | 'migrate-required' | 'unsupported';

export function classifyFormat(
  found: unknown,
  min = MIN_MANIFEST_FORMAT,
  max = MANIFEST_FORMAT,
): FormatVerdict {
  if (typeof found !== 'number' || !Number.isInteger(found)) return 'unsupported';
  if (found < min) return 'migrate-required';
  if (found > max) return 'unsupported';
  return 'current';
}

/**
 * The command that converts a branch at this stamp, named exactly.
 *
 * "Ordinary operations return `ORK_MIGRATE_REQUIRED` naming the command", and
 * *which* command depends on how far back the branch is: format 1 goes 1 → 2
 * → 3 through two tools in that order, because the taxonomy conversion is an
 * ordered earlier conversion and never a reinterpretation of format 1 as 3.
 * Printing only the second of the two would name a command that refuses.
 */
export function migrateCommandFor(found: unknown): string {
  const shared = 'ork migrate --shared-daemon';
  if (typeof found === 'number' && found < TAXONOMY_FORMAT) {
    return `ork migrate, then ${shared}`;
  }
  return shared;
}

/** The refusal an ordinary operation on a below-floor repository gets. */
export function migrateRequiredError(found: unknown, where?: string): OrkError {
  const at = where === undefined ? '' : ` (${where})`;
  return new OrkError(
    `this repository's data branch is format ${JSON.stringify(found)}${at}, and this build serves ` +
      `format ${MANIFEST_FORMAT}. it is not converted implicitly: run \`${migrateCommandFor(found)}\`. ` +
      'until then this repository answers only info and the migration operations',
    ORK_MIGRATE_REQUIRED,
  );
}

/** The refusal an operation on an above-ceiling repository gets. */
export function formatUnsupportedError(found: unknown, where?: string): OrkError {
  const at = where === undefined ? '' : ` (${where})`;
  return new OrkError(
    `this repository's data branch is format ${JSON.stringify(found)}${at}, which this build ` +
      `does not understand — it reads format ${MIN_MANIFEST_FORMAT} to ${MANIFEST_FORMAT}. ` +
      'a newer ork wrote it; run that installation rather than migrating backwards',
    ORK_GRAPH_FORMAT_UNSUPPORTED,
  );
}

/**
 * The verdict, or the error it implies. One call site's worth of the two
 * above, for every caller that only wants to proceed or throw.
 */
export function assertFormatServable(found: unknown, where?: string): void {
  const verdict = classifyFormat(found);
  if (verdict === 'migrate-required') throw migrateRequiredError(found, where);
  if (verdict === 'unsupported') throw formatUnsupportedError(found, where);
}

// ── the server-required format ───────────────────────────────────────────

/**
 * Who a server-authority graph belongs to: the stable service ID and the
 * server-minted graph ID its format-4 manifest records. Never a name, URL or
 * path, and never a secret.
 */
export interface ServerAuthority {
  serviceId: string;
  graphId: string;
}

/** A format-4 manifest, exactly as the server writes it. */
export interface ServerManifest {
  format: typeof SERVER_MANIFEST_FORMAT;
  requires: [typeof SERVER_AUTHORITY_CAPABILITY];
  authority: ServerAuthority;
}

export function serverManifest(authority: ServerAuthority): ServerManifest {
  return {
    format: SERVER_MANIFEST_FORMAT,
    requires: [SERVER_AUTHORITY_CAPABILITY],
    authority: { serviceId: authority.serviceId, graphId: authority.graphId },
  };
}

/** Whether a manifest declares that only a server authority may open it. */
export function requiresServerAuthority(manifest: unknown): boolean {
  const requires = (manifest as { requires?: unknown } | null)?.requires;
  return Array.isArray(requires) && requires.includes(SERVER_AUTHORITY_CAPABILITY);
}

/**
 * The refusal a local entrypoint gives a server-authority branch: route to
 * the service, never open it here. It says nothing about any other process —
 * the stamp refuses this opener; it does not fence a writer that is already
 * running.
 */
export function serverAuthorityRequiredError(where?: string): OrkError {
  const at = where === undefined ? '' : ` (${where})`;
  return new OrkError(
    `this data branch${at} is format ${SERVER_MANIFEST_FORMAT} and requires the ${SERVER_AUTHORITY_CAPABILITY} ` +
      'capability: its writer is an Ork API service. a local entrypoint does not open it — route to that service',
    ORK_SERVER_AUTHORITY_REQUIRED,
  );
}

/**
 * Check a manifest for the server authority opening it: exactly format 4,
 * requiring the server-authority capability, naming this service and graph.
 * Anything else refuses — a format-3 branch is not silently treated as a
 * server graph, and a manifest naming another service or graph is not this
 * graph, whatever its content.
 */
export function assertServerManifest(manifest: unknown, authority: ServerAuthority, where?: string): void {
  const at = where === undefined ? '' : ` (${where})`;
  const m = manifest as Partial<ServerManifest> | null;
  if (m?.format !== SERVER_MANIFEST_FORMAT || !requiresServerAuthority(m)) {
    throw new OrkError(
      `this data branch${at} is format ${JSON.stringify(m?.format)}, not a format-${SERVER_MANIFEST_FORMAT} server-authority graph`,
      ORK_GRAPH_FORMAT_UNSUPPORTED,
    );
  }
  if (m.authority?.serviceId !== authority.serviceId || m.authority?.graphId !== authority.graphId) {
    throw new OrkError(
      `this data branch${at} names another service or graph in its server-authority manifest; never adopted`,
      ORK_GRAPH_FORMAT_UNSUPPORTED,
    );
  }
}
