/**
 * The crash-injection seam.
 *
 * Testing gate 7 asks for a SIGKILL at seven named points inside fresh
 * initialization, and the reconciliation it proves only means anything if the
 * process really dies where it says it does — a thrown error unwinds, a
 * SIGKILL does not. There is no way to aim one from outside: the points are
 * microseconds apart and some of them are a single `rename` call.
 *
 * So the daemon aims it at itself, and only when told to by name.
 * `ORK_LOCAL_STATE_KILL_AT` is a declared test seam, like the daemon's
 * `--wait-ms` and `atcResolvePollMs`: unset, every call here is a comparison
 * against undefined and nothing else happens. It kills this process with
 * SIGKILL, so no handler runs, no buffer flushes, and nothing is cleaned up —
 * which is the whole point.
 */

/** The seven points, in the order fresh initialization passes them. */
export const KILL_POINTS = [
  /** The initial record is durable; nothing else has happened yet. */
  'initial-record',
  /** A ladder step has committed into the temporary file; more remain. */
  'mid-ladder',
  /** The temporary file is built, checkpointed, verified, closed and fsynced. */
  'staged',
  /** The record says publishing. The rename has not happened. */
  'publishing-record',
  /** The rename has happened. Nothing has been cleaned up. */
  'renamed',
  /** Still after the rename, and still before the parent directory fsync. */
  'pre-parent-fsync',
  /** The parent is fsynced. The record does not say complete yet. */
  'published',
] as const;

export type KillPoint = (typeof KILL_POINTS)[number];

export const KILL_ENV = 'ORK_LOCAL_STATE_KILL_AT';

/**
 * Die here, if this process was told to die here.
 *
 * SIGKILL to our own PID rather than `process.exit`: an exit runs `beforeExit`
 * handlers and flushes streams, and a crash that tidied up on the way out
 * would prove the reconciliation works only for tidy crashes.
 */
export function killPoint(point: KillPoint, env: NodeJS.ProcessEnv = process.env): void {
  if (env[KILL_ENV] !== point) return;
  process.kill(process.pid, 'SIGKILL');
}
