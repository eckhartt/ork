/**
 * The inherited descriptor slots, defined once for both languages.
 *
 * Two lock descriptors travel from the native service host into the daemon,
 * and from the daemon back out into every Git child it spawns. A descriptor
 * that travels has to arrive somewhere *named*, because the receiver has to be
 * able to say "the thing I was promised is not here" rather than guess at a
 * number — so the slots are constants, they are checked on arrival, and they
 * are written down in exactly one place.
 *
 * **This module is that place.** `app/src-tauri/src/service_host.rs` carries
 * the same two numbers as Rust constants and a `cargo test` reads this file to
 * prove they still agree; if you change a number here, that test is what tells
 * the other side.
 *
 * Why this matters at all (specification `01M21RJYQP`, decision 2): "The lock
 * lifetime must include every process that can still write: host, daemon, and
 * Git children." A `flock` belongs to the open file description, not to the
 * process and not to the path, so a descriptor handed down a process tree
 * keeps the lock alive for as long as *any* holder lives. That is the whole
 * fence: SIGKILL the daemon while Git is writing and the lock stays held by
 * Git, so no second writer can be admitted until Git exits. The rules that
 * make it true are also the rules this design is forbidden to break — do not
 * reopen the lock path and assume it is the same lock, do not use
 * process-scoped `fcntl` locks, and never issue an explicit unlock while
 * another writer can still hold a duplicate.
 */

/**
 * Where the home lock arrives: `<home>/service.lock`, `flock`ed by the native
 * host when it won the election, `dup2`'d into this slot for the daemon, and
 * passed down again into each Git child.
 *
 * 0, 1 and 2 are stdio, so 3 is the first slot there is. The daemon is told
 * this number on its command line (`--home-lock-fd`) and proves the descriptor
 * really is `service.lock` by device and inode before it serves anything.
 */
export const HOME_LOCK_SLOT = 3;

/**
 * Where the repository lock arrives: `<common>/ork/repo.lock`, `flock`ed by
 * the daemon itself through `bun:ffi` when it built the repository context
 * (`packages/core/src/supervised/lock.ts`, re-exported by the daemon's
 * `repo/lock.ts`), and passed into each Git child that runs against that
 * repository. The managed API service's per-graph lock arrives in the same
 * slot.
 *
 * Optional in a way the home lock is not: a Git invocation made before any
 * repository context exists — resolving which checkout the caller means, say —
 * has no repository lock to inherit yet, and runs with slot 3 alone.
 */
export const REPO_LOCK_SLOT = 4;

/**
 * The flag the runner is told each slot on, so a child that was promised a
 * descriptor and did not get one fails loudly instead of running unfenced.
 */
export const HOME_LOCK_FLAG = '--home-lock-fd';
export const REPO_LOCK_FLAG = '--repo-lock-fd';

/** The native host verb that runs one Git child under the inherited locks. */
export const RUN_GIT_VERB = 'run-git';

/**
 * The exit status the runner uses when it could not start Git at all.
 *
 * Distinct from anything Git itself exits with (Git's own codes are small, and
 * 128+N is a signal death), because "the supervised runner is not working" and
 * "Git said no" have different remedies: the first is host loss, which stops
 * the daemon accepting work, and the second is an ordinary command failure.
 */
export const RUN_GIT_UNAVAILABLE = 125;

/**
 * The line the runner writes to stderr when Git has exited and something in
 * its process group has not.
 *
 * Descendants that outlive Git hold duplicates of the same lock descriptors,
 * so they hold the locks too. The specification allows them to be "reaped or
 * shown to retain ownership before release" and this is the showing: the
 * daemon reads the line back off the child's stderr and records that this
 * repository's ownership passed to something still running rather than being
 * released. Killing them instead would be the host deciding to corrupt a
 * repository so that a lock could look free.
 */
export const RUN_GIT_SURVIVORS = 'ork-run-git: survivors=';

/**
 * The slot of the runner's private status channel, and the flag naming it.
 *
 * A pipe the runner marks close-on-exec before Git exists, so Git and its
 * descendants can neither write to it nor keep it open. It carries what the
 * survivor ruling (`01M433BGE8`, §3) separates: Git's exit status the moment
 * Git exits (`git-exit=`), each survivor Git left behind (`survivor`), and the
 * end of the runner's lifetime (`drained`, then EOF). On Linux that lifetime
 * is the whole subtree's: the runner is a child subreaper and waits for every
 * orphan below Git before it exits.
 *
 * Slot 5 always, so the lock slots keep their numbers: a home-only invocation
 * leaves slot 4 unopened rather than moving the channel down into it.
 */
export const RUN_GIT_STATUS_SLOT = 5;
export const RUN_GIT_STATUS_FLAG = '--status-fd';

/**
 * The flag naming the Git executable by absolute path. The managed service
 * always passes it; without it the runner runs `git` from the PATH it was
 * given, which is the daemon's original behaviour.
 */
export const RUN_GIT_GIT_FLAG = '--git';

/**
 * What precedes the runner's boundary nonce on stdout and stderr.
 *
 * Git's descendants inherit Git's stdout and stderr, so neither stream ends
 * when Git does. After reaping Git the runner writes this marker and a nonce
 * of its own to both, and names the same nonce on the status channel: the
 * bytes before the marker are Git's result, and nothing that inherited the
 * pipes knows the nonce to forge one.
 */
export const RUN_GIT_BOUNDARY = 'ork-run-git-boundary:';
