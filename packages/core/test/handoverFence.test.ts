import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore } from '../src/store.js';
import { homeLockPath } from '../src/service.js';
import { acquirePermanentLock, acquireRepoLock } from '../src/supervised/lock.js';
import { captureHistory, readSourceRefs } from '../src/historyImport.js';
import { fenceManifestBytes, fenceSource, readAbandonProof, unfenceSource, type AbandonProof } from '../src/handover/fence.js';
import { readHandoverRecord, writeHandoverRecord } from '../src/handover/record.js';
import { OrkError } from '../src/types.js';
import { FIXTURE_GIT, makeSourceGraph, refsOf, type SourceGraph } from './historyFixture.js';

/**
 * The laptop fence of the stopped-service cutover (ticket `01M44WRXYP`,
 * specification `01M44SZ5ZZ` §9, §10): the former local copy is stamped with
 * the format-4 server-authority manifest by one commit on exactly the
 * captured head, written without running Git in the source, under the
 * repository and election locks, with recovery refs kept — and put back only
 * on the server's abandon proof. Disposable laptop-shaped sources only (the
 * history-import fixture, hostile Git configuration included).
 */

let box: string;
let n = 0;
const AUTHORITY = { serviceId: 'svc-fixture-0001', graphId: '01M48ZZZZZZZZZZZZZZZZZZZZZ' };
const HANDOVER = '01M48YYYYYYYYYYYYYYYYYYYYY';

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-handover-fence-'));
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

interface Case {
  g: SourceGraph;
  home: string;
  capture: string;
}

async function prepare(): Promise<Case> {
  const dir = join(box, `c${(n += 1)}`);
  const g = await makeSourceGraph(join(dir, 'source'));
  const home = join(dir, 'home');
  mkdirSync(home, { mode: 0o700 });
  const capture = join(dir, 'capture');
  await captureHistory({ source: g.source, git: FIXTURE_GIT, out: capture });
  return { g, home, capture };
}

const fence = (c: Case, overrides: Partial<Parameters<typeof fenceSource>[0]> = {}) =>
  fenceSource({ home: c.home, checkout: c.g.source, capture: c.capture, authority: AUTHORITY, handoverId: HANDOVER, git: FIXTURE_GIT, ...overrides });

async function refusal(p: Promise<unknown>): Promise<OrkError & { reason?: string }> {
  try {
    await p;
  } catch (err) {
    return err as OrkError & { reason?: string };
  }
  throw new Error('expected a refusal');
}

