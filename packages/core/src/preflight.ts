/**
 * The runtime preflight, and deliberately the only leaf module in the tree:
 * it imports nothing, from this package or anywhere else.
 *
 * That is the whole point. Every shipped entry point (the daemon, the one-shot
 * init, the CLI) is a single-file esbuild bundle, and ESM evaluates a module's
 * imports before its own body — so an entry that checks the runtime in its
 * first statement has already run the store, its `node:` dependencies and, in
 * time, `bun:sqlite` by the time that statement executes. On the wrong runtime
 * the user sees a module-loader stack trace instead of "install Bun", which is
 * exactly the failure the runtime ruling (`01m21p31ya`) forbids.
 *
 * So the shape every entry takes is: import this file statically, check, print,
 * exit — and reach the real entry through a *dynamic* import that only happens
 * once the check passed. esbuild keeps a dynamic import of an internal module
 * lazily initialized when code splitting is off, so the bundle preserves the
 * ordering the source states.
 *
 * Nothing here may grow an import. A test asserts that.
 */

/** The minimum the runtime ruling fixed, and the version the spike verified. */
export const MIN_BUN = '1.4.2';

/** The typed code for "there is no usable Bun here", shared with the chassis. */
export const ORK_NO_BUN = 'ORK_NO_BUN';

/** The override that names the Bun to use, in the shim and in the chassis. */
export const BUN_OVERRIDE = 'ORK_BUN';

/** Its predecessor from the Node era, which nothing reads any more. */
export const STALE_OVERRIDE = 'ORK_NODE';

/**
 * `1.4.2` → `[1, 4, 2]`, ignoring anything after the patch number so a
 * `1.4.2-canary.3` compares as the release it is a candidate for. A component
 * that is not a number sinks to -1, which loses every comparison: an
 * unparseable version is treated as too old rather than waved through.
 */
function parts(version: string): [number, number, number] {
  const found = version.split('.', 3).map((piece) => {
    const digits = /^\d+/.exec(piece)?.[0];
    return digits === undefined ? -1 : Number(digits);
  });
  return [found[0] ?? -1, found[1] ?? -1, found[2] ?? -1];
}

/** Is `version` at least `minimum`, by the three leading numbers? */
export function atLeast(version: string, minimum: string = MIN_BUN): boolean {
  const have = parts(version);
  const need = parts(minimum);
  for (let i = 0; i < 3; i += 1) {
    const mine = have[i] ?? -1;
    const theirs = need[i] ?? -1;
    if (mine !== theirs) return mine > theirs;
  }
  return true;
}

/**
 * What a machine without a usable Bun is told. `found` is what the runtime
 * said about itself, or null when it never claimed to be Bun at all.
 *
 * The Node line is in here because of the specific trap this whole preflight
 * exists for: under Bun `process.versions.node` reports a Node release Bun has
 * never run — 26.3.0 at the time of writing — so a Node-style numeric check
 * passes on the wrong runtime and a user reading `node --version` concludes
 * their machine is fine.
 */
export function bunGuidance(found: string | null): string {
  const state =
    found === null
      ? 'this process is not Bun'
      : `this Bun is ${found}, which is older than ${MIN_BUN}`;
  return (
    `ork runs on Bun ${MIN_BUN} or newer, and ${state}.\n` +
    'install Bun from https://bun.sh, or set ' +
    `${BUN_OVERRIDE} to the bun binary to use.\n` +
    'a node version proves nothing here: under Bun, process.versions.node ' +
    'reports a Node release Bun has never run.'
  );
}

/**
 * The check itself: null when this runtime may proceed, the guidance to print
 * when it may not.
 *
 * Takes the version rather than reading it so the wrong-runtime case is
 * testable at all — a process cannot un-Bun itself, and the whole point is
 * what happens when `process.versions.bun` is absent.
 */
export function bunPreflight(version: string | undefined | null): string | null {
  if (version === undefined || version === null || version === '') return bunGuidance(null);
  return atLeast(version) ? null : bunGuidance(version);
}

/**
 * The diagnostic for a leftover `ORK_NODE`. It is not read anywhere any more,
 * and silently ignoring it strands anyone who set it once to get a Dock launch
 * working: their override is still there, still looks deliberate, and now does
 * nothing. Null when there is nothing to say.
 */
export function staleOverrideNotice(env: Record<string, string | undefined>): string | null {
  const stale = env[STALE_OVERRIDE];
  if (stale === undefined || stale === '') return null;
  return (
    `ork: ${STALE_OVERRIDE}=${stale} is ignored — ork runs on Bun now. ` +
    `set ${BUN_OVERRIDE} instead, and unset ${STALE_OVERRIDE}.`
  );
}
