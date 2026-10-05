import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  HOME_LOCK_FLAG,
  HOME_LOCK_SLOT,
  REPO_LOCK_FLAG,
  REPO_LOCK_SLOT,
  RUN_GIT_BOUNDARY,
  RUN_GIT_GIT_FLAG,
  RUN_GIT_STATUS_FLAG,
  RUN_GIT_STATUS_SLOT,
  RUN_GIT_SURVIVORS,
  RUN_GIT_UNAVAILABLE,
  RUN_GIT_VERB,
} from '../descriptors.js';
import { gitSeam, type GitInvocation, type GitResult, type GitSeam, type GitSpawn } from '../git.js';
import { noServiceHostMessage, serviceHostPath } from '../host.js';
import { OrkError } from '../types.js';

/**
 * The supervised runner: every Git child the daemon starts, started by the
 * native host with the locks still open.
 *
 * **The problem it solves.** A `flock` is released when the last descriptor on
 * its open file description closes. The daemon holds the home lock and each
 * repository lock on descriptors of its own, so SIGKILL the daemon and both
 * locks are free — *immediately*, while a `git commit` it started is still
 * writing an index and a ref. A second Ork home electing itself a moment later
 * would be admitted as the writer of a repository that already has one. That
 * is the race, and no amount of timing makes it safe.
 *
 * **The fence.** "The lock lifetime must include every process that can still
 * write: host, daemon, and Git children ... The daemon invokes the native
 * executable in run-git mode for each Git child, passing the home and
 * repository descriptors through explicit inherited descriptor slots. The
 * runner and Git retain them until exit" (specification `01M21RJYQP`, decision
 * 2). Because the descriptors are duplicates of the daemon's, the locks stay
 * held for as long as *any* of the three lives. Kill the daemon mid-commit and
 * Git keeps the repository locked; a fresh starter is told the repository is
 * owned elsewhere and waits, rather than taking over on a timeout.
 *
 * **What this module may not do**, each because it would quietly undo the
 * fence: reopen a lock path and assume it is the same lock; use a
 * process-scoped `fcntl` lock, which a second descriptor in the same process
 * silently releases; or issue an explicit unlock while another writer can hold
 * a duplicate. It does none of them, and neither does the host — there is no
 * unlock anywhere on this path, only descriptors closing when processes end.
 *
 * **Result now, lifetime tracked** (survivor ruling `01M433BGE8`, §3). The
 * runner reports Git's exit status on a private status channel the moment Git
 * exits, so an operation is answered then; but the runner itself stays in
 * `live` — and `settle()` keeps waiting — until it exits, which on Linux is
 * after every descendant Git left behind has exited too (the runner is a
 * child subreaper). A background descendant never holds an answer hostage,
 * and never escapes the drain.
 *
 * **Shared.** Extracted from `packages/daemon/src/repo/runner.ts`, which now
 * re-exports this module under the same names, so the daemon, the managed API
 * service (`managed.ts`) and the legacy restore command run one mechanism.
 *
 * **Where the host comes from.** `serviceHostPath()`, which resolves it
 * through this artifact's own build manifest inside its own artifact set, and
 * never from PATH: a host found on PATH could belong to any installation, and
 * a host of one build fencing a daemon of another is the mismatch the build ID
 * exists to make impossible.
 */

/** What the caller knows that lets it supervise: the host, and the home lock. */
export interface Supervision {
  /** The native host of this caller's own build. */
  readonly host: string;
  /** The descriptor the elected home lock arrived in. */
  readonly homeLockFd: number;
  /**
   * Called once, if the host turns out not to be runnable at all.
   *
   * "On host loss the daemon stops accepting work and exits after settling
   * already-started filesystem work; inherited descriptors continue fencing
   * surviving writers." A caller that cannot start a fenced Git child must not
   * start an unfenced one instead, so it stops taking work rather than
   * carrying on unsupervised.
   */
  readonly onHostLost: (reason: string) => void;
  /**
   * The Git executable, by absolute path, passed to the runner with `--git`.
   * Absent, the runner runs `git` from the PATH in the child environment —
   * the daemon's behaviour, unchanged.
   */
  readonly git?: string;
  /**
   * Called when a runner process is killed by a signal before it exited on
   * its own. The daemon leaves this unset and keeps its original behaviour
   * (wait for the pipes the orphaned Git still holds); the managed service
   * treats it as runner loss and closes admission (`managed.ts`).
   */
  readonly onRunnerKilled?: (signal: string) => void;
}

