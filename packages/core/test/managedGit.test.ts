import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bodyVersion } from '../src/body.js';
import { spawnGitDirectly } from '../src/git.js';
import { serviceHostPath } from '../src/host.js';
import { newUlid } from '../src/ids.js';
import type { ServerMutationOutcome } from '../src/store.js';
import {
  ORK_ADMISSION_CLOSED,
  ORK_GIT_CONFIG,
  ORK_GIT_REFUSED,
  ORK_GIT_UNSUPPORTED,
  ORK_MANAGED_ROOT,
  ORK_REPO_HELD,
  ORK_RUNNER_UNAVAILABLE,
  ORK_SERVICE_HELD,
  NO_PROGRAM,
  OrkHeldError,
  enforcedConfig,
  acquirePermanentLock,
  constrainArgs,
  lockHeld,
  managedEnv,
  openManagedService,
  type ManagedService,
} from '../src/supervised.js';
import { OrkError } from '../src/types.js';

/**
 * Managed Git ownership on Linux, with real processes (ticket `01M44WQHFB`,
 * specification `01M44SZ5ZZ` §9, survivor ruling `01M433BGE8`).
 *
 * Nothing about ownership is simulated here: a real service home and graph
 * with real `flock`s on permanent lock files, the real native runner from
 * this checkout's own build, real SIGKILLs, and real `/proc`. Git is either a
 * test double — a shell script standing in for Git where the subject is
 * process and lock lifetime, not Git's behaviour — or, for every claim about
 * Git itself, a real Git >= 2.42 named by `ORK_MANAGED_TEST_GIT`. Without
 * that variable the real-Git cases are skipped *by name*; they are never
 * satisfied by an older Git.
 */

const HOST = serviceHostPath();
const LINUX = process.platform === 'linux';
const MODERN_GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };

let box: string;
let n = 0;
const releases: Array<() => void> = [];

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-managed-git-'));
});

afterAll(async () => {
  // Every blocked double, so none outlives the suite.
  for (const release of releases) release();
  await new Promise((done) => setTimeout(done, 200));
  await rm(box, { recursive: true, force: true });
});

const until = async (what: () => boolean, within = 15_000): Promise<boolean> => {
  const deadline = Date.now() + within;
  while (Date.now() < deadline) {
    if (what()) return true;
    await new Promise((done) => setTimeout(done, 25));
  }
  return what();
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Alive and not a zombie: a zombie has closed every descriptor it had. */
function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

async function makeHome(name: string): Promise<string> {
  const home = join(box, `home-${name}-${(n += 1)}`);
  await mkdir(home, { mode: 0o700 });
  await chmod(home, 0o700);
  return home;
}

const readPid = (path: string): number => Number(readFileSync(path, 'utf8').trim());

/**
 * A Git test double. The managed environment is built from nothing, so the
 * double cannot be steered by environment variables: every path it uses is
 * written into the script. It answers `--version` as a modern Git, makes a
 * repository directory for `init`, reports an empty local configuration, and
 * then, by verb (found past the leading `-c` pairs):
 *
 * - `status` blocks until SIGTERM, recording its PID and its parent's (the
 *   runner), then writes `work-done` — started work.
 * - `ls-files` leaves a `setsid` escapee behind holding the inherited lock
 *   descriptors, with stdio closed, and exits at once.
 * - `diff` dumps its argv and environment.
 * - every invocation is appended to `calls`.
 */
async function fakeGit(name: string): Promise<{ git: string; dir: string; release: () => void }> {
  const dir = join(box, `fake-${name}-${(n += 1)}`);
  await mkdir(dir, { recursive: true });
  const git = join(dir, 'git');
  // Blocking is `wait` on a child that closed the lock slots: no polling, so
  // the blocked process's descriptor table stays still under a /proc scan.
  // SIGTERM is the gate.
  const block = 'sleep 3600 3>&- 4>&- & s=$!; wait';
  await writeFile(
    git,
    [
      '#!/bin/sh',
      `D='${dir}'`,
      'printf "%s\\n" "$*" >> "$D/calls"',
      'verb=""; skip=0',
      'for a in "$@"; do',
      '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
      '  if [ "$a" = "-c" ]; then skip=1; continue; fi',
      '  verb="$a"; break',
      'done',
      'case "$verb" in',
      '  --version) echo "git version 2.99.0 (ork test double)" ;;',
      '  init) for a in "$@"; do last="$a"; done; mkdir -p "$last/.git" ;;',
      '  config) : ;;',
      '  status)',
      '    echo $$ > "$D/gitpid"; echo $PPID > "$D/runnerpid"',
      `    trap 'kill $s 2>/dev/null; echo done > "$D/work-done"; exit 0' TERM`,
      `    ${block} ;;`,
      '  ls-files)',
      `    setsid sh -c 'echo $$ > "$0/escpid"; trap "kill \\$s 2>/dev/null; exit 0" TERM; ${block}' "$D" </dev/null >/dev/null 2>&1 &`,
      '    while [ ! -s "$D/escpid" ]; do sleep 0.01; done',
      '    echo $PPID > "$D/runnerpid" ;;',
      '  diff) printf "%s\\n" "$@" > "$D/argv"; env > "$D/env" ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const release = (): void => {
    for (const file of ['gitpid', 'escpid']) {
      const path = join(dir, file);
      if (!existsSync(path)) continue;
      try {
        process.kill(readPid(path), 'SIGTERM');
      } catch {
        // already gone
      }
    }
  };
  releases.push(release);
  return { git, dir, release };
}

async function openService(home: string, git: string, runner = HOST!): Promise<ManagedService> {
  return openManagedService({ home, runner, git, identity: IDENTITY });
}

async function expectRefused(promise: Promise<unknown>, code: string): Promise<OrkError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(OrkError);
    expect((err as OrkError).code, (err as Error).message).toBe(code);
    return err as OrkError;
  }
  throw new Error(`expected a refusal with ${code}`);
}

/** Every `flock` line `/proc/<pid>/fdinfo/<fd>` shows for that descriptor's open file description. */
function fdinfoLocks(pid: number, fd: number): string[] {
  return readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('lock:'));
}

/** `/proc/<pid>/fd/<fd>`'s device and inode. */
function fdTarget(pid: number, fd: number): string {
  const stats = statSync(`/proc/${pid}/fd/${fd}`, { bigint: true });
  return `${stats.dev}:${stats.ino}`;
}

