/**
 * The `@ork/core/supervised` entry: permanent locks, the supervised Git
 * runner, `/proc` holder naming and the managed-service ownership interface.
 *
 * Node/Bun-only and deliberately off the root entry. `lock.ts` binds libc's
 * `flock` through `bun:ffi`, and none of this belongs in a browser: the
 * browser-safe `@ork/core/remote` and `@ork/core/types` closures are pinned by
 * `test/browser.test.ts`, and `test/supervised.test.ts` pins that neither the
 * root entry nor those two reach this one.
 *
 * Consumers: the daemon (through its `repo/lock.ts` and `repo/runner.ts`
 * compatibility re-exports), the additive API service (through `managed.ts`),
 * the legacy restore command when it lands (stack follow-up F2), and the
 * managed service state built on them (its own `@ork/core/managed-state`
 * entry, `managedState.ts`).
 */
export {
  acquirePermanentLock,
  acquireRepoLock,
  flockSymbol,
  heldInThisProcess,
  lockHeld,
  repoLockHeld,
  type PermanentLock,
  type RepoLock,
} from './supervised/lock.js';
export {
  supervisedRunner,
  supervisionFor,
  type SupervisedRunner,
  type Supervision,
  type SurvivorRecord,
} from './supervised/runner.js';
export {
  describeHolders,
  linuxIdentity,
  parseProcStat,
  realProc,
  scanHolders,
  type HolderScan,
  type LockHolder,
  type ProcReader,
  type ProcStat,
} from './supervised/procfs.js';
export * from './supervised/managed.js';
