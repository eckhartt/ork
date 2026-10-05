import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { initializeManagedService } from '@ork/core/managed-state';
import { ATTEMPT_DEADLINE_MS, type IssuedKey, type PublicationHooks, type PublicationLogRecord } from '../src/index.js';
import { FakeGitHub } from './githubFixture.js';
import { FakeCredentials, ManualClock, REF, REPOSITORY_ID, acceptedOf, edit, newRemoteRoot, publicationRow, remoteHead, settle, startPublishing, sync } from './publicationFixture.js';
import { ADMIN, GIT, READY, admin, makeRoots, stop } from './recoveryFixture.js';

/**
 * A publication attempt is bounded, and stopping the service cancels it
 * (the publication review's hardening item, assigned to the headless
 * artifact: "low-speed guard alone permits indefinite trickling push").
 *
 * Real things: the managed service with this build's native runner, a
 * disposable bare remote, and the service's Git as a wrapper around the real
 * Git that, while a block file exists, makes `push` hang for ever with a
 * background child in its process group — the shape of a push stuck on a
 * remote that trickles bytes. The deadline runs on the fixture's manual
 * clock; the stop is real time.
 */

const box = mkdtempSync(join(tmpdir(), 'ork-pub-deadline-'));
afterAll(() => rmSync(box, { recursive: true, force: true }));

let n = 0;
function hangingGit(): { git: string; block: string; pids: string } {
  const dir = mkdtempSync(join(box, 'git-'));
  const git = join(dir, 'git');
  const block = join(dir, 'block');
  const pids = join(dir, `pids-${(n += 1)}`);
  writeFileSync(
    git,
    [
      '#!/bin/sh',
      'verb=""; skip=0',
      'for a in "$@"; do',
      '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
      '  if [ "$a" = "-c" ]; then skip=1; continue; fi',
      '  verb="$a"; break',
      'done',
      `if [ "$verb" = push ] && [ -e "${block}" ]; then`,
      `  sleep 600 & echo "$$ $!" > "${pids}"`,
      '  wait',
      '  exit 1',
      'fi',
      `exec "${GIT}" "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  writeFileSync(block, '');
  return { git, block, pids };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function hungFixture(deadlineMs?: number) {
  const wrapper = hangingGit();
  const gh = new FakeGitHub().install('7001').grant('7001', { repositoryId: REPOSITORY_ID, owner: 'acme', name: 'plans', private: true });
  const roots = makeRoots();
  initializeManagedService(roots);
  const { root, remote } = newRemoteRoot();
  const clock = new ManualClock();
  const hooks: PublicationHooks = {};
  const log: PublicationLogRecord[] = [];
  const credentials = new FakeCredentials(gh);
  const base = { roots, gh, credentials, clock, hooks, log, remoteRoot: root };
  const startWith = (extra: Record<string, unknown> = {}) =>
    startPublishing(base, {
      git: wrapper.git,
      ...(deadlineMs === undefined
        ? {}
        : {
            publication: {
              transport: { scheme: 'file', root },
              credentials,
              clock,
              hooks,
              log: (r) => log.push(r),
              attemptDeadlineMs: deadlineMs,
            },
          }),
      ...extra,
    });
  const service = await startWith();
  const reg = await service.registry.register(ADMIN, { repository: 'acme/plans', publicationRef: REF });
  const act = await service.registry.activate(ADMIN, { graph: reg.registration.graphId });
  const writer = (await admin(roots, 'keys.issue', { name: 'writer', tier: 'read-write' })) as IssuedKey;
  return { ...base, ...wrapper, startWith, service, remote, graphId: reg.registration.graphId, generation: act.generation, writer };
}

const pidsOf = (path: string): number[] => readFileSync(path, 'utf8').trim().split(' ').map(Number);

describe.skipIf(!READY)('a publication attempt is bounded and stop cancels it', () => {
  it('the default whole-attempt deadline is two minutes', () => {
    expect(ATTEMPT_DEADLINE_MS).toBe(120_000);
  });

  it('a hung push is stopped at the deadline: a durable deadline failure on the backoff, writes unaffected, then published', async () => {
    // The deadline is real time (it bounds a real child), short here.
    const f = await hungFixture(2_000);
    const began = Date.now();
    await sync(f);
    await until(() => existsSync(f.pids));
    const [gitPid, childPid] = pidsOf(f.pids) as [number, number];
    // The push hangs; graph writes and reads go on meanwhile.
    await edit(f);
    expect(f.service.publisher.status(f.graphId).state).toBe('pending');
    expect(alive(gitPid)).toBe(true);
    await until(() => f.log.length > 0);
    expect(Date.now() - began).toBeGreaterThanOrEqual(2_000);
    await settle(f);
    await until(() => !alive(gitPid) && !alive(childPid));
    expect(f.log.at(-1)).toMatchObject({ graphId: f.graphId, outcome: 'failed', reason: 'deadline' });
    expect(publicationRow(f)).toMatchObject({ failures: 1, reason: 'deadline', published: null });
    expect(remoteHead(f)).toBeNull();
    expect(f.service.managed.managed.admission.open).toBe(true);
    // The remote recovers: the ordinary backoff retries and publishes the newest accepted head.
    unlinkSync(f.block);
    f.clock.advance(5_000);
    await settle(f);
    expect(remoteHead(f)).toBe(acceptedOf(f));
    expect(publicationRow(f)).toMatchObject({ failures: 0, published: acceptedOf(f) });
    await stop(f.service);
  });

  it('stop cancels a hung attempt promptly, records nothing, drains the Git child, and the next start publishes', async () => {
    const f = await hungFixture();
    await sync(f);
    await until(() => existsSync(f.pids));
    const [gitPid, childPid] = pidsOf(f.pids) as [number, number];
    const began = Date.now();
    const drained = await f.service.stop();
    expect(Date.now() - began).toBeLessThan(10_000);
    expect([alive(gitPid), alive(childPid)]).toEqual([false, false]);
    expect(f.log.at(-1)).toEqual({ graphId: f.graphId, outcome: 'cancelled', reason: 'stopping' });
    // Nothing recorded: no failure, no backoff — the target simply still differs from the published revision.
    expect(publicationRow(f)).toMatchObject({ failures: 0, retryAt: null, published: null });
    // Ownership was released only after the drain: whatever Git left behind was reported and waited for, and nothing holds the locks.
    const survivors = Object.values(drained.graphs).flatMap((g) => g.survivors);
    expect(survivors.every((s) => !alive(s.pid))).toBe(true);
    expect([Object.values(drained.graphs).flatMap((g) => g.holders.holders), drained.home.holders.holders]).toEqual([[], []]);
    unlinkSync(f.block);
    const again = await f.startWith();
    await settle({ service: again });
    expect(remoteHead(f)).toBe(acceptedOf({ service: again, graphId: f.graphId }));
    await stop(again);
  });
});
