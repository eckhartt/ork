/**
 * The daemon's repository lock — a compatibility re-export.
 *
 * The implementation moved to `@ork/core/supervised` (`packages/core/src/
 * supervised/lock.ts`) so the managed API service and the legacy restore
 * command take the same permanent locks through the same `flock` binding as
 * the daemon, rather than each growing its own. Every name the daemon and its
 * tests imported from here is re-exported unchanged, with the same signature
 * and the same descriptor ownership: the returned descriptor *is* the lock,
 * and `release()` closes it — there is no unlock.
 */
export {
  acquireRepoLock,
  flockSymbol,
  lockHeld,
  repoLockHeld,
  type RepoLock,
} from '@ork/core/supervised';