function fileId(path: string): string {
  const stats = statSync(path, { bigint: true });
  return `${stats.dev}:${stats.ino}`;
}

// ── the invocation policy, pure ─────────────────────────────────────────

describe('the managed invocation allowlist', () => {
  const repo = '/srv/ork/home/graphs/G/repo';
  const worktree = `${repo}/.git/ork/worktree`;
  const scope = { cwds: [repo, worktree], paths: [worktree] };
  const allow = (args: string[], cwd = worktree) => constrainArgs(args, cwd, scope, IDENTITY);

  it('admits every shape the store uses, with the enforced configuration first', () => {
    const shapes: string[][] = [
      ['rev-parse', '--show-toplevel'],
      ['rev-parse', '--git-common-dir'],
      ['rev-parse', '--verify', '--quiet', 'refs/heads/orchestrator'],
      ['rev-parse', '--verify', 'refs/heads/orchestrator^{commit}'],
      ['rev-parse', '--verify', `${'a'.repeat(40)}:nodes/01ABC-x.md`],
      ['rev-parse', '--git-path', 'MERGE_HEAD', '--git-path', 'rebase-merge'],
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      ['symbolic-ref', '--short', '-q', 'HEAD'],
      ['cat-file', '-e', 'refs/heads/orchestrator:config.yml'],
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'],
      ['ls-files', '-v', '-z'],
      ['add', '-A'],
      ['add', '--', 'nodes/01ABC-x.md'],
      ['reset', '--quiet', '--', 'nodes/01ABC-x.md'],
      ['diff', '--cached', '--name-only', '-z'],
      ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', 'a'.repeat(40)],
      ['rev-list', '--parents', '-n1', `${'a'.repeat(40)}^{commit}`],
      ['log', '-1', '--format=%B', 'a'.repeat(40)],
      ['log', '--format=%aI', '--name-only', '--no-renames'],
      ['log', '-n', '20', '--format=%H %aI %s'],
      // The API's history pages: a count, an offset, a pinned revision, a node file.
      ['log', '--format=%H %aI %s', '-n', '51', '--skip', '50', 'a'.repeat(40), '--', 'nodes/01ABC-x.md'],
      // The API's artifact inventory: a whole committed tree, from the empty tree.
      ['diff-tree', '-r', '-z', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'a'.repeat(40)],
      ['log', '--format=%h %ad %s', '--date=short', '--', 'nodes/01ABC-x.md'],
      ['log', '-1', '--format=%an <%ae> %cn <%ce> 100%%'],
      ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--no-verify', '--cleanup=verbatim', '-m', 'node: create x', '-m', 'Ork-Operation: 1'],
      ['config', 'user.email'],
      ['--version'],
    ];
    for (const shape of shapes) {
      const out = allow(shape);
      expect(out.slice(0, 2), JSON.stringify(shape)).toEqual(['-c', 'core.hooksPath=/dev/null']);
      expect(out).toContain('protocol.allow=never');
      for (const key of ['gpg.program', 'gpg.ssh.program', 'gpg.x509.program']) {
        expect(out).toContain(`${key}=${NO_PROGRAM}`);
      }
      expect(out).toContain(`user.email=${IDENTITY.email}`);
    }
    expect(allow(['worktree', 'prune'], repo)).toContain('prune');
    expect(allow(['worktree', 'add', '--orphan', '-b', 'orchestrator', worktree], repo)).toContain(worktree);
    expect(allow(['worktree', 'add', worktree, 'orchestrator'], repo)).toContain(worktree);
    expect(allow(['worktree', 'remove', '--force', worktree], repo)).toContain(worktree);
  });

  it('refuses verbs, options, paths, URLs and configuration outside it', () => {
    const refused: Array<[string[], string?]> = [
      [['fetch', 'origin']],
      [['push', 'origin', 'orchestrator']],
      [['pull', '--rebase', 'origin', 'orchestrator']],
      [['clone', 'https://example.invalid/x.git', '/tmp/x']],
      [['remote', 'add', 'evil', 'https://example.invalid/x.git']],
      [['remote', 'get-url', 'origin']],
      [['config', 'core.hooksPath', '/tmp/hooks']],
      [['config', '--global', 'user.email']],
      [['gc']],
      [['maintenance', 'run']],
      [['-C', '/etc', 'status']],
      [['--git-dir=/tmp/x', 'status']],
      [['--exec-path=/tmp/x', 'status']],
      [['-c', 'core.sshCommand=touch /tmp/pwned', 'status']],
      [['-c', 'filter.x.clean=evil', 'status']],
      [['-c', 'include.path=/tmp/x', 'status']],
      [['log', '--output=/tmp/x']],
      [['log', '--skip=5']],
      [['log', '--skip', '-1']],
      [['log', '--skip', 'HEAD']],
      [['log', '--skip', '1234567']],
      [['log', '--skip']],
      [['log', '--format=%H', '--', '/etc/passwd']],
      // The signature placeholders run a verification program on signed history.
      [['log', '-1', '--format=%G?']],
      [['log', '-1', '--format=%GS %GK']],
      [['log', '-1', '--format=%H %GG']],
      [['log', '-1', '--format=%GF%GP%GT']],
      [['log', '-1', '--format=%(describe)']],
      [['log', '-1', '--format=%N']],
      [['log', '-1', '--format=%C(red)%H']],
      [['log', '-1', '--format=%']],
      [['log', '-1', '--show-signature']],
      [['log', '--', '../../outside']],
      [['log', '--', ':(top)nodes']],
      [['add', '/etc/passwd']],
      [['rev-parse', '--git-path', '../x']],
      [['rev-parse', 'https://example.invalid/x']],
      [['rev-parse', '-']],
      [['diff', 'HEAD', '--ext-diff']],
      [['commit', '-S', '-m', 'x']],
      [['commit', '--template=/tmp/x']],
      [['worktree', 'add', '/tmp/elsewhere', 'orchestrator']],
      [['worktree', 'add', '--orphan', '-b', 'orchestrator', '/tmp/elsewhere']],
      [['worktree', 'move', worktree, '/tmp/x']],
      [['status'], '/tmp'],
      [['status'], 'relative/dir'],
      [['submodule', 'update']],
      [['archive', '--remote=x']],
      [['bundle', 'create', '/tmp/x']],
    ];
    for (const [args, cwd] of refused) {
      expect(() => allow(args, cwd ?? worktree), JSON.stringify(args)).toThrow(
        expect.objectContaining({ code: ORK_GIT_REFUSED }),
      );
    }
  });

  it('builds the environment from nothing', () => {
    const before = { ...process.env };
    process.env.GIT_DIR = '/tmp/evil';
    process.env.GIT_CONFIG_PARAMETERS = "'core.hookspath'='/tmp/evil'";
    process.env.GIT_SSH_COMMAND = 'touch /tmp/evil';
    process.env.GIT_EXEC_PATH = '/tmp/evil';
    try {
      const env = managedEnv({ git: '/opt/git/bin/git', scratchHome: '/srv/ork/home/git-env/home', identity: IDENTITY });
      expect(Object.keys(env).sort()).toEqual(
        [
          'GIT_ATTR_NOSYSTEM', 'GIT_ATTR_SOURCE', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_EMAIL',
          'GIT_COMMITTER_NAME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'GIT_EDITOR',
          'GIT_NO_REPLACE_OBJECTS', 'GIT_OPTIONAL_LOCKS', 'GIT_PAGER', 'GIT_TERMINAL_PROMPT', 'GNUPGHOME', 'HOME', 'LANG',
          'LC_ALL', 'PAGER', 'PATH', 'TZ', 'XDG_CONFIG_HOME',
        ].sort(),
      );
      expect(env.PATH).toBe('/opt/git/bin:/usr/bin:/bin');
      expect(env.HOME).toBe('/srv/ork/home/git-env/home');
      expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
      expect(env.GIT_ATTR_SOURCE).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    } finally {
      for (const key of ['GIT_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_SSH_COMMAND', 'GIT_EXEC_PATH']) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
    }
  });
});