/**
 * The supervision a caller can offer, or a refusal naming what is missing.
 *
 * An elected daemon was launched *by* the host, so in production one is always
 * beside it; a set that ships none is a broken installation and is told so
 * rather than quietly running Git unfenced.
 */
export function supervisionFor(input: {
  homeLockFd: number;
  onHostLost: (reason: string) => void;
  build: string;
}): Supervision {
  const host = serviceHostPath();
  if (host === null) {
    throw new OrkError(
      `${noServiceHostMessage(input.build)} — without it no git child can inherit this home's ` +
        'lock, and an unfenced git child is a writer a second ork home cannot see',
      // The CLI's code for "this artifact set has no usable native host". A
      // literal rather than an import, because the constant lives in the CLI
      // package and the daemon does not depend on it.
      'ORK_SERVICE_HOST',
    );
  }
  return { host, homeLockFd: input.homeLockFd, onHostLost: input.onHostLost };
}

/** One process Git left behind, as the runner named it on its status channel. */
export interface SurvivorRecord {
  pid: number;
  ppid: number;
  /** Process identity (`linux:<boot>:<pidns>:<ticks>`), or null if unavailable. */
  identity: string | null;
  comm: string;
  /** The working directory of the Git invocation that left it. */
  cwd: string;
}

/**
 * One repository's worth of supervised Git children — or, with no repository
 * lock, the home-only runner used for the Git calls that happen before any
 * context exists (which checkout does this caller mean?).
 */
export interface SupervisedRunner {
  /** The seam a store is built with. */
  readonly seam: GitSeam;
  /** The same, unwrapped, for a caller that wants to build its own seam. */
  readonly spawn: GitSpawn;
  /**
   * Runners started and not yet exited. A runner outlives its Git when Git
   * left descendants behind: it waits for them, and is counted here until
   * the last has exited.
   */
  readonly live: number;
  /**
   * Git children that exited leaving something of their own behind, each with
   * the line the host wrote about it.
   *
   * Not an error: a descendant that outlived Git holds duplicates of the same
   * lock descriptors, so it holds the locks too. This is the record that the
   * repository's ownership passed to something still running rather than being
   * released — "descendants that outlive Git are reaped or shown to retain
   * ownership before release", and this is the showing.
   */
  readonly survivors: readonly string[];
  /** The same survivors, named: PID, process identity and `comm`. */
  readonly survivorRecords: readonly SurvivorRecord[];
  /** Take no more children. Already-started ones are unaffected. */
  closeAdmission(): void;
  /** Resolves when every runner this one started has exited. */
  settle(): Promise<void>;
}

/** The refusal a caller gets once admission is closed. */
const CLOSED =
  'this repository is closing and is starting no further git children — the ones it already ' +
  'started are being waited for, and its lock is released only after they exit';

/**
 * Build a runner. `repoLockFd` is null for the home-only runner.
 *
 * The slots are the shared constants (`packages/core/src/descriptors.ts`): the
 * home lock always arrives at 3, the repository lock at 4 when there is one,
 * and the runner's private status channel at 5. `stdio` positions beyond the
 * first three are inherited descriptors and the position *is* the child's
 * descriptor number, so a missing repository lock leaves position 4 unopened
 * (`'ignore'`) rather than moving the channel into it.
 */
