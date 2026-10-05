import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '../src/host.js';
import { OrkError } from '../src/types.js';
import { acquirePermanentLock, supervisedRunner, type PermanentLock } from '../src/supervised.js';

/**
 * Cancelling a supervised Git child (`GitInvocation.signal`): the
 * publisher's whole-attempt deadline and its stop depend on it.
 *
 * Real things: this build's native runner, a real permanent home lock passed
 * through its inherited slot, and a `git` that is a script blocking until it
 * is stopped — with a background child of its own in the same process
 * group, the shape of `git push` and its `git-remote-https`. Cancelling must
 * stop Git and that descendant, never the runner (whose death is runner loss
 * and closes the service's admission), and the runner must still report and
 * reap before its lifetime ends.
 */

const HOST = serviceHostPath();
const READY = process.platform === 'linux' && HOST !== null;

let box: string;
let lock: PermanentLock;

beforeAll(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-cancel-'));
  lock = acquirePermanentLock(join(box, 'home', 'service.lock'), (p) => new OrkError(`held: ${p}`, 'ORK_SERVICE_HELD'));
});

afterAll(() => {
  lock?.release();
  rmSync(box, { recursive: true, force: true });
});

/** A `git` that records its PID and its background child's, then waits for ever. */
function blockingGit(name: string): { git: string; pids: string } {
  const git = join(box, `${name}-git`);
  const pids = join(box, `${name}-pids`);
  writeFileSync(
    git,
    ['#!/bin/sh', `sleep 600 & echo "$$ $!" > "${pids}"`, 'wait', ''].join('\n'),
    { mode: 0o755 },
  );
  return { git, pids };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!READY)('a cancelled supervised Git child stops under a runner that keeps supervising', () => {
  it('abort stops Git and its group descendant with SIGTERM; the runner is not killed and its lifetime ends', async () => {
    const { git, pids } = blockingGit('abort');
    const lost: string[] = [];
    const killed: string[] = [];
    const runner = supervisedRunner(
      { host: HOST!, homeLockFd: lock.fd, git, onHostLost: (r) => lost.push(r), onRunnerKilled: (s) => killed.push(s) },
      null,
    );
    const abort = new AbortController();
    const started = Date.now();
    const result = runner.spawn({ cwd: box, args: ['push'], env: { PATH: '/usr/bin:/bin' }, signal: abort.signal });
    await until(() => existsSync(pids) && readFileSync(pids, 'utf8').includes(' '));
    const [gitPid, childPid] = readFileSync(pids, 'utf8').trim().split(' ').map(Number) as [number, number];
    expect([alive(gitPid), alive(childPid), runner.live]).toEqual([true, true, 1]);

    abort.abort('deadline');
    const answer = await result;
    // 128 + SIGTERM: Git was stopped by the signal, and the runner reported it.
    expect(answer.code).toBe(143);
    await runner.settle();
    expect([alive(gitPid), alive(childPid), runner.live]).toEqual([false, false, 0]);
    expect([lost, killed]).toEqual([[], []]);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('an already-aborted signal still stops Git once the runner has started it', async () => {
    const { git, pids } = blockingGit('pre');
    const killed: string[] = [];
    const runner = supervisedRunner({ host: HOST!, homeLockFd: lock.fd, git, onHostLost: () => undefined, onRunnerKilled: (s) => killed.push(s) }, null);
    const abort = new AbortController();
    abort.abort('stopping');
    const answer = await runner.spawn({ cwd: box, args: ['push'], env: { PATH: '/usr/bin:/bin' }, signal: abort.signal });
    await runner.settle();
    // Either Git never got far enough to write its PIDs, or it was stopped: never left running.
    if (existsSync(pids)) {
      for (const pid of readFileSync(pids, 'utf8').trim().split(' ').map(Number)) expect(alive(pid)).toBe(false);
    }
    expect([answer.code, runner.live, killed]).toEqual([143, 0, []]);
  });

  it('without a signal nothing is cancelled: the same child runs to its own end', async () => {
    const git = join(box, 'quick-git');
    writeFileSync(git, ['#!/bin/sh', 'sleep 0.3', 'echo done', ''].join('\n'), { mode: 0o755 });
    const runner = supervisedRunner({ host: HOST!, homeLockFd: lock.fd, git, onHostLost: () => undefined }, null);
    const answer = await runner.spawn({ cwd: box, args: ['status'], env: { PATH: '/usr/bin:/bin' } });
    expect([answer.code, answer.stdout.trim()]).toEqual([0, 'done']);
  });
});
