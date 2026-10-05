/**
 * The daemon's supervised Git runner — a compatibility re-export.
 *
 * The implementation moved to `@ork/core/supervised` (`packages/core/src/
 * supervised/runner.ts`) so the daemon, the managed API service and the
 * legacy restore command run every Git child through one mechanism: the
 * native host's `run-git`, inheriting the home and repository lock
 * descriptors. The names and signatures the daemon uses are unchanged —
 * `supervisionFor` still locates the host through this artifact's own build
 * manifest (`serviceHostPath()`), never PATH, and `spawn`/`seam`/`live`/
 * `survivors`/`closeAdmission`/`settle` keep their meaning. What the shared
 * runner adds is the survivor ruling's timing (`01M433BGE8`, §3): a Git
 * result is answered at Git's exit, while `live` and `settle()` keep counting
 * the runner until everything Git left behind has exited.
 */
export {
  supervisedRunner,
  supervisionFor,
  type SupervisedRunner,
  type Supervision,
  type SurvivorRecord,
} from '@ork/core/supervised';