const plain = (gitDir: string, ...args: string[]): string =>
  execFileSync(FIXTURE_GIT, ['--git-dir', gitDir, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

const proofFor = (c: Case, lifecycle = 'needs-recovery'): AbandonProof => ({
  ork: 'handover-abandon',
  v: 1,
  serviceId: AUTHORITY.serviceId,
  graphId: AUTHORITY.graphId,
  importId: HANDOVER,
  lifecycle,
  activatedAt: null,
  abandonedAt: new Date().toISOString(),
});

describe('fencing the former local authority', () => {
  it('stamps the captured head with exactly the server-authority manifest, keeps recovery refs, and runs no Git in the source', async () => {
    const c = await prepare();
    const before = readSourceRefs(c.g.commonDir);
    const record = await fence(c);
    for (const m of c.g.markers) expect(existsSync(m), m).toBe(false);

    expect(record).toMatchObject({ ork: 'handover-fence', handoverId: HANDOVER, sourceHead: c.g.head, ...AUTHORITY, verified: { ref: 'server-authority', worktree: 'server-authority' } });
    const after = readSourceRefs(c.g.commonDir);
    expect(after.get('refs/heads/orchestrator')).toBe(record.fencedHead);
    expect(after.get(`refs/ork-handover/${HANDOVER}/source`)).toBe(c.g.head);
    expect(after.get(`refs/ork-handover/${HANDOVER}/fenced`)).toBe(record.fencedHead);
    // Every other ref exactly as it was: source branches, tags, remote tracking, provenance.
    for (const [name, target] of before) if (name !== 'refs/heads/orchestrator') expect(after.get(name), name).toBe(target);

    // One commit, parent the captured head, only manifest.json, exactly the documented bytes.
    expect(plain(c.g.commonDir, 'rev-list', '--parents', '-n1', record.fencedHead)).toBe(`${record.fencedHead} ${c.g.head}`);
    expect(plain(c.g.commonDir, 'diff-tree', '--no-commit-id', '--name-only', '-r', c.g.head, record.fencedHead)).toBe('manifest.json');
    expect(`${plain(c.g.commonDir, 'cat-file', 'blob', `${record.fencedHead}:manifest.json`)}\n`).toBe(fenceManifestBytes(AUTHORITY));
    expect(record.fencedManifest).toBe(fenceManifestBytes(AUTHORITY));
    expect(readFileSync(join(c.g.worktree, 'manifest.json'), 'utf8')).toBe(fenceManifestBytes(AUTHORITY));
    expect(plain(c.g.commonDir, 'fsck', '--no-dangling', '--connectivity-only')).toBe('');

    // The handover record and the durable fence record beside it.
    expect(readHandoverRecord(c.home, HANDOVER)).toMatchObject({ phase: 'fenced', fence: { sourceHead: c.g.head, fencedHead: record.fencedHead } });
    expect(JSON.parse(readFileSync(join(c.home, 'handover', HANDOVER, 'fence.json'), 'utf8'))).toEqual(record);

    // Both locks were let go, and the source recovery copy is intact.
    acquireRepoLock(c.g.commonDir).release();
    acquirePermanentLock(homeLockPath(c.home), () => new OrkError('held', 'X')).release();

    // A compatible local entrypoint now refuses the branch, before claiming anything.
    const refused = await refusal(OrkStore.open(c.g.source));
    expect(refused.code).toBe('ORK_SERVER_AUTHORITY_REQUIRED');
  });

  it('is idempotent: a second fence verifies and answers the same record, moving nothing', async () => {
    const c = await prepare();
    const first = await fence(c);
    const refs = refsOf(c.g.commonDir);
    const again = await fence(c);
    expect(again.fencedHead).toBe(first.fencedHead);
    expect(refsOf(c.g.commonDir)).toBe(refs);
  });

  it('refuses while a writer holds the repository, or a daemon holds the election lock — and changes nothing', async () => {
    const c = await prepare();
    const refs = refsOf(c.g.commonDir);
    const repo = acquireRepoLock(c.g.commonDir);
    try {
      const refused = await refusal(fence(c));
      expect(refused.code).toBe('ORK_HANDOVER_WRITER_ACTIVE');
    } finally {
      repo.release();
    }
    const home = acquirePermanentLock(homeLockPath(c.home), () => new OrkError('held', 'X'));
    try {
      const refused = await refusal(fence(c));
      expect(refused.code).toBe('ORK_HANDOVER_WRITER_ACTIVE');
    } finally {
      home.release();
    }
    expect(refsOf(c.g.commonDir)).toBe(refs);
    expect(readHandoverRecord(c.home, HANDOVER)).toBeNull();
  });

  it('refuses a source that moved since capture: the server import does not describe it', async () => {
    const c = await prepare();
    // A local writer committed after the capture (plumbing, with the hostile configuration bypassed).
    const tree = plain(c.g.commonDir, 'rev-parse', `${c.g.head}^{tree}`);
    const later = plain(c.g.commonDir, '-c', 'user.name=x', '-c', 'user.email=x@ork.invalid', 'commit-tree', tree, '-p', c.g.head, '-m', 'after capture');
    plain(c.g.commonDir, 'update-ref', 'refs/heads/orchestrator', later, c.g.head);
    const moved = readSourceRefs(c.g.commonDir).get('refs/heads/orchestrator');
    expect(moved).toBe(later);
    const refused = await refusal(fence(c));
    expect(refused.code).toBe('ORK_HANDOVER_STATE');
    expect(refused.reason).toBe('source-moved');
    expect(readSourceRefs(c.g.commonDir).get('refs/heads/orchestrator')).toBe(moved);
  });

  it('never writes over a worktree manifest nobody captured, and moves nothing', async () => {
    const c = await prepare();
    const refs = refsOf(c.g.commonDir);
    writeFileSync(join(c.g.worktree, 'manifest.json'), '{"format":3,"edited":"after capture"}\n');
    const refused = await refusal(fence(c));
    expect(refused.reason).toBe('worktree-changed');
    expect(refsOf(c.g.commonDir)).toBe(refs);
    expect(readFileSync(join(c.g.worktree, 'manifest.json'), 'utf8')).toContain('after capture');
  });

  it('refuses a capture whose bundle no longer hashes as recorded: the recovery copy must be intact', async () => {
    const c = await prepare();
    writeFileSync(join(c.capture, 'history.bundle'), 'damaged');
    const refused = await refusal(fence(c));
    expect(refused.reason).toBe('recovery-copy');
  });

  it('an interrupted fence whose plan never reached the object store plans again; one whose ref moved finishes', async () => {
    const c = await prepare();
    // An intent recorded for a commit the repository never received.
    const first = await fence(c);
    const record = readHandoverRecord(c.home, HANDOVER)!;
    // Put the branch back by hand to the captured head and pretend the commit was never copied:
    // record an intent naming a commit that does not exist.
    writeFileSync(join(c.g.commonDir, 'refs', 'heads', 'orchestrator'), `${c.g.head}\n`);
    writeFileSync(join(c.g.worktree, 'manifest.json'), readFileSync(join(c.home, 'handover', HANDOVER, 'source-manifest.json')));
    execFileSync('rm', ['-f', join(c.g.commonDir, 'refs', 'ork-handover', HANDOVER, 'fenced')]);
    writeHandoverRecord(c.home, { ...record, phase: 'fencing', fence: { ...record.fence!, fencedHead: 'f'.repeat(40), fencedAt: null } });
    const replanned = await fence(c);
    expect(replanned.fencedHead).not.toBe('f'.repeat(40));
    expect(readSourceRefs(c.g.commonDir).get('refs/heads/orchestrator')).toBe(replanned.fencedHead);
    expect(readHandoverRecord(c.home, HANDOVER)).toMatchObject({ phase: 'fenced' });
    expect(first.sourceHead).toBe(replanned.sourceHead);
  });
});

describe('resuming the original authority before activation', () => {
  it("puts the branch and worktree back exactly, only on the server's abandon proof, keeping the fence reachable", async () => {
    const c = await prepare();
    const sourceManifest = readFileSync(join(c.g.worktree, 'manifest.json'));
    const record = await fence(c);

    await expect(unfenceSource({ home: c.home, handoverId: HANDOVER, proof: { ...proofFor(c), graphId: '01M48XXXXXXXXXXXXXXXXXXXXX' } })).rejects.toMatchObject({ reason: 'proof-mismatch' });
    expect(() => readAbandonProof({ ...proofFor(c), lifecycle: 'active' })).toThrow(/never resumed/);
    expect(() => readAbandonProof({ ...proofFor(c), activatedAt: '2026-10-07T00:00:00Z' })).toThrow();

    const done = await unfenceSource({ home: c.home, handoverId: HANDOVER, proof: proofFor(c) });
    expect(done.phase).toBe('resumed-original');
    const refs = readSourceRefs(c.g.commonDir);
    expect(refs.get('refs/heads/orchestrator')).toBe(c.g.head);
    expect(refs.get(`refs/ork-handover/${HANDOVER}/fenced`)).toBe(record.fencedHead);
    expect(readFileSync(join(c.g.worktree, 'manifest.json'))).toEqual(sourceManifest);
    for (const m of c.g.markers) expect(existsSync(m), m).toBe(false);

    // The original store opens again, and the handover never fences again.
    const store = await OrkStore.open(c.g.source);
    expect((await store.load()).nodes.has(c.g.nodes.local)).toBe(true);
    const again = await refusal(fence(c));
    expect(again.reason).toBe('ended');
  });

  it('another attempt after an abandon fences only once the earlier handover of this repository resumed completely', async () => {
    const c = await prepare();
    const first = await fence(c);
    // While the first fence stands the branch is format 4: nothing captures it for another attempt.
    await expect(captureHistory({ source: c.g.source, git: FIXTURE_GIT, out: join(c.home, '..', 'capture-fenced') })).rejects.toMatchObject({ reason: 'source-format' });

    // The branch goes back, but the resume has not finished its other steps (routing, desktop mode, retirement).
    const resumed = await unfenceSource({ home: c.home, handoverId: HANDOVER, proof: proofFor(c) });
    expect(resumed.resumedOriginal?.completedAt).toBeUndefined();
    // Another attempt captures the original authority again (the rehearsal writes it with the real old build first).
    const head = readSourceRefs(c.g.commonDir).get('refs/heads/orchestrator')!;
    expect(head).toBe(c.g.head);
    const capture = join(c.home, '..', 'capture-2');
    await captureHistory({ source: c.g.source, git: FIXTURE_GIT, out: capture });
    const SECOND = '01M48YYYYYYYYYYYYYYYYYYYZ2';
    const authority = { serviceId: AUTHORITY.serviceId, graphId: '01M48ZZZZZZZZZZZZZZZZZZZZ2' };

    const early = await refusal(fence(c, { capture, authority, handoverId: SECOND }));
    expect(early.reason).toBe('earlier-handover');
    expect(readSourceRefs(c.g.commonDir).get('refs/heads/orchestrator')).toBe(head);
    expect(readHandoverRecord(c.home, SECOND)).toBeNull();

    // Complete, as \`resume-original\` records once every step is back: now the new attempt fences.
    writeHandoverRecord(c.home, { ...resumed, resumedOriginal: { ...resumed.resumedOriginal!, completedAt: new Date().toISOString() } });
    const second = await fence(c, { capture, authority, handoverId: SECOND });
    expect(second).toMatchObject({ handoverId: SECOND, sourceHead: head, graphId: authority.graphId });
    const refs = readSourceRefs(c.g.commonDir);
    expect(refs.get('refs/heads/orchestrator')).toBe(second.fencedHead);
    expect(plain(c.g.commonDir, 'rev-list', '--parents', '-n1', second.fencedHead)).toBe(`${second.fencedHead} ${head}`);
    expect(readFileSync(join(c.g.worktree, 'manifest.json'), 'utf8')).toBe(fenceManifestBytes(authority));
    // The abandoned attempt's provenance is kept as it was.
    expect(refs.get(`refs/ork-handover/${HANDOVER}/source`)).toBe(c.g.head);
    expect(refs.get(`refs/ork-handover/${HANDOVER}/fenced`)).toBe(first.fencedHead);
    expect(refs.get(`refs/ork-handover/${SECOND}/source`)).toBe(head);
    expect(second.fencedHead).not.toBe(first.fencedHead);
    expect(readHandoverRecord(c.home, HANDOVER)).toMatchObject({ phase: 'resumed-original' });
    for (const m of c.g.markers) expect(existsSync(m), m).toBe(false);
    // The completed first handover never fences again.
    expect((await refusal(fence(c))).reason).toBe('ended');
  }, 120_000);
});