export function supervisedRunner(
  supervision: Supervision,
  repoLockFd: number | null,
): SupervisedRunner {
  let closed = false;
  let hostLost = false;
  const running = new Set<Promise<unknown>>();
  const survivors: string[] = [];
  const survivorRecords: SurvivorRecord[] = [];
  let idle: { promise: Promise<void>; done: () => void } | null = null;

  const settled = (): void => {
    if (running.size === 0 && idle !== null) {
      idle.done();
      idle = null;
    }
  };

  const spawnGit: GitSpawn = (invocation) => {
    if (closed) throw new OrkError(CLOSED, 'ORK_DRAINING');
    const { result, lifetime } = runOne(supervision, repoLockFd, invocation, {
      survivorLine: (line) => survivors.push(line),
      survivor: (record) => survivorRecords.push(record),
      hostLost: (reason) => {
        if (hostLost) return;
        hostLost = true;
        supervision.onHostLost(reason);
      },
    });
    const tracked = lifetime.finally(() => {
      running.delete(tracked);
      settled();
    });
    running.add(tracked);
    return result;
  };

  return {
    spawn: spawnGit,
    seam: gitSeam(spawnGit),
    get live(): number {
      return running.size;
    },
    get survivors(): readonly string[] {
      return survivors;
    },
    get survivorRecords(): readonly SurvivorRecord[] {
      return survivorRecords;
    },
    closeAdmission(): void {
      closed = true;
    },
    settle(): Promise<void> {
      if (running.size === 0) return Promise.resolve();
      if (idle === null) {
        let done!: () => void;
        const promise = new Promise<void>((resolve) => {
          done = resolve;
        });
        idle = { promise, done };
      }
      return idle.promise;
    },
  };
}

/** A status-channel line from the runner. */
const GIT_EXIT_RE = /^git-exit=(-?\d+) pid=(\d+) boundary=([0-9a-f]+)$/;
const SURVIVOR_RE = /^survivor pid=(\d+) ppid=(\d+) identity=(\S+) comm=(.*)$/;

/**
 * One child: spawn the host, hand it the descriptors, collect what Git said.
 *
 * Two answers, at two different times. `result` is Git's: it resolves the
 * moment the status channel says Git exited and both output streams have
 * delivered their boundary marker. `lifetime` is the runner's: it resolves
 * when the runner has exited and its pipes have closed — after everything Git
 * left behind, on Linux. A host that never reports Git's exit (one without
 * the channel, or one killed before Git exited) answers `result` at the end
 * of its lifetime exactly as the runner always did.
 */
