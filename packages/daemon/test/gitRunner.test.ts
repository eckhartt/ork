import { execFile, spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, openSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_REPO_OWNED_ELSEWHERE,
  OrkError,
  OrkStore,
  RUN_GIT_UNAVAILABLE,
  artifactBuild,
  gitChildEnv,
  homeLockPath,
  serviceHostPath,
  type RepoIncarnation,
  type RepoRegistration,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';
import { RepositoryContext } from '../src/repo/context.js';
import { fingerprintOf } from '../src/repo/identity.js';
import { acquireRepoLock, repoLockHeld } from '../src/repo/lock.js';
import { supervisedRunner, supervisionFor, type SupervisedRunner } from '../src/repo/runner.js';

const execFileP = promisify(execFile);

/**
 * The lock lifetime, with real processes.
 *
 * This is the ticket's first and hardest criterion, and it is not assertable
 * any other way: "a deliberately blocked Git child keeps the repository lock
 * held after the daemon is SIGKILLed and after the host is SIGKILLed; a fresh
 * starter reports the repository unavailable rather than taking over; the lock
 * releases when the child exits" — which is release gate 1's "a live Git child
 * after host termination and after daemon SIGKILL, proving the repository lock
 * stays held by the child and releases on its exit" (specification
 * `01M21RJYQP`).
 *
 * Nothing here is simulated. There is a real Ork home with a real `flock` on
 * its `service.lock`, a real repository lock, a real native host from this
 * build's own artifact set, and a real `git` — a wrapper script that blocks
 * until the test lets it go, which is how a commit that is genuinely mid-write
 * is held still long enough to kill things around it.
 */

const HOST = serviceHostPath();

let box: string;
let n = 0;

/**
 * The Git verb, past the `-c` pairs the runner puts first.
 *
 * The runner prepends `-c maintenance.autoDetach=false -c gc.autoDetach=false`
 * to every Git child (survivor ruling `01M433BGE8` §2), so `$1` is no longer
 * the verb; these scripts find it the way Git does, after the options.
 */
const VERB_OF_ARGS = [
  'verb=""; skip=0',
  'for a in "$@"; do',
  '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
  '  if [ "$a" = "-c" ]; then skip=1; continue; fi',
  '  verb="$a"; break',
  'done',
];

/** A `git` that blocks until a file appears, and then does what it was asked. */
async function blockingGit(name: string, gate: string): Promise<string> {
  const dir = join(box, `bin-${name}-${(n += 1)}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'git');
  // `$PPID` is the run-git host, which is what the test SIGKILLs second.
  await writeFile(
    path,
    [
      '#!/bin/sh',
      ...VERB_OF_ARGS,
      'if [ -n "$ORK_TEST_BLOCK" ] && [ "$verb" = "$ORK_TEST_BLOCK" ]; then',
      '  echo "$$" > "$ORK_TEST_GIT_PID"',
      '  echo "$PPID" > "$ORK_TEST_HOST_PID"',
      `  while [ ! -e "${gate}" ]; do sleep 0.05; done`,
      '  exit 0',
      'fi',
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
  return dir;
}

/**
 * A `git` that leaves something of its own behind and exits.
 *
 * The background subshell outlives Git holding the lock descriptors it
 * inherited. On Linux the runner is a child subreaper, so the subshell is
 * re-parented to the runner and waited for; on macOS it keeps the runner's
 * process group and is reported. That is the case the specification's
 * "descendants that outlive Git are reaped or shown to retain ownership
 * before release" is about.
 */
async function leavingGit(name: string, gate: string): Promise<string> {
  const dir = join(box, `bin-${name}-${(n += 1)}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'git');
  await writeFile(
    path,
    [
      '#!/bin/sh',
      ...VERB_OF_ARGS,
      'if [ -n "$ORK_TEST_BLOCK" ] && [ "$verb" = "$ORK_TEST_BLOCK" ]; then',
      `  ( while [ ! -e "${gate}" ]; do sleep 0.05; done ) &`,
      '  exit 0',
      'fi',
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
  return dir;
}

/** A disposable repository with a graph on it. */
async function makeRepo(name: string): Promise<{ repo: string; commonDir: string }> {
  const repo = join(box, `${name}-${(n += 1)}`);
  await mkdir(repo, { recursive: true });
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
  return { repo, commonDir: join(repo, '.git') };
}

/** An Ork home with its lock file in place. */
async function makeHome(name: string): Promise<string> {
  const home = join(box, `home-${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  closeSync(openSync(homeLockPath(home), 'a', 0o600));
  return home;
}

const until = async (what: () => boolean, within = 15_000): Promise<boolean> => {
  const deadline = Date.now() + within;
  while (Date.now() < deadline) {
    if (what()) return true;
    await new Promise((done) => setTimeout(done, 25));
  }
  return what();
};

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-git-runner-'));
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe.skipIf(HOST === null)('a blocked git child holds the locks past everything above it', () => {
  it('keeps the repository lock after the daemon and then the host are SIGKILLed, and releases it when git exits', async () => {
    const home = await makeHome('lifetime');
    const { repo, commonDir } = await makeRepo('lifetime');
    const gate = join(box, `gate-${(n += 1)}`);
    const bin = await blockingGit('lifetime', gate);
    const gitPidFile = join(box, `gitpid-${n}`);
    const hostPidFile = join(box, `hostpid-${n}`);

    // A daemon, reduced to holding the two locks and one blocked git child.
    const parent = spawn(
      process.execPath,
      [join(import.meta.dirname, 'fixtures', 'blocked-git-parent.ts'), home, commonDir, repo, 'status'],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          ORK_HOME: home,
          ORK_TEST_BLOCK: 'status',
          ORK_TEST_GIT_PID: gitPidFile,
          ORK_TEST_HOST_PID: hostPidFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    parent.stderr.setEncoding('utf8');
    parent.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    try {
      // Both PIDs are written by the blocked `git` itself, so their presence
      // is proof the child is running and inside the wait.
      expect(
        await until(() => existsSync(gitPidFile) && existsSync(hostPidFile)),
        `the blocked git never started: ${stderr}`,
      ).toBe(true);
      const gitPid = Number((await readTrimmed(gitPidFile)) || '0');
      const hostPid = Number((await readTrimmed(hostPidFile)) || '0');
      expect(gitPid).toBeGreaterThan(0);
      expect(hostPid).toBeGreaterThan(0);
      expect(repoLockHeld(commonDir)).toBe(true);

      // 1. The daemon dies mid-write. Its own descriptors close with it; the
      //    child's duplicates do not, and a flock belongs to the open file
      //    description rather than to the process.
      parent.kill('SIGKILL');
      expect(await until(() => !alive(parent.pid!))).toBe(true);
      expect(repoLockHeld(commonDir), 'the daemon died and let go of the repository').toBe(true);

      // 2. The host dies too. Git is a separate process holding its own
      //    duplicates, so this changes nothing either.
      process.kill(hostPid, 'SIGKILL');
      expect(await until(() => !alive(hostPid))).toBe(true);
      expect(alive(gitPid), 'the blocked git went with the host').toBe(true);
      expect(repoLockHeld(commonDir), 'the host died and let go of the repository').toBe(true);

      // 3. A fresh starter — another home, or this one after the daemon died —
      //    is told the repository is owned elsewhere. It never waits on a
      //    timeout and never takes over.
      let refused: unknown = null;
      try {
        acquireRepoLock(commonDir).release();
      } catch (err) {
        refused = err;
      }
      expect(refused).toBeInstanceOf(OrkError);
      expect((refused as OrkError).code).toBe(ORK_REPO_OWNED_ELSEWHERE);

      // 4. And the lock is free the moment the writer is finished — not a
      //    moment before, and with nothing having had to ask it to let go.
      writeFileSync(gate, 'go');
      expect(await until(() => !alive(gitPid))).toBe(true);
      expect(await until(() => !repoLockHeld(commonDir))).toBe(true);
      acquireRepoLock(commonDir).release();
    } finally {
      writeFileSync(gate, 'go');
      parent.kill('SIGKILL');
    }
  }, 90_000);
});

describe.skipIf(HOST === null)('closing a context waits for its supervised children', () => {
  it('holds the repository lock until a live git child exits', async () => {
    const { repo, commonDir } = await makeRepo('evict');
    const home = await makeHome('evict');
    const gate = join(box, `gate-${(n += 1)}`);
    const bin = await blockingGit('evict', gate);

    const { context, runner } = await buildContext(home, repo, commonDir);
    let closed = false;
    try {
      // One blocked child, started through this context's own runner, so it
      // holds this context's repository lock descriptor.
      const child = runner
        .spawn({
          cwd: repo,
          args: ['status'],
          env: {
            ...gitChildEnv(),
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            ORK_TEST_BLOCK: 'status',
            ORK_TEST_GIT_PID: join(box, `evict-git-${n}`),
            ORK_TEST_HOST_PID: join(box, `evict-host-${n}`),
          },
        })
        .catch(() => undefined);
      expect(await until(() => existsSync(join(box, `evict-git-${n}`)))).toBe(true);
      // A runner is live until it has exited, which is a moment after its
      // Git answered (survivor ruling `01M433BGE8` §3): the context's own
      // earlier calls drain to zero, leaving only the blocked child.
      expect(await until(() => context.liveGitChildren === 1)).toBe(true);

      // Eviction, as `01M21W83YT` will call it. It may not finish while a
      // child of this repository is still writing.
      const closing = context.close().then(() => {
        closed = true;
      });
      await new Promise((done) => setTimeout(done, 400));
      expect(closed, 'the context released the repository with a live git child').toBe(false);
      expect(repoLockHeld(commonDir)).toBe(true);

      writeFileSync(gate, 'go');
      await closing;
      await child;
      expect(closed).toBe(true);
      expect(await until(() => !repoLockHeld(commonDir))).toBe(true);
    } finally {
      writeFileSync(gate, 'go');
      if (!closed) await context.close().catch(() => {});
    }
  }, 90_000);

  it('shows a descendant that outlived git as still holding the repository', async () => {
    const { repo, commonDir } = await makeRepo('survivor');
    const home = await makeHome('survivor');
    const gate = join(box, `gate-${(n += 1)}`);
    const bin = await leavingGit('survivor', gate);

    const { context, runner } = await buildContext(home, repo, commonDir);
    try {
      await runner
        .spawn({
          cwd: repo,
          args: ['status'],
          env: {
            ...gitChildEnv(),
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            ORK_TEST_BLOCK: 'status',
          },
        })
        .catch(() => undefined);
      // Git exited and was answered; something it started did not, and the
      // runner says so rather than killing it. A writer that outlived git is
      // still a writer.
      expect(await until(() => runner.survivors.length > 0), JSON.stringify(runner.survivors)).toBe(true);
      expect(runner.survivors[0]).toMatch(/^ork-run-git: survivors=/);

      if (process.platform === 'linux') {
        // The survivor ruling (`01M433BGE8` §1, §3): the runner adopted the
        // descendant, names it, and lives until it exits — so the context's
        // close, which settles the runner before releasing its descriptor,
        // waits for it too. The lock is never released under a live writer.
        expect(runner.survivorRecords.length).toBeGreaterThan(0);
        expect(runner.survivorRecords[0]!.identity).toMatch(/^linux:/);
        expect(runner.live).toBe(1);
        let closed = false;
        const closing = context.close().then(() => {
          closed = true;
        });
        await new Promise((done) => setTimeout(done, 400));
        expect(closed, 'the context closed under a live descendant').toBe(false);
        expect(repoLockHeld(commonDir)).toBe(true);
        writeFileSync(gate, 'go');
        await closing;
        expect(await until(() => !repoLockHeld(commonDir))).toBe(true);
        return;
      }

      // macOS: no subreaper. Closing releases this context's descriptor, and
      // the repository stays locked anyway — by the descendant's own inherited
      // duplicate. Ownership retained rather than a lock released under a
      // live writer.
      await context.close();
      expect(repoLockHeld(commonDir), 'the surviving descendant let the lock go').toBe(true);

      writeFileSync(gate, 'go');
      expect(await until(() => !repoLockHeld(commonDir))).toBe(true);
    } finally {
      writeFileSync(gate, 'go');
    }
  }, 90_000);
});

describe.skipIf(HOST === null)('the runner outlives an ordinary termination signal', () => {
  it('does not exit until git does, and git keeps the default dispositions', async () => {
    const gate = join(box, `gate-${(n += 1)}`);
    const bin = await blockingGit('sigterm', gate);
    const gitPidFile = join(box, `sigterm-git-${n}`);
    const hostPidFile = join(box, `sigterm-host-${n}`);
    const home = await makeHome('sigterm');
    const homeLockFd = openSync(homeLockPath(home), 'a', 0o600);

    const host = spawn(HOST!, ['run-git', '--cwd', box, '--home-lock-fd', '3', '--', 'status'], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        ORK_TEST_BLOCK: 'status',
        ORK_TEST_GIT_PID: gitPidFile,
        ORK_TEST_HOST_PID: hostPidFile,
      },
      stdio: ['ignore', 'ignore', 'ignore', homeLockFd],
    });
    let exited: number | null = null;
    host.on('exit', (code) => {
      exited = code;
    });
    try {
      expect(await until(() => existsSync(gitPidFile))).toBe(true);
      const gitPid = Number(await readTrimmed(gitPidFile));

      // "The host exits only after its supervised children settle." An
      // ordinary termination signal does not make a live writer into an orphan
      // whose supervisor has already reported it finished.
      host.kill('SIGTERM');
      await new Promise((done) => setTimeout(done, 300));
      expect(exited, 'the runner left while its git child was still writing').toBeNull();
      expect(alive(gitPid)).toBe(true);

      // Git, meanwhile, keeps the default dispositions: an ignored signal is
      // inherited across exec, and a git nothing could interrupt would be the
      // runner deciding something that is not its to decide.
      process.kill(gitPid, 'SIGTERM');
      expect(await until(() => !alive(gitPid))).toBe(true);
      expect(await until(() => exited !== null)).toBe(true);
    } finally {
      writeFileSync(gate, 'go');
      host.kill('SIGKILL');
      closeSync(homeLockFd);
    }
  }, 60_000);
});

describe.skipIf(HOST === null)('a host killed under a live git child is waited for, not answered', () => {
  it('keeps the child counted as live until it exits, and never calls it host loss', async () => {
    const gate = join(box, `gate-${(n += 1)}`);
    const bin = await blockingGit('killed-host', gate);
    const gitPidFile = join(box, `killed-git-${n}`);
    const hostPidFile = join(box, `killed-host-${n}`);
    const home = await makeHome('killed-host');
    const homeLockFd = openSync(homeLockPath(home), 'a', 0o600);
    const losses: string[] = [];
    const runner = supervisedRunner({ host: HOST!, homeLockFd, onHostLost: (r) => losses.push(r) }, null);
    let settled = false;
    try {
      const flight = runner
        .spawn({
          cwd: box,
          args: ['status'],
          env: {
            ...gitChildEnv(),
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            ORK_TEST_BLOCK: 'status',
            ORK_TEST_GIT_PID: gitPidFile,
            ORK_TEST_HOST_PID: hostPidFile,
          },
        })
        .finally(() => {
          settled = true;
        });
      expect(await until(() => existsSync(gitPidFile) && existsSync(hostPidFile))).toBe(true);
      const gitPid = Number(await readTrimmed(gitPidFile));
      const hostPid = Number(await readTrimmed(hostPidFile));

      // The host dies abnormally, with its child mid-write. The child holds
      // the host's pipes and the lock descriptors; it is still a writer of
      // this repository, and the runner must go on saying so — past the grace
      // an ordinary exit's leftover pipes would get.
      process.kill(hostPid, 'SIGKILL');
      expect(await until(() => !alive(hostPid))).toBe(true);
      await new Promise((done) => setTimeout(done, 600));
      expect(alive(gitPid)).toBe(true);
      expect(settled, 'the runner answered while its git child was still running').toBe(false);
      expect(runner.live).toBe(1);
      // A killed host is not an unrunnable one: the next child can be fenced
      // the same way, so this drains nothing.
      expect(losses).toEqual([]);

      // The answer comes when the writer is gone, and says what happened.
      writeFileSync(gate, 'go');
      const result = await flight;
      expect(result.code).toBeNull();
      expect(runner.live).toBe(0);
      expect(runner.survivors).toHaveLength(1);
      expect(runner.survivors[0]).toMatch(/^ork-run-git: survivors=unreported/);
      expect(losses).toEqual([]);
      await runner.settle();
    } finally {
      writeFileSync(gate, 'go');
      closeSync(homeLockFd);
    }
  }, 60_000);
});

describe('a host that cannot be run is host loss, not a git failure', () => {
  it('reports the loss once and answers with the runner-unavailable status', async () => {
    const home = await makeHome('hostloss');
    const homeLockFd = openSync(homeLockPath(home), 'a', 0o600);
    const losses: string[] = [];
    const runner = supervisedRunner(
      {
        host: join(box, 'no-such-host'),
        homeLockFd,
        onHostLost: (reason) => losses.push(reason),
      },
      null,
    );
    try {
      const first = await runner.spawn({ cwd: box, args: ['status'], env: gitChildEnv() });
      const second = await runner.spawn({ cwd: box, args: ['status'], env: gitChildEnv() });
      expect(first.code).toBe(RUN_GIT_UNAVAILABLE);
      expect(second.code).toBe(RUN_GIT_UNAVAILABLE);
      // Reported once, however many children discover it: a dead host is one
      // event, and the daemon drains once.
      expect(losses).toHaveLength(1);
      expect(losses[0]).toContain('no-such-host');
    } finally {
      closeSync(homeLockFd);
    }
  }, 30_000);

  it('names the host from this build\'s own artifact set, and nothing else', () => {
    // Never PATH: a host found there could belong to any installation, and a
    // host of one build fencing a daemon of another is the mismatch the build
    // ID exists to make impossible. A set that ships none refuses outright —
    // a daemon that cannot start a *fenced* git child must not start an
    // unfenced one instead.
    const supervision = supervisionFor({
      homeLockFd: 3,
      build: artifactBuild().id,
      onHostLost: () => {},
    });
    expect(supervision.host).toBe(serviceHostPath());
    expect(supervision.host.startsWith('/')).toBe(true);
  });
});

describe('host loss stops the daemon taking work and lets it finish', () => {
  it('drains and exits, without recording an intentional stop', async () => {
    const home = await makeHome('drain');
    const homeLockFd = openSync(homeLockPath(home), 'a', 0o600);
    let drained = false;
    const daemon = await OrkDaemon.start({
      ui: false,
      home,
      homeLockFd,
      onDrained: () => {
        drained = true;
      },
    });
    try {
      expect(daemon.controlHealth().state).toBe('ready');
      expect(daemon.hostLossReason).toBeNull();

      // "On host loss the daemon stops accepting work and exits after settling
      // already-started filesystem work."
      daemon.hostLost('the native service host went away');
      expect(daemon.hostLossReason).toContain('went away');
      expect(daemon.controlHealth().state).toBe('draining');
      expect(await until(() => drained)).toBe(true);

      // And no intentional-stop marker: nobody intended this, so an open UI is
      // free to start a repaired service without a Reconnect.
      expect(daemon.controlHealth().stop).toBeNull();

      // Said twice is still one drain.
      daemon.hostLost('again');
      expect(daemon.hostLossReason).toContain('went away');
    } finally {
      await daemon.stop().catch(() => {});
      closeSync(homeLockFd);
    }
  }, 60_000);
});

describe.skipIf(HOST === null)('the runner refuses what it cannot fence', () => {
  it('will not run a git child on a slot holding nothing', async () => {
    // The host is asked directly here, with no descriptor in slot 3 at all,
    // because that is the failure the check exists for: a spawn that did not
    // pass the lock. Going through the runner could not produce it — the
    // runner always passes one.
    const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>(
      (resolve) => {
        const child = spawn(HOST!, ['run-git', '--cwd', box, '--home-lock-fd', '3', '--', 'status'], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let text = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
          text += chunk;
        });
        child.on('close', (status) => resolve({ code: status, stderr: text }));
      },
    );
    expect(code).toBe(RUN_GIT_UNAVAILABLE);
    expect(stderr).toContain('names no open file');
  }, 30_000);

  it('starts no further child once admission is closed', async () => {
    const home = await makeHome('admission');
    const homeLockFd = openSync(homeLockPath(home), 'a', 0o600);
    const runner = supervisedRunner(
      { host: HOST!, homeLockFd, onHostLost: () => {} },
      null,
    );
    try {
      runner.closeAdmission();
      expect(() => runner.spawn({ cwd: box, args: ['status'], env: gitChildEnv() })).toThrow(
        /starting no further git children/,
      );
      // And settling an idle runner is immediate, not a hang.
      await runner.settle();
    } finally {
      closeSync(homeLockFd);
    }
  });
});

/** Build a context the way the registry does, on a real repository. */
async function buildContext(
  home: string,
  repo: string,
  commonDir: string,
): Promise<{ context: RepositoryContext; runner: SupervisedRunner }> {
  const homeLockFd = openSync(homeLockPath(home), 'a', 0o600);
  const incarnation = fingerprintOf(commonDir) as RepoIncarnation;
  expect(incarnation).not.toBeNull();
  const registration: RepoRegistration = {
    id: `reg-${(n += 1)}`,
    commonDir,
    incarnation,
    checkout: repo,
    displayName: 'test',
    availability: 'available',
  };
  const lock = acquireRepoLock(commonDir);
  const runner = supervisedRunner(
    supervisionFor({ homeLockFd, build: artifactBuild().id, onHostLost: () => {} }),
    lock.fd,
  );
  const context = await RepositoryContext.build({
    registration,
    incarnation,
    checkout: repo,
    lock,
    runner,
    onUnavailable: () => {},
  });
  return { context, runner };
}

const readTrimmed = async (path: string): Promise<string> =>
  (await readFile(path, 'utf8')).trim();

/** Is this PID a live process? `kill(pid, 0)` sends nothing. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('a spawn failure that is not the host', () => {
  it('reports a missing working directory as this git call failing, not as host loss', async () => {
    // The failure mode this guards: a checkout deleted under a live context
    // makes the spawn fail with ENOENT, and reading that as host loss drains
    // and exits the service — so any client could stop the shared daemon by
    // naming a path that is not there.
    const home = await makeHome('missing-cwd');
    const lock = openSync(join(home, 'service.lock'), 'a');
    const lost: string[] = [];
    const supervision = supervisionFor({
      homeLockFd: lock,
      onHostLost: (reason) => lost.push(reason),
    });
    expect(supervision, 'the packaged host must be built for this suite').not.toBeNull();
    const runner = supervisedRunner(supervision!, null);
    const gone = join(home, 'not-there');

    const result = await runner.spawn({ args: ['rev-parse', 'HEAD'], cwd: gone });

    expect(result.code, 'the call fails').not.toBe(0);
    expect(result.stderr).toContain(gone);
    expect(lost, 'and the service is not told its host is gone').toEqual([]);
    await runner.settle();
    closeSync(lock);
  }, 60_000);
});
