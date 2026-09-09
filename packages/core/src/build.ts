/**
 * Build identity: what one build is, and what happens when two artifacts
 * disagree about which one they are.
 *
 * Every shipped artifact of one build — the frontend, the CLI, the daemon and
 * the native chassis — carries the same manifest, minted once by
 * `scripts/build-manifest.mjs` and injected at build time. Ordinary work
 * between a client and a daemon requires exact equality of `id`
 * (specification `01M21RJYQP`, decision 4); there is no compatibility window
 * and no capability negotiation.
 *
 * This module is deliberately pure — no `node:` imports, no `process` — so the
 * webview can hold the same vocabulary as the daemon. Reading the manifest off
 * an artifact is `artifact.ts`, which is not browser-safe.
 */

/**
 * One build, said once.
 *
 * `id` is the identity and the only thing ever compared: a UUID minted at
 * build time, because a source revision is a property of the source and two
 * builds of one commit are still two builds. `revision` and `digest` answer
 * the reader's next question — which source, and was the tree dirty — and
 * `label` is for display and never for comparison.
 */
export interface BuildManifest {
  id: string;
  revision: string;
  digest: string;
  builtAt: string;
  label: string;
}

/**
 * The two names an unidentified artifact used to answer with, kept as literals
 * because refusing them by name is the contract: `dev` was the old runtime
 * fallback when nothing was injected, `unknown` is what a client that never
 * found a manifest reports. Neither is a build, and neither may open a
 * session.
 */
export const UNIDENTIFIED_BUILD_IDS: readonly string[] = ['dev', 'unknown'];

/**
 * The manifest an artifact that could not find its own reports. It is a
 * complete, well-formed manifest naming no build on purpose: every reader
 * downstream can print it, and the handshake refuses it by `id`.
 */
export const UNIDENTIFIED_BUILD: BuildManifest = {
  id: 'unknown',
  revision: 'unknown',
  digest: '',
  builtAt: '',
  label: 'unknown (no build manifest)',
};

/** Is this an actual build ID, as opposed to a literal `dev`/`unknown` or nothing? */
export function isIdentifiedBuild(id: string | null | undefined): id is string {
  return typeof id === 'string' && id !== '' && !UNIDENTIFIED_BUILD_IDS.includes(id);
}

/** Parse a manifest document; null for anything that is not one. */
export function parseBuildManifest(text: string): BuildManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return asBuildManifest(parsed);
}

/** Narrow an already-parsed value to a manifest, filling display fields in. */
export function asBuildManifest(value: unknown): BuildManifest | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || raw.id === '') return null;
  const str = (key: string, fallback: string) =>
    typeof raw[key] === 'string' ? (raw[key] as string) : fallback;
  const revision = str('revision', 'unknown');
  return {
    id: raw.id,
    revision,
    digest: str('digest', ''),
    builtAt: str('builtAt', ''),
    label: str('label', revision),
  };
}

/** The error code every build refusal carries, on the wire and in `--json`. */
export const ORK_BUILD_MISMATCH = 'ORK_BUILD_MISMATCH';

/** How one side of a mismatch names itself. */
export interface BuildParty {
  /** The build ID, or null when the far side never said. */
  build: string | null;
  /** Which artifact this is — `process.argv[1]`, an app bundle, a page URL. */
  script: string | null;
  /** The daemon's pid, where the party is a daemon. */
  pid?: number | null;
}

/** The machine-readable body of a refusal: both sides, and what to do. */
export interface BuildMismatchDetails {
  code: typeof ORK_BUILD_MISMATCH;
  daemon: BuildParty;
  client: BuildParty;
  /** The daemon's installation — the script the running daemon was spawned from. */
  installation: string | null;
  /** The recovery, one step per line, in the order they must happen. */
  recovery: string[];
}

/** `unknown` is a fact, not a blank: say which kind of nothing it is. */
const NAMELESS = 'unknown (names no build)';

const shown = (party: BuildParty): string =>
  `${party.build ?? NAMELESS}  ${party.script ?? 'unknown script'}` +
  (party.pid === null || party.pid === undefined ? '' : `  (pid ${party.pid})`);

/**
 * The recovery instructions, verbatim from the specification: stop, wait for
 * the drain, start again from the installation you meant to run.
 *
 * They name the daemon's installation because that is the fact that decides
 * which of the two copies on the machine has to go — the whole reason a
 * mismatch is confusing is that both sides look like "ork" from the terminal.
 */
export function buildRecovery(installation: string | null): string[] {
  return [
    'ork daemon stop',
    'wait for the daemon to finish draining',
    `ork daemon start from the installation you mean to run${
      installation === null ? '' : ` (the daemon now running came from ${installation})`
    }`,
  ];
}

/**
 * The human sentence for a refusal. One shape for every case — a differing
 * build, a client that names none, a daemon too old to have one — because the
 * reader's next move is the same in all three and the two lines above the
 * instructions are what tell them apart.
 */
export function buildMismatchMessage(daemon: BuildParty, client: BuildParty): string {
  const why = isIdentifiedBuild(client.build)
    ? isIdentifiedBuild(daemon.build)
      ? 'this client and the running daemon are different builds'
      : 'the running daemon names no build, so it cannot be one this client may talk to'
    : 'this client names no build, and an artifact with no build ID may not open a session';
  return (
    `${why}\n` +
    `  daemon  ${shown(daemon)}\n` +
    `  client  ${shown(client)}\n` +
    `recover by:\n` +
    buildRecovery(daemon.script ?? null)
      .map((step) => `  - ${step}`)
      .join('\n') +
    `\n${TODAY}`
  );
}

/**
 * Until the daemon lifecycle controls ship, the stop and start above are
 * performed by the app that owns the daemon.
 *
 * The three steps are the specification's, verbatim, and they are what an
 * agent branches on; this line is what a person does about them *today*. It
 * goes in the prose and not in `recovery`, so the machine-readable recovery
 * stays exactly the contract and this can be deleted the day the controls
 * exist.
 */
const TODAY =
  'today those two steps are: quit the ork app that spawned the daemon, ' +
  'then launch the one you mean to run';

/** The whole refusal: the sentence and the facts under it. */
export function buildMismatchDetails(
  daemon: BuildParty,
  client: BuildParty,
): BuildMismatchDetails {
  return {
    code: ORK_BUILD_MISMATCH,
    daemon,
    client,
    installation: daemon.script ?? null,
    recovery: buildRecovery(daemon.script ?? null),
  };
}

/**
 * Do these two artifacts belong to one build? Both must name a real build, and
 * the two names must be equal. Nothing here is a version comparison: there is
 * no ordering on build IDs and none is wanted.
 */
export function buildsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  return isIdentifiedBuild(a) && isIdentifiedBuild(b) && a === b;
}