function runOne(
  supervision: Supervision,
  repoLockFd: number | null,
  { cwd, args, env, signal }: GitInvocation,
  report: {
    survivorLine: (line: string) => void;
    survivor: (record: SurvivorRecord) => void;
    hostLost: (reason: string) => void;
  },
): { result: Promise<GitResult>; lifetime: Promise<void> } {
  const hostArgs = [
    RUN_GIT_VERB,
    '--cwd',
    cwd,
    HOME_LOCK_FLAG,
    String(HOME_LOCK_SLOT),
    ...(repoLockFd === null ? [] : [REPO_LOCK_FLAG, String(REPO_LOCK_SLOT)]),
    ...(supervision.git === undefined ? [] : [RUN_GIT_GIT_FLAG, supervision.git]),
    RUN_GIT_STATUS_FLAG,
    String(RUN_GIT_STATUS_SLOT),
    '--',
    ...args,
  ];
  // Positions 3 and up are inherited descriptors, and the position is the
  // number the child sees: home lock at 3, repository lock at 4 (or nothing),
  // the status channel at 5.
  const stdio: Array<'ignore' | 'pipe' | number> = [
    'ignore',
    'pipe',
    'pipe',
    supervision.homeLockFd,
    repoLockFd ?? 'ignore',
    'pipe',
  ];

  let answer!: (result: GitResult) => void;
  const result = new Promise<GitResult>((resolve) => {
    answer = resolve;
  });
  let answered = false;
  const give = (value: GitResult): void => {
    if (answered) return;
    answered = true;
    answer(value);
  };

  const lifetime = new Promise<void>((ended) => {
    const child = spawn(supervision.host, hostArgs, { cwd, env, stdio });
    const channel = (child.stdio as readonly unknown[])[RUN_GIT_STATUS_SLOT] as NodeJS.ReadableStream | null | undefined;
    let stdout = '';
    let stderr = '';
    let status = '';
    let open = channel ? 3 : 2;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let grace: NodeJS.Timeout | null = null;
    let over = false;
    /** Git's exit, from the status channel, once it has arrived. */
    let gitExit: { code: number; boundary: string } | null = null;
    /** The host was killed while something below it still held its pipes. */
    let outlived: NodeJS.Signals | null = null;

    // Cancellation: ask Git to stop, never the runner. Git runs in the
    // runner's own process group, and the runner ignores SIGTERM once it has
    // taken that group — so SIGTERM to the group ends Git (and anything Git
    // started there) while the runner stays to report, reap and hold the
    // locks until the last of them exits. It is sent only once the kernel
    // shows the runner ignoring it (before then the group may not exist, or
    // the runner would die of it, which reads as runner loss), and again on
    // an interval until the runner's lifetime ends, because Git may not yet
    // have been started when the first one went. Linux only; elsewhere the
    // child simply runs to its end.
    let cancelling: NodeJS.Timeout | null = null;
    const cancel = (): void => {
      if (over || cancelling !== null) return;
      const tryNow = (): void => {
        if (over || exit !== null || child.pid === undefined) return;
        if (!runnerIgnoresTerm(child.pid)) return;
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          // The group is gone: nothing below the runner is left to stop.
        }
      };
      tryNow();
      cancelling = setInterval(tryNow, CANCEL_INTERVAL_MS);
    };

    /** Answer Git's result, if the channel and both boundaries have arrived. */
    const answerAtGitExit = (): void => {
      if (answered || gitExit === null) return;
      const marker = `${RUN_GIT_BOUNDARY}${gitExit.boundary}\n`;
      const out = stdout.indexOf(marker);
      const err = stderr.indexOf(marker);
      if (out < 0 || err < 0) return;
      give({ stdout: stdout.slice(0, out), stderr: stderr.slice(0, err), code: gitExit.code });
    };

    const readStatus = (): void => {
      let newline = status.indexOf('\n');
      while (newline >= 0) {
        const line = status.slice(0, newline);
        status = status.slice(newline + 1);
        newline = status.indexOf('\n');
        const exited = GIT_EXIT_RE.exec(line);
        if (exited !== null && gitExit === null) {
          gitExit = { code: Number(exited[1]), boundary: exited[3]! };
          continue;
        }
        const survivor = SURVIVOR_RE.exec(line);
        if (survivor !== null) {
          report.survivor({
            pid: Number(survivor[1]),
            ppid: Number(survivor[2]),
            identity: survivor[3] === 'unavailable' ? null : survivor[3]!,
            comm: survivor[4]!,
            cwd,
          });
        }
      }
      answerAtGitExit();
    };

    /** How much of stderr has been read for survivor lines. */
    let scanned = 0;
    const scanSurvivorLines = (all: boolean): void => {
      const end = all ? stderr.length : stderr.lastIndexOf('\n') + 1;
      if (end <= scanned) return;
      for (const line of stderr.slice(scanned, end).split('\n')) {
        if (line.startsWith(RUN_GIT_SURVIVORS)) report.survivorLine(line.trim());
      }
      scanned = end;
    };

    const finish = (): void => {
      if (over) return;
      over = true;
      if (grace !== null) clearTimeout(grace);
      if (cancelling !== null) clearInterval(cancelling);
      signal?.removeEventListener('abort', cancel);
      scanSurvivorLines(true);
      if (outlived !== null) {
        // The host reports its survivors on the way out, and a host that was
        // killed never got to. What is known is that something it started held
        // the repository past its death, and this is the record of that.
        report.survivorLine(
          `${RUN_GIT_SURVIVORS}unreported (the host was killed by ${outlived} while a child of ` +
            'its was still running; the answer waited for that child to exit)',
        );
      }
      ended();
      if (answered) return;
      if (gitExit !== null) {
        // Git's exit was reported but a boundary never arrived (the runner
        // could not write one): Git's own status still stands, and the text
        // is cut at whichever boundary did arrive.
        const marker = `${RUN_GIT_BOUNDARY}${gitExit.boundary}\n`;
        const cut = (text: string): string => (text.includes(marker) ? text.slice(0, text.indexOf(marker)) : text);
        give({ stdout: cut(stdout), stderr: cut(stderr), code: gitExit.code });
        return;
      }
      // No Git exit was reported: the runner's own exit is the answer, read
      // exactly as it always was.
      const code = exit === null || exit.signal !== null ? null : exit.code;
      // The host answers "unavailable" both when it cannot run at all and when
      // it cannot enter the working directory it was given. Only the first is
      // host loss; a checkout deleted under a live context is this repository's
      // problem, and draining the whole service over it would let any client
      // stop the daemon by naming a path that is not there.
      if (code === RUN_GIT_UNAVAILABLE && !existsSync(cwd)) {
        give({ stdout, stderr: `${stderr}the working directory ${cwd} is not there`, code });
        return;
      }
      if (code === RUN_GIT_UNAVAILABLE) {
        report.hostLost(
          `the native service host ${supervision.host} could not run a git child: ` +
            `${stderr.trim() || 'no reason given'}`,
        );
      }
      give({ stdout, stderr, code });
    };

    const settleIfDone = (): void => {
      if (exit === null) return;
      // The ordinary case: the runner is gone and its pipes closed with it, so
      // everything it wrote has arrived and there is nothing to wait for.
      if (open === 0) {
        finish();
        return;
      }
      // A descendant that outlived Git inherited Git's stdout and stderr, so
      // those pipes stay open for as long as it lives. On Linux the runner
      // waits for its whole subtree before exiting, so an ordinary exit with
      // pipes still open means something escaped even that; on macOS it is a
      // descendant the runner already reported. Either way the exit is what
      // this waits on, and the pipes get a short grace for what is in flight.
      //
      // That grace is only for a host that exited on its own. A host killed by
      // a signal settled nothing: its Git child is most likely the thing
      // holding the pipes, still writing under the lock descriptors it
      // inherited. To end its lifetime now would hand this repository's lane
      // to the next write while that one runs, and `live` would say there is
      // no work — so a signalled host is waited for through its pipes.
      if (exit.signal !== null) {
        outlived = exit.signal;
        return;
      }
      if (grace === null) grace = setTimeout(finish, PIPE_GRACE_MS);
    };

    const closed = (): void => {
      open -= 1;
      settleIfDone();
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    channel?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      answerAtGitExit();
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      answerAtGitExit();
      // Survivors are reported while the runner waits for them, after Git's
      // result: read them as they arrive, not at the runner's exit.
      scanSurvivorLines(false);
    });
    channel?.on('data', (chunk: string) => {
      status += chunk;
      readStatus();
    });
    child.stdout?.on('end', closed);
    child.stderr?.on('end', closed);
    channel?.on('end', closed);
    child.on('error', (err) => {
      // A spawn failure is not automatically host loss. Its commonest cause is
      // a working directory that is not there — a checkout deleted under a live
      // context — and reading that as "the host is gone" drains and exits the
      // service, which would let any client stop it by naming a path that does
      // not exist. Host loss is the host itself being unrunnable: not there,
      // not executable, not this platform's binary. Anything else is this git
      // invocation's own failure, reported to its caller like a non-zero exit.
      if (existsSync(supervision.host) && !existsSync(cwd)) {
        stderr += `the working directory ${cwd} is not there: ${err.message}`;
      } else {
        report.hostLost(`the native service host ${supervision.host} could not be run: ${err.message}`);
        stderr += err.message;
      }
      exit = { code: RUN_GIT_UNAVAILABLE, signal: null };
      finish();
    });
    child.on('exit', (code, killedBy) => {
      exit = { code, signal: killedBy };
      if (killedBy !== null && !over) supervision.onRunnerKilled?.(killedBy);
      settleIfDone();
    });

    if (signal !== undefined) {
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    }
  });

  return { result, lifetime };
}

