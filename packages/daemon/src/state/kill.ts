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
export const FRESH_KILL_POINTS = [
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

/**
 * The six a schema-only upgrade passes, in order.
 *
 * They are the same idea as the fresh points and they exist for the same
 * reason: "Interruption during backing-up, after any step, and after the last
 * step before verification resumes at the recorded phase without repeating
 * applied steps" is a claim about a process that died, and a process that
 * unwound tidily would not test it.
 */
export const UPGRADE_KILL_POINTS = [
  /** The record is durable at backing-up. Nothing has been copied. */
  'upgrade-record',
  /** Mid-copy: a partial backup file exists and the record still says backing-up. */
  'upgrade-backing-up',
  /** The backup is copied, verified, hashed and recorded. No step has run. */
  'upgrade-backed-up',
  /** A ladder step has committed into the live file; the record says applying. */
  'upgrade-mid-ladder',
  /** Every step is applied and the record says applied. Verification has not run. */
  'upgrade-applied',
  /** The record says verified. It does not say complete yet. */
  'upgrade-verified',
] as const;

/**
 * The points one repository's format-3 conversion passes (`01M21W89QQ`).
 *
 * Testing gate 10 asks for a failure "after every migration checkpoint and
 * after each Git commit before journal publication", and specifically for the
 * boundary where the graph is converted and nothing has been published: "kill
 * the maintenance host and try opening the repository from another ready home:
 * the durable fence must refuse it". A thrown error would unwind through the
 * `finally` that takes the context out of maintenance; only a real death
 * leaves the fence standing on its own.
 */
export const MIGRATION_KILL_POINTS = [
  /** The fence is durable at `prepared`. Nothing is backed up and nothing converted. */
  'migration-prepared',
  /** The recovery set is written, verified and hashed; the fence names it. */
  'migration-backed-up',
  /**
   * The migration commit exists, and the fence still says `backed-up`. Git's
   * commit and the fence's advance are two writes, and a death between them
   * is the one a resume has to recognize rather than replan around.
   */
  'migration-committed',
  /** The migration commit exists and is verified. Nothing is published. */
  'migration-converted',
  /** Local state has committed the result head. The fence is still there. */
  'migration-published',
  /** The legacy sources are retired. The fence has not been removed yet. */
  'migration-pre-fence-removal',
  /** The fence is gone. The journal does not say complete yet. */
  'migration-fence-removed',
] as const;

/**
 * The points the whole-home initial cutover passes (`01M21W8A89`).
 *
 * The same reasoning as the per-repository points beside them, one level out:
 * "inject failure after every migration checkpoint", and only a real death
 * proves it. A thrown error unwinds through the `finally` that would take the
 * home out of whole-home maintenance and release its pins; a SIGKILL leaves
 * the record, the fences, the retired entry point and the staging rows exactly
 * as they were at that instant, which is the state a resume has to cope with.
 */
export const CUTOVER_KILL_POINTS = [
  /** The record is at `prepared`: entry points retired, responders bound, nothing staged. */
  'cutover-prepared',
  /** Every import is a staging row and the record says so. No graph is converted. */
  'cutover-staged',
  /** The publication transaction has committed. The entry points are still retired. */
  'cutover-published',
] as const;

/** Every declared point, fresh, upgrade, migration and cutover alike. */
export const KILL_POINTS = [
  ...FRESH_KILL_POINTS,
  ...UPGRADE_KILL_POINTS,
  ...MIGRATION_KILL_POINTS,
  ...CUTOVER_KILL_POINTS,
] as const;

export type FreshKillPoint = (typeof FRESH_KILL_POINTS)[number];
export type UpgradeKillPoint = (typeof UPGRADE_KILL_POINTS)[number];
export type MigrationKillPoint = (typeof MIGRATION_KILL_POINTS)[number];
export type CutoverKillPoint = (typeof CUTOVER_KILL_POINTS)[number];
export type KillPoint =
  | FreshKillPoint
  | UpgradeKillPoint
  | MigrationKillPoint
  | CutoverKillPoint;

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
