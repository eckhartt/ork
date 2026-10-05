import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bodyVersion } from '../src/body.js';
import { git } from '../src/git.js';
import { newUlid } from '../src/ids.js';
import { parseOperationMarker, type OperationIdentity } from '../src/operationMarker.js';
import { ABSENT_OBJECT_VERSION } from '../src/remote/canonical.js';
import { claimVersion } from '../src/remote/versions.js';
import { CLOSEOUT_MIN_CHARS, OrkStore, type ServerMutationOutcome } from '../src/store.js';
import type { OrkError, OrkNode } from '../src/types.js';

/**
 * The store's server seam for claims and close-outs (ticket `01M44WR77D`):
 * the local claim rules with a definite outcome, and the one sanctioned path
 * by which the server authors a session record. Disposable repositories only.
 */

let repo: string;
let store: OrkStore;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ork-claims-seam-'));
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  await OrkStore.init(repo);
  store = await OrkStore.open(repo);
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

function op(operation: string): OperationIdentity {
  return {
    operationId: randomUUID(),
    operation,
    actorId: 'actor-fixture',
    generation: `gen-${randomBytes(32).toString('hex')}`,
    requestDigest: `sha256:${randomBytes(32).toString('hex')}`,
  };
}

const data = (...args: string[]) => git(store.dataDir, ...args);
const commitCount = async () => Number(await data('rev-list', '--count', 'HEAD'));

function committed(o: ServerMutationOutcome<OrkNode>): OrkNode {
  if (o.outcome !== 'committed') throw new Error(`expected committed, got ${o.outcome}: ${(o as { error?: Error }).error?.message}`);
  return o.result;
}

function refusedWith(o: ServerMutationOutcome<OrkNode>): string {
  if (o.outcome !== 'precommit-failure') throw new Error(`expected precommit-failure, got ${o.outcome}`);
  return (o.error as OrkError).code;
}

const SUMMARY = '## What changed\n- A durable fixture close-out that says what changed.';

describe('server claims', () => {
  it('acquires with a fresh token in one marked commit, and an equal label conflicts', async () => {
    const node = await store.createNode({ type: 'feature', title: 'Claimable' });
    const won = committed(await store.serverAcquireClaim(node.fm.id, 'builder', op('claim')));
    const token = won.fm.meta?.claimToken as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(won.fm.meta?.claimed).toBe('builder');
    const marker = parseOperationMarker(await data('log', '-1', '--format=%B'))!;
    expect(marker).toMatchObject({ operation: 'claim', affectedIds: [node.fm.id], reservedIds: [] });
    const before = await commitCount();
    expect(refusedWith(await store.serverAcquireClaim(node.fm.id, 'builder', op('claim')))).toBe('ORK_CLAIM_CONFLICT');
    expect(await commitCount()).toBe(before);
    // The local inspection reads the same claim the server wrote.
    expect(await store.readClaim(node.fm.id)).toMatchObject({ owner: 'builder', token });
  });

  it('release refuses after a decision is frozen, as the local release does', async () => {
    const decision = await store.createNode({ type: 'decision', title: 'Open question' });
    const held = committed(await store.serverAcquireClaim(decision.fm.id, 'decider', op('claim')));
    const token = held.fm.meta?.claimToken as string;
    await store.setStatus(decision.fm.id, 'ruled');
    const before = await commitCount();
    expect(refusedWith(await store.serverReleaseClaim(decision.fm.id, token, op('release')))).toBe('ORK_FROZEN');
    expect(
      refusedWith(await store.serverForceReleaseClaim(decision.fm.id, claimVersion(held.fm), op('forceRelease'))),
    ).toBe('ORK_FROZEN');
    await expect(store.releaseClaim(decision.fm.id, token)).rejects.toMatchObject({ code: 'ORK_FROZEN' });
    expect(await commitCount()).toBe(before);
    expect((await store.readClaim(decision.fm.id)).token).toBe(token);
  });

  it('release needs the current token; force-release needs the inspected claim version', async () => {
    const node = await store.createNode({ type: 'feature', title: 'Released' });
    const held = committed(await store.serverAcquireClaim(node.fm.id, 'a', op('claim')));
    const inspected = claimVersion(held.fm);
    expect(refusedWith(await store.serverReleaseClaim(node.fm.id, 'f'.repeat(64), op('release')))).toBe('ORK_CLAIM_TOKEN_MISMATCH');
    committed(await store.serverReleaseClaim(node.fm.id, held.fm.meta?.claimToken as string, op('release')));
    committed(await store.serverAcquireClaim(node.fm.id, 'a', op('claim')));
    const before = await commitCount();
    expect(refusedWith(await store.serverForceReleaseClaim(node.fm.id, inspected, op('forceRelease')))).toBe('ORK_OBJECT_CONFLICT');
    expect(await commitCount()).toBe(before);
    const now = (await store.readClaim(node.fm.id)).node.fm;
    const broken = committed(await store.serverForceReleaseClaim(node.fm.id, claimVersion(now), op('forceRelease')));
    expect(claimVersion(broken.fm)).toBe(ABSENT_OBJECT_VERSION);
    // Unclaimed and inspected as unclaimed: a no-op with no commit.
    const noop = await store.serverForceReleaseClaim(node.fm.id, ABSENT_OBJECT_VERSION, op('forceRelease'));
    expect(noop.outcome).toBe('noop');
    expect(await commitCount()).toBe(before + 1);
  });
});