/** How often a cancelled child's process group is asked again to stop. */
const CANCEL_INTERVAL_MS = 100;

/**
 * Whether `pid` is still this process's own child runner and ignores SIGTERM
 * — the point after which it has its own process group and a SIGTERM to that
 * group reaches only Git and what Git started. Read from `/proc`: the parent
 * check means a PID reused by anything else is never signalled (a child that
 * exited stays a zombie, unreusable, until this process reaps it).
 */
function runnerIgnoresTerm(pid: number): boolean {
  let status: string;
  try {
    status = readFileSync(`/proc/${pid}/status`, 'utf8');
  } catch {
    return false;
  }
  const ppid = /^PPid:\s+(\d+)$/m.exec(status)?.[1];
  const ignored = /^SigIgn:\s+([0-9a-f]+)$/m.exec(status)?.[1];
  if (ppid === undefined || Number(ppid) !== process.pid || ignored === undefined) return false;
  // Signal N is bit N-1; SIGTERM is 15.
  return (BigInt(`0x${ignored}`) & (1n << 14n)) !== 0n;
}

/**
 * How long a runner's pipes get to deliver what they have after it exits, when
 * something it left behind is still holding them open.
 *
 * Only ever paid in that case: with no survivor the pipes close with the
 * runner and the answer is immediate.
 */
const PIPE_GRACE_MS = 250;