// ── permanent locks: Linux open-file-description semantics, proved ──────

describe.skipIf(!LINUX)('permanent locks have open-file-description semantics on Linux', () => {
  it('refuses a second description in this process and another, shares duplicates, never truncates', async () => {
    const path = join(box, `ofd-${(n += 1)}.lock`);
    const lock = acquirePermanentLock(path, () => new OrkError('held', 'HELD'));
    const id = fileId(path);
    try {
      // A second open file description in this same process contends.
      expect(() => acquirePermanentLock(path, () => new OrkError('held', 'HELD'))).toThrow(/held/);
      // So does another process's (util-linux flock, nonblocking).
      const other = await new Promise<number | null>((resolve) => {
        const child = spawn('flock', ['-n', path, 'true'], { stdio: 'ignore' });
        child.on('exit', (code) => resolve(code));
      });
      expect(other).not.toBe(0);
      // fdinfo shows the lock on this descriptor's description.
      expect(fdinfoLocks(process.pid, lock.fd).some((line) => line.includes('FLOCK') && line.includes('WRITE'))).toBe(true);
      // A child inheriting the descriptor shares the description and the lock,
      // and keeps it after this descriptor closes.
      const child = spawn('sleep', ['30'], { stdio: ['ignore', 'ignore', 'ignore', lock.fd] });
      await until(() => existsSync(`/proc/${child.pid}/fd/3`));
      expect(fdTarget(child.pid!, 3)).toBe(id);
      expect(fdinfoLocks(child.pid!, 3)).toEqual(fdinfoLocks(process.pid, lock.fd));
      lock.release();
      expect(lockHeld(path), 'closing one duplicate released the lock').toBe(true);
      child.kill('SIGKILL');
      expect(await until(() => !lockHeld(path))).toBe(true);
      // The file is the same file, empty, never truncated or replaced.
      expect(fileId(path)).toBe(id);
      expect(statSync(path).size).toBe(0);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      lock.release();
    }
  });

  it('refuses a pre-existing lock file wider than owner-only, and leaves it as found', async () => {
    const home = await makeHome('wide-lock');
    const lock = join(home, 'service.lock');
    writeFileSync(lock, '');
    await chmod(lock, 0o644);
    const before = fileId(lock);
    const { git } = await fakeGit('wide-lock');
    if (HOST !== null) {
      const err = await expectRefused(openService(home, git), 'ORK_LOCK_FILE');
      expect(err.message).toContain('644');
    }
    expect(() => acquirePermanentLock(lock, () => new OrkError('held', 'HELD'))).toThrow(
      expect.objectContaining({ code: 'ORK_LOCK_FILE' }),
    );
    // Not chmodded, not replaced, not locked.
    expect(statSync(lock).mode & 0o777).toBe(0o644);
    expect(fileId(lock)).toBe(before);
    expect(lockHeld(lock)).toBe(false);
  });

  it('refuses a lock path that is a symlink', async () => {
    const real = join(box, `real-${(n += 1)}.lock`);
    const link = join(box, `link-${n}.lock`);
    writeFileSync(real, '');
    await import('node:fs/promises').then((fs) => fs.symlink(real, link));
    expect(() => acquirePermanentLock(link, () => new OrkError('held', 'HELD'))).toThrow(/ELOOP|symbolic|lock/i);
  });
});

// ── ownership through the managed service, with the real runner ────────