describe('server close-out', () => {
  it('writes a closed session record under the reserved ID, parented and titled as session close does', async () => {
    const parent = await store.createNode({ type: 'feature', title: 'Built slice' });
    const id = newUlid();
    const record = committed(await store.serverCloseout(id, { parentId: parent.fm.id, markdown: `\n${SUMMARY}\n\n` }, op('closeout')));
    expect(record.fm).toMatchObject({ id, type: 'session', status: 'closed', parent: parent.fm.id, title: 'session: Built slice' });
    expect(record.body).toBe(SUMMARY);
    expect(parseOperationMarker(await data('log', '-1', '--format=%B'))).toMatchObject({ operation: 'closeout', affectedIds: [id], reservedIds: [id] });
    // A reservation is used once: neither a replay nor another operation brings it into being twice.
    expect(refusedWith(await store.serverCloseout(id, { parentId: parent.fm.id, markdown: SUMMARY }, op('closeout')))).toBe('ORK_OBJECT_CONFLICT');
    // The record cannot be rewritten afterwards, and generic creation still refuses the type.
    await expect(store.setBody(id, 'rewritten', bodyVersion(record.body))).rejects.toMatchObject({ code: 'ORK_FROZEN' });
    await expect(store.setTitle(id, 'Renamed')).rejects.toMatchObject({ code: 'ORK_FROZEN' });
    await expect(store.retype(id, 'feature')).rejects.toMatchObject({ code: 'ORK_FROZEN' });
    expect(refusedWith(await store.serverCreateNode(newUlid(), { type: 'session', title: 'Forged', body: SUMMARY }, op('create')))).toBe('ORK_FROZEN');
  });

  it('refuses blank, untouched-template, thin and orphaned summaries before any commit', async () => {
    const parent = await store.createNode({ type: 'feature', title: 'Built slice' });
    const before = await commitCount();
    const template = await store.readPrompt('close.md');
    for (const markdown of ['  \n ', template, 'x'.repeat(CLOSEOUT_MIN_CHARS - 1)]) {
      expect(refusedWith(await store.serverCloseout(newUlid(), { parentId: parent.fm.id, markdown }, op('closeout')))).toBe('ORK_VALIDATION');
    }
    expect(refusedWith(await store.serverCloseout(newUlid(), { parentId: newUlid(), markdown: SUMMARY }, op('closeout')))).toBe('ORK_NOT_FOUND');
    expect(
      refusedWith(await store.serverCloseout(newUlid(), { parentId: parent.fm.id, markdown: SUMMARY, title: '   ' }, op('closeout'))),
    ).toBe('ORK_VALIDATION');
    expect(await commitCount()).toBe(before);
  });
});