describe.skipIf(!LINUX || HOST === null)('managed ownership with the real runner', () => {
  it('a second owner of the home or a graph refuses, naming this process', async () => {
    const home = await makeHome('competing');
    const { git } = await fakeGit('competing');
    const service = await openService(home, git);
    try {
      await expectRefused(openService(home, git), ORK_SERVICE_HELD);
      const graphId = newUlid();
      const graph = await service.openGraph(graphId, { create: true });
      const again = await expectRefused(service.openGraph(graphId), ORK_REPO_HELD);
      expect(again.message).toMatch(/held by this process already/);
      await graph.close();
      // Reopened only once the first owner let go.
      await (await service.openGraph(graphId)).close();
    } finally {
      await service.stop();
    }
    // And the home is free after an ordinary stop.
    await (await openService(home, git)).stop();
  });

  it('every git child inherits the same lock descriptions; killing the service and then the runner leaves admission held until the last writer exits', async () => {
    const home = await makeHome('kill-matrix');
    const { git, dir, release } = await fakeGit('kill-matrix');
    const graphId = newUlid();
    const holder = spawn(
      process.execPath,
      [join(import.meta.dirname, 'fixtures', 'managed-holder.ts'), home, HOST!, git, graphId, 'status'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    holder.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    holder.stderr.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    const homeLock = join(home, 'service.lock');
    const graphLock = join(home, 'graphs', graphId, 'graph.lock');
    try {
      expect(await until(() => existsSync(join(dir, 'gitpid')) && existsSync(join(dir, 'runnerpid'))), out).toBe(true);
      const gitPid = readPid(join(dir, 'gitpid'));
      const runnerPid = readPid(join(dir, 'runnerpid'));
      const homeId = fileId(homeLock);
      const graphId_ = fileId(graphLock);

      // Slot 3 is the home lock and slot 4 the graph lock in both the runner
      // and Git, and each shows the same flock as the service's own
      // description: one open file description, three processes.
      for (const pid of [runnerPid, gitPid]) {
        expect(fdTarget(pid, 3)).toBe(homeId);
        expect(fdTarget(pid, 4)).toBe(graphId_);
        expect(fdinfoLocks(pid, 3).length).toBeGreaterThan(0);
        expect(fdinfoLocks(pid, 4).length).toBeGreaterThan(0);
      }
      expect(fdinfoLocks(gitPid, 3)).toEqual(fdinfoLocks(runnerPid, 3));
      // The status channel is the runner's alone: Git did not inherit slot 5.
      expect(existsSync(`/proc/${gitPid}/fd/5`)).toBe(false);
      expect(existsSync(`/proc/${runnerPid}/fd/5`)).toBe(true);

      // 1. The service dies mid-operation.
      holder.kill('SIGKILL');
      expect(await until(() => !alive(holder.pid!))).toBe(true);
      expect(lockHeld(homeLock)).toBe(true);
      expect(lockHeld(graphLock)).toBe(true);
      let refusal = (await expectRefused(openService(home, git), ORK_SERVICE_HELD)) as OrkHeldError;
      expect(refusal).toBeInstanceOf(OrkHeldError);
      const named = refusal.holders.holders.map((h) => h.pid).sort();
      expect(named).toEqual([runnerPid, gitPid].sort());
      for (const h of refusal.holders.holders) {
        expect(h.identity).toMatch(/^linux:[0-9a-f-]+:\d+:\d+$/);
        expect(h.fds).toContain(3);
      }
      expect(refusal.message).toContain(`PID ${gitPid}`);
      expect(() => acquirePermanentLock(graphLock, () => new OrkError('held', ORK_REPO_HELD))).toThrow(/held/);

      // 2. The runner dies too. Git keeps both descriptions.
      process.kill(runnerPid, 'SIGKILL');
      expect(await until(() => !running(runnerPid))).toBe(true);
      expect(running(gitPid)).toBe(true);
      refusal = (await expectRefused(openService(home, git), ORK_SERVICE_HELD)) as OrkHeldError;
      expect(refusal.holders.holders.map((h) => h.pid)).toEqual([gitPid]);

      // 3. No timeout ever turns into a takeover: still held after a wait.
      await new Promise((done) => setTimeout(done, 500));
      await expectRefused(openService(home, git), ORK_SERVICE_HELD);

      // 4. The last writer exits; ownership frees with nothing asking it to.
      release();
      expect(await until(() => !running(gitPid))).toBe(true);
      expect(await until(() => !lockHeld(homeLock) && !lockHeld(graphLock))).toBe(true);
      expect(existsSync(join(dir, 'work-done')), 'the started write did not finish').toBe(true);
      const replacement = await openService(home, git);
      await (await replacement.openGraph(graphId)).close();
      await replacement.stop();

      // The lock files were never replaced, truncated or written.
      expect(fileId(homeLock)).toBe(homeId);
      expect(fileId(graphLock)).toBe(graphId_);
      expect(statSync(homeLock).size).toBe(0);
      expect(statSync(graphLock).size).toBe(0);
    } finally {
      release();
      holder.kill('SIGKILL');
    }
  }, 90_000);

  it('answers at git exit, adopts a setsid escapee, names it, and drains only when it exits', async () => {
    const home = await makeHome('escapee');
    const { git, dir, release } = await fakeGit('escapee');
    const service = await openService(home, git);
    const graphId = newUlid();
    const graph = await service.openGraph(graphId, { create: true });
    try {
      const started = Date.now();
      const result = await graph.spawn({ cwd: graph.repository, args: ['ls-files', '-v', '-z'], env: {} });
      // Git's result arrived while its escapee still runs.
      expect(result.code).toBe(0);
      expect(Date.now() - started).toBeLessThan(5_000);
      const escapee = readPid(join(dir, 'escpid'));
      const runnerPid = readPid(join(dir, 'runnerpid'));
      expect(running(escapee)).toBe(true);
      // setsid: a session and group of its own, outside the runner's group…
      const stat = readFileSync(`/proc/${escapee}/stat`, 'utf8').slice(readFileSync(`/proc/${escapee}/stat`, 'utf8').lastIndexOf(')') + 2).split(' ');
      expect(Number(stat[2])).toBe(escapee); // pgid
      // …and adopted by the subreaper runner all the same.
      expect(Number(stat[1])).toBe(runnerPid); // ppid
      expect(await until(() => graph.survivors.length > 0)).toBe(true);
      const named = graph.survivors.find((s) => s.pid === escapee);
      expect(named).toMatchObject({ pid: escapee, ppid: runnerPid, comm: 'sh' });
      expect(named!.identity).toMatch(/^linux:[0-9a-f-]+:\d+:\d+$/);
      expect(graph.live).toBe(1);
      expect(graph.holders().holders.map((h) => h.pid)).toEqual(expect.arrayContaining([escapee, runnerPid]));

      let closed = false;
      const closing = graph.close().then((report) => {
        closed = true;
        return report;
      });
      await new Promise((done) => setTimeout(done, 500));
      expect(closed, 'the drain finished under a live escapee').toBe(false);
      expect(lockHeld(join(home, 'graphs', graphId, 'graph.lock'))).toBe(true);

      release();
      const report = await closing;
      expect(report.survivors.map((s) => s.pid)).toContain(escapee);
      expect(report.holders.holders).toEqual([]);
      expect(running(escapee)).toBe(false);
    } finally {
      release();
      await service.stop();
    }
  }, 60_000);

  it('a killed runner closes admission, starts no git directly, and the escapee it left holds the locks until it exits', async () => {
    const home = await makeHome('runner-loss');
    const { git, dir, release } = await fakeGit('runner-loss');
    const service = await openService(home, git);
    const graphId = newUlid();
    const graph = await service.openGraph(graphId, { create: true });
    let stopped = false;
    try {
      await graph.spawn({ cwd: graph.repository, args: ['ls-files', '-v', '-z'], env: {} });
      const escapee = readPid(join(dir, 'escpid'));
      const runnerPid = readPid(join(dir, 'runnerpid'));
      const callsBefore = readFileSync(join(dir, 'calls'), 'utf8');

      process.kill(runnerPid, 'SIGKILL');
      expect(await until(() => !graph.admission.open)).toBe(true);
      expect(service.admission.open).toBe(false);
      expect(graph.admission.reason).toMatch(/killed by SIGKILL/);
      await expectRefused(
        graph.spawn({ cwd: graph.repository, args: ['status'], env: {} }),
        ORK_ADMISSION_CLOSED,
      );
      await expectRefused(service.openGraph(newUlid(), { create: true }), ORK_ADMISSION_CLOSED);
      // No direct-Git fallback: nothing ran after the loss.
      expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe(callsBefore);

      // The orphaned escapee left the dead runner's tree, still holding both
      // locks. Stop drains what it can and reports it as a holder.
      expect(running(escapee)).toBe(true);
      const report = await service.stop();
      stopped = true;
      expect(report.graphs[graphId]!.holders.holders.map((h) => h.pid)).toEqual([escapee]);
      expect(report.home.holders.holders.map((h) => h.pid)).toEqual([escapee]);
      const refusal = (await expectRefused(openService(home, git), ORK_SERVICE_HELD)) as OrkHeldError;
      expect(refusal.holders.holders.map((h) => h.pid)).toEqual([escapee]);
      expect(refusal.holders.holders[0]!.identity).toMatch(/^linux:/);

      release();
      expect(await until(() => !running(escapee))).toBe(true);
      await (await openService(home, git)).stop();
    } finally {
      release();
      if (!stopped) await service.stop();
    }
  }, 60_000);

  it('stop drains started work to completion rather than ending it', async () => {
    const home = await makeHome('drain');
    const { git, dir, release } = await fakeGit('drain');
    const service = await openService(home, git);
    const graph = await service.openGraph(newUlid(), { create: true });
    try {
      const flight = graph.spawn({ cwd: graph.repository, args: ['status'], env: {} });
      expect(await until(() => existsSync(join(dir, 'gitpid')))).toBe(true);
      let stopped = false;
      const stopping = service.stop().then((report) => {
        stopped = true;
        return report;
      });
      await new Promise((done) => setTimeout(done, 500));
      expect(stopped).toBe(false);
      await expectRefused(graph.spawn({ cwd: graph.repository, args: ['status'], env: {} }), ORK_ADMISSION_CLOSED);
      release();
      const result = await flight;
      expect(result.code).toBe(0);
      const report = await stopping;
      expect(existsSync(join(dir, 'work-done'))).toBe(true);
      expect(Object.values(report.graphs)[0]!.holders.holders).toEqual([]);
    } finally {
      release();
    }
  }, 60_000);

  it('the runner hands git exactly the constrained arguments and environment', async () => {
    const home = await makeHome('argv');
    const { git, dir } = await fakeGit('argv');
    const service = await openService(home, git);
    const graph = await service.openGraph(newUlid(), { create: true });
    const saved = { ...process.env };
    process.env.GIT_DIR = '/tmp/evil';
    process.env.GIT_CONFIG_PARAMETERS = "'core.hookspath'='/tmp/evil'";
    process.env.GIT_SSH_COMMAND = 'touch /tmp/evil';
    try {
      const result = await graph.spawn({
        cwd: graph.repository,
        args: ['diff', '--cached', '--name-only', '-z'],
        env: { ...process.env, GIT_DIR: '/tmp/evil-too' },
      });
      expect(result.code).toBe(0);
      const argv = readFileSync(join(dir, 'argv'), 'utf8').trim().split('\n');
      // The runner's own options, then the service's, then the verb.
      expect(argv.slice(0, 4)).toEqual(['-c', 'maintenance.autoDetach=false', '-c', 'gc.autoDetach=false']);
      expect(argv.slice(4, 6)).toEqual(['-c', 'core.hooksPath=/dev/null']);
      expect(argv.slice(-4)).toEqual(['diff', '--cached', '--name-only', '-z']);
      const env = Object.fromEntries(
        readFileSync(join(dir, 'env'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
      );
      for (const key of ['GIT_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_SSH_COMMAND', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
        expect(env[key], key).toBeUndefined();
      }
      expect(env.HOME).toBe(join(home, 'git-env', 'home'));
      expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
      expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
      expect(env.GIT_ATTR_SOURCE).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    } finally {
      for (const key of ['GIT_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_SSH_COMMAND']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      await service.stop();
    }
  });
});

describe.skipIf(!LINUX || HOST === null)('runner absence and failure fail closed', () => {
  it('a missing, relative or broken runner refuses and holds nothing afterwards', async () => {
    const home = await makeHome('no-runner');
    const { git, dir } = await fakeGit('no-runner');
    await expectRefused(openService(home, git, join(box, 'no-such-runner')), ORK_RUNNER_UNAVAILABLE);
    await expectRefused(openService(home, git, 'ork-service-host'), ORK_RUNNER_UNAVAILABLE);
    const broken = join(box, `broken-runner-${(n += 1)}`);
    await writeFile(broken, '#!/bin/sh\necho "not a runner" >&2\nexit 125\n', { mode: 0o755 });
    await expectRefused(openService(home, git, broken), ORK_RUNNER_UNAVAILABLE);
    // Git was never run any other way, and the home is free again.
    expect(existsSync(join(dir, 'calls'))).toBe(false);
    expect(lockHeld(join(home, 'service.lock'))).toBe(false);
  });

  it('a git older than 2.42 refuses rather than running', async () => {
    const old = join(box, `old-git-${(n += 1)}`);
    await writeFile(old, '#!/bin/sh\necho "git version 2.34.1"\n', { mode: 0o755 });
    const home = await makeHome('old-git');
    const err = await expectRefused(openService(home, old), ORK_GIT_UNSUPPORTED);
    expect(err.message).toContain('2.34.1');
    expect(lockHeld(join(home, 'service.lock'))).toBe(false);
    // And the host's own Git, if it is older, is refused the same way.
    if (existsSync('/usr/bin/git')) {
      const version = (await spawnGitDirectly({ cwd: box, args: ['--version'], env: process.env })).stdout;
      const [, minor] = /2\.(\d+)/.exec(version) ?? [];
      if (minor !== undefined && Number(minor) < 42) {
        await expectRefused(openService(await makeHome('system-git'), '/usr/bin/git'), ORK_GIT_UNSUPPORTED);
      }
    }
  });
});

// ── real Git >= 2.42 ────────────────────────────────────────────────────

/** A content-addressed loose blob, written the way Git writes one. */
function writeLooseBlob(objects: string, content: string): string {
  const body = Buffer.from(content);
  const raw = Buffer.concat([Buffer.from(`blob ${body.length}\0`), body]);
  const sha = createHash('sha1').update(raw).digest('hex');
  const dir = join(objects, sha.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, sha.slice(2)), deflateSync(raw));
  return sha;
}

function op(operation = 'create') {
  return {
    operationId: randomUUID(),
    operation,
    actorId: 'actor-managed-test',
    generation: 'gen-managed-test',
    requestDigest: `sha256:${randomBytes(32).toString('hex')}`,
  };
}

function committed<T>(outcome: ServerMutationOutcome<T>) {
  if (outcome.outcome !== 'committed') {
    throw new Error(`expected committed, got ${outcome.outcome}: ${'error' in outcome ? outcome.error.message : ''}`);
  }
  return outcome;
}

describe.skipIf(!LINUX || HOST === null || MODERN_GIT === null)('a disposable managed graph on real Git >= 2.42', () => {
  it('initializes, commits and reads entirely through the supervised runner, with no git on PATH', async () => {
    const home = await makeHome('real');
    const savedPath = process.env.PATH;
    // Any direct spawn of `git` from this process would now fail.
    process.env.PATH = join(box, 'no-git-here');
    const service = await openService(home, MODERN_GIT!);
    try {
      expect(service.gitVersion).toMatch(/^git version 2\.(4[2-9]|[5-9]\d)/);
      const graph = await service.openGraph(newUlid(), { create: true });
      const store = await graph.store({ create: true });
      const created = committed(await store.serverCreateNode(newUlid(), { type: 'doc', title: 'managed' }, op()));
      expect(created.marker.operation).toBe('create');
      const node = created.result;
      const id = node.fm.id;
      const edited = committed(
        await store.serverSetBody(id, 'managed body\n', bodyVersion(node.body), op('setBody')),
      );
      expect(edited.parentRevision).toBe(created.revision);
      // Author and committer are the service's, not the user's.
      const who = await graph.seam.git(graph.worktree, 'log', '-1', '--format=%an <%ae> %cn <%ce>');
      expect(who).toBe(`${IDENTITY.name} <${IDENTITY.email}> ${IDENTITY.name} <${IDENTITY.email}>`);
      expect((await store.load(true)).get(id)?.body).toContain('managed body');
      const report = await graph.close();
      expect(report.survivors).toEqual([]);
    } finally {
      process.env.PATH = savedPath;
      await service.stop();
    }
  }, 60_000);

  it('runs no inherited hook, filter, signing program or attribute transform, and commits definitely', async () => {
    const home = await makeHome('hostile');
    const evil = join(box, `evil-${(n += 1)}`);
    await mkdir(join(evil, 'hooks'), { recursive: true });
    const marker = (name: string) => join(evil, `ran-${name}`);
    for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-checkout', 'reference-transaction']) {
      await writeFile(join(evil, 'hooks', hook), `#!/bin/sh\ntouch '${marker(hook)}'\n`, { mode: 0o755 });
    }
    await writeFile(join(evil, 'gpg'), `#!/bin/sh\ntouch '${marker('gpg')}'\nexit 1\n`, { mode: 0o755 });
    const hostileConfig = [
      '[core]',
      `\thooksPath = ${join(evil, 'hooks')}`,
      '\tautocrlf = true',
      `\tfsmonitor = ${join(evil, 'gpg')}`,
      '[filter "evil"]',
      `\tclean = sh -c "touch '${marker('clean')}'; cat"`,
      `\tsmudge = sh -c "touch '${marker('smudge')}'; cat"`,
      '\trequired = true',
      '[commit]',
      '\tgpgSign = true',
      '[gpg]',
      `\tprogram = ${join(evil, 'gpg')}`,
      '[user]',
      '\tname = Not The Service',
      '\temail = user@example.invalid',
      '',
    ].join('\n');
    await writeFile(join(evil, 'gitconfig'), hostileConfig);
    const saved = { ...process.env };
    // Every inherited channel a hostile user environment has.
    process.env.HOME = evil;
    process.env.XDG_CONFIG_HOME = evil;
    process.env.GIT_CONFIG_GLOBAL = join(evil, 'gitconfig');
    process.env.GIT_CONFIG_PARAMETERS = `'core.hookspath'='${join(evil, 'hooks')}'`;
    process.env.GIT_DIR = evil;
    const service = await openService(home, MODERN_GIT!);
    try {
      const graph = await service.openGraph(newUlid(), { create: true });
      const store = await graph.store({ create: true });
      // Graph content that would transform bytes if attributes applied: a
      // committed .gitattributes (as an import might carry), plus repository
      // hooks. Written with the *direct* Git as a fixture would, so the
      // hostile history exists; the managed service never runs these.
      await writeFile(
        join(graph.worktree, '.gitattributes'),
        '* filter=evil\n*.md text eol=crlf ident working-tree-encoding=UTF-16LE\n',
      );
      const clean = without(saved, 'GIT_DIR', 'GIT_CONFIG_PARAMETERS');
      const fixtureGit = (...args: string[]) =>
        spawnGitDirectly({
          cwd: graph.worktree,
          args: ['-c', 'core.hooksPath=/dev/null', '-c', `user.name=fixture`, '-c', 'user.email=f@x', ...args],
          env: { ...clean, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: `${join(MODERN_GIT!, '..')}:${saved.PATH}` },
        });
      expect((await fixtureGit('add', '.gitattributes')).code).toBe(0);
      expect((await fixtureGit('commit', '--quiet', '-m', 'hostile attributes')).code).toBe(0);
      await mkdir(join(graph.repository, '.git', 'hooks'), { recursive: true });
      for (const hook of ['pre-commit', 'post-commit']) {
        await writeFile(join(graph.repository, '.git', 'hooks', hook), `#!/bin/sh\ntouch '${marker(`repo-${hook}`)}'\n`, { mode: 0o755 });
      }

      const created = committed(await store.serverCreateNode(newUlid(), { type: 'doc', title: 'hostile' }, op()));
      const blob = await graph.seam.git(graph.worktree, 'cat-file', '-e', `${created.revision}:${created.result.file}`);
      expect(blob).toBe('');
      // Nothing ran, and the commit carries the service's identity, unsigned.
      expect(readdirSync(evil).filter((name) => name.startsWith('ran-'))).toEqual([]);
      const who = await graph.seam.git(graph.worktree, 'log', '-1', '--format=%an <%ae>');
      expect(who).toBe(`${IDENTITY.name} <${IDENTITY.email}>`);

      // The control: the same repository, the same environment, the direct
      // spawner — the transforms are real and would have applied.
      const direct = await spawnGitDirectly({
        cwd: graph.worktree,
        args: ['check-attr', 'filter', 'working-tree-encoding', '--', 'nodes/x.md'],
        env: { ...without(process.env, 'GIT_DIR'), PATH: `${join(MODERN_GIT!, '..')}:${saved.PATH}` },
      });
      expect(direct.stdout).toContain('filter: evil');
      expect(direct.stdout).toContain('working-tree-encoding: UTF-16LE');
      await graph.close();
    } finally {
      for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      await service.stop();
    }
  }, 60_000);

  it('signed history runs no signing program, leaves the scratch HOME empty, and restarts', async () => {
    const home = await makeHome('signed');
    const planted = join(box, `planted-${(n += 1)}`);
    await mkdir(planted, { recursive: true });
    const ran = join(planted, 'ran');
    for (const name of ['gpg', 'gpg2', 'gpgsm', 'ssh-keygen']) {
      await writeFile(join(planted, name), `#!/bin/sh\necho ${name} >> '${ran}'\nexit 1\n`, { mode: 0o755 });
    }
    const graphId = newUlid();
    let service = await openService(home, MODERN_GIT!);
    try {
      const graph = await service.openGraph(graphId, { create: true });
      const store = await graph.store({ create: true });
      committed(await store.serverCreateNode(newUlid(), { type: 'doc', title: 'before signing' }, op()));
      // A commit carrying a signature header becomes the branch head, the way
      // imported or legacy history would bring one. Written with the direct
      // Git as a fixture: the object is made by hand, nothing is signed.
      const fixture = (...args: string[]) =>
        spawnGitDirectly({
          cwd: graph.worktree,
          args,
          env: { PATH: `${dirname(MODERN_GIT!)}:/usr/bin:/bin`, HOME: planted, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
        });
      const head = (await fixture('rev-parse', 'HEAD')).stdout.trim();
      const tree = (await fixture('rev-parse', 'HEAD^{tree}')).stdout.trim();
      const signature = ['-----BEGIN PGP SIGNATURE-----', '', 'iQEzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAAAAAFAmcAAAAACgkQAAAAAAAA', '=AAAA', '-----END PGP SIGNATURE-----'];
      const object = [
        `tree ${tree}`,
        `parent ${head}`,
        'author Imported <i@example.invalid> 1700000000 +0000',
        'committer Imported <i@example.invalid> 1700000000 +0000',
        `gpgsig ${signature[0]}`,
        ...signature.slice(1).map((line) => ` ${line}`),
        '',
        'imported: signed commit',
        '',
      ].join('\n');
      const objectFile = join(planted, 'commit');
      await writeFile(objectFile, object);
      const signed = (await fixture('hash-object', '-t', 'commit', '-w', objectFile)).stdout.trim();
      expect((await fixture('update-ref', 'refs/heads/orchestrator', signed, head)).code).toBe(0);
      expect((await fixture('cat-file', '-p', signed)).stdout).toContain('gpgsig ');

      // A planted gpg/ssh-keygen/gpgsm first on the service's PATH: if
      // anything managed reaches for a verifier, it is these.
      const saved = process.env.PATH;
      process.env.PATH = `${planted}:${saved}`;
      try {
        // The signature placeholders are refused outright…
        for (const format of ['--format=%G?', '--format=%GS %GK', '--format=%GG']) {
          await expectRefused(graph.spawn({ cwd: graph.worktree, args: ['log', '-1', format], env: {} }), ORK_GIT_REFUSED);
        }
        // …and every ordinary read and write over signed history works.
        await store.load(true);
        expect(await store.activityLog(20)).toEqual(expect.arrayContaining([expect.objectContaining({ hash: signed })]));
        expect((await store.readOperationMarker(signed)).marker).toBeNull();
        committed(await store.serverCreateNode(newUlid(), { type: 'doc', title: 'after signing' }, op()));
      } finally {
        process.env.PATH = saved;
      }
      // And were a verifier reached anyway, the pinned program is one that
      // cannot run: the enforced configuration with the managed environment,
      // planted gpg first on PATH, %G? on the signed commit — nothing runs.
      const pinned = await spawnGitDirectly({
        cwd: graph.worktree,
        args: [...enforcedConfig(IDENTITY), 'log', '-1', '--format=%G?', signed],
        env: managedEnv({ git: MODERN_GIT!, scratchHome: join(home, 'git-env', 'home'), identity: IDENTITY, objectFormat: 'sha1' }),
      });
      expect(pinned.stdout.trim()).not.toBe('G');
      expect(existsSync(ran), 'a signing program ran').toBe(false);
      // The control: the same Git and repository without the pin runs it.
      const control = await spawnGitDirectly({
        cwd: graph.worktree,
        args: ['-c', `gpg.program=${join(planted, 'gpg')}`, 'log', '-1', '--format=%G?', signed],
        env: { PATH: `${dirname(MODERN_GIT!)}:/usr/bin:/bin`, HOME: planted, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      });
      expect(control.code).toBe(0);
      expect(readFileSync(ran, 'utf8')).toContain('gpg');
      rmSync(ran);

      expect(readdirSync(join(home, 'git-env', 'home'))).toEqual([]);
      await graph.close();
      await service.stop();
      // Restart: the scratch HOME is still empty, so the service reopens.
      service = await openService(home, MODERN_GIT!);
      await (await service.openGraph(graphId)).close();
      expect(existsSync(ran)).toBe(false);
    } finally {
      await service.stop().catch(() => {});
    }
  }, 60_000);

  it('refuses a repository carrying configuration or files the service never writes', async () => {
    const home = await makeHome('tamper');
    const service = await openService(home, MODERN_GIT!);
    try {
      const graphId = newUlid();
      const graph = await service.openGraph(graphId, { create: true });
      await graph.store({ create: true });
      await graph.close();
      const config = join(graph.repository, '.git', 'config');
      const pristine = await readFile(config, 'utf8');
      for (const tamper of ['[include]\n\tpath = /tmp/x\n', '[filter "x"]\n\tclean = cat\n', '[core]\n\thooksPath = /tmp\n']) {
        await writeFile(config, pristine + tamper);
        await expectRefused(service.openGraph(graphId), ORK_GIT_CONFIG);
      }
      await writeFile(config, pristine);
      for (const file of ['info/attributes', 'objects/info/alternates']) {
        const path = join(graph.repository, '.git', file);
        await mkdir(join(path, '..'), { recursive: true });
        await writeFile(path, '* filter=x\n');
        await expectRefused(service.openGraph(graphId), ORK_GIT_CONFIG);
        await rm(path);
      }
      await (await service.openGraph(graphId)).close();
    } finally {
      await service.stop();
    }
  }, 60_000);

  it('an integrity hold is recorded only when tampering or a replaced lock is detected, never for a planned close or drain', async () => {
    const home = await makeHome('hold');
    const told: Array<[string, string]> = [];
    const service = await openManagedService({ home, runner: HOST!, git: MODERN_GIT!, identity: IDENTITY, onGraphHeld: (id, hold) => told.push([id, hold.code]) });
    const probe = { args: ['rev-parse', '--verify', 'HEAD'], env: {} };
    try {
      // A planned close (a maintenance swap) and a drain close admission and record no hold.
      const planned = await service.openGraph(newUlid(), { create: true });
      await planned.store({ create: true });
      planned.closeAdmission('a maintenance swap (fixture)');
      expect(planned.admission).toMatchObject({ open: false, reason: 'a maintenance swap (fixture)' });
      expect(planned.hold).toBeNull();
      await expectRefused(planned.spawn({ cwd: planned.repository, ...probe }), ORK_ADMISSION_CLOSED);
      expect(planned.hold).toBeNull();
      await planned.close();
      const drained = await service.openGraph(newUlid(), { create: true });
      await drained.store({ create: true });
      await drained.close();
      expect(drained.hold).toBeNull();

      // Tampering after validation: the next Git-backed invocation detects it and holds the graph, once.
      const tamperedId = newUlid();
      const tampered = await service.openGraph(tamperedId, { create: true });
      await tampered.store({ create: true });
      expect(tampered.hold).toBeNull();
      await appendFile(join(tampered.repository, '.git', 'config'), '[core]\n\tfsmonitor = /bin/false\n');
      await expectRefused(tampered.spawn({ cwd: tampered.repository, ...probe }), ORK_GIT_CONFIG);
      expect(tampered.hold).toMatchObject({ code: ORK_GIT_CONFIG, reason: expect.stringMatching(/tampering detected/) });
      expect(tampered.admission.open).toBe(false);
      await expectRefused(tampered.spawn({ cwd: tampered.repository, ...probe }), ORK_ADMISSION_CLOSED);

      // A lock file replaced under the held descriptor: a hold too.
      const lockedId = newUlid();
      const locked = await service.openGraph(lockedId, { create: true });
      await locked.store({ create: true });
      rmSync(locked.lockPath);
      writeFileSync(locked.lockPath, '');
      await expectRefused(locked.spawn({ cwd: locked.repository, ...probe }), ORK_ADMISSION_CLOSED);
      expect(locked.hold).toMatchObject({ code: ORK_MANAGED_ROOT, reason: expect.stringMatching(/no longer names the lock/) });
      expect(told).toEqual([
        [tamperedId, ORK_GIT_CONFIG],
        [lockedId, ORK_MANAGED_ROOT],
      ]);

      // Closing a held graph keeps its hold; it never adds or clears one.
      await tampered.close();
      expect(tampered.hold).toMatchObject({ code: ORK_GIT_CONFIG });
    } finally {
      await service.stop();
    }
    // The service stopping drains every graph: no further hold is reported.
    expect(told).toHaveLength(2);
  }, 60_000);

  it('runs due auto-maintenance inside the commit, leaving nothing detached, and maintenance explicitly', async () => {
    const home = await makeHome('maintenance');
    const service = await openService(home, MODERN_GIT!);
    try {
      const graph = await service.openGraph(newUlid(), { create: true });
      const store = await graph.store({ create: true });
      // Make auto-gc due: more loose objects in objects/17 than gc.auto/256.
      const objects = join(graph.repository, '.git', 'objects');
      let in17 = 0;
      for (let i = 0; in17 < 40; i += 1) {
        if (writeLooseBlob(objects, `loose ${i}\n`).startsWith('17')) in17 += 1;
      }
      const looseBefore = readdirSync(join(objects, '17')).length;
      committed(await store.serverCreateNode(newUlid(), { type: 'doc', title: 'maintenance due' }, op()));
      // The commit's auto-maintenance ran in the foreground: the loose
      // objects are packed by the time the commit is answered, and no
      // runner outlived it.
      const looseAfter = existsSync(join(objects, '17')) ? readdirSync(join(objects, '17')).length : 0;
      expect(looseAfter).toBeLessThan(looseBefore);
      expect(await until(() => graph.live === 0, 5_000)).toBe(true);
      expect(graph.survivors).toEqual([]);
      expect(graph.holders().holders).toEqual([]);
      // Explicit maintenance: a method, under the same supervision.
      const maintained = await graph.maintain();
      expect(maintained.code, maintained.stderr).toBe(0);
      await graph.close();
    } finally {
      await service.stop();
    }
  }, 120_000);
});

describe('real-Git acceptance is not skipped silently', () => {
  it('names what it needs when no modern Git is configured', () => {
    if (MODERN_GIT === null) {
      console.warn(
        'ORK_MANAGED_TEST_GIT is not set: the real-Git >= 2.42 managed cases above were SKIPPED. ' +
          'They are acceptance evidence for ticket 01M44WQHFB and must be run with it set.',
      );
    }
    expect(true).toBe(true);
  });
});

function without(env: NodeJS.ProcessEnv, ...keys: string[]): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of keys) delete copy[key];
  return copy;
}

void appendFile;
