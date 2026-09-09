import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bodyVersion } from '../src/body.js';
import { DirectClient } from '../src/client.js';
import { git } from '../src/git.js';
import { OrkStore } from '../src/store.js';
import { claimOf, isClaimed } from '../src/status.js';
import {
  ORK_CLAIM_CONFLICT,
  ORK_CLAIM_TOKEN_MISMATCH,
  OrkAppAuthoredError,
  OrkClaimConflictError,
  OrkClaimTokenMismatchError,
  type OrkError,
} from '../src/types.js';

/**
 * Atomic claims with tokens (`01M21W853G`), at the store — the invariants that
 * must hold whatever transport is in front of them (testing decision: "Core
 * store and migration tests cover invariants that must remain true regardless
 * of transport").
 *
 * The racing-clients half of gate 5 lives in
 * `packages/daemon/test/claims.test.ts`, where there is a real service and two
 * real clients to race.
 */

let repo: string;
let store: OrkStore;
const scratch: string[] = [];

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ork-claims-'));
  scratch.push(repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  store = await OrkStore.init(repo);
});

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

const ticket = async (title = 'a ticket') =>
  (await store.createNode({ type: 'feature', title })).fm.id;

describe('acquisition', () => {
  it('writes the owner and a 256-bit token together, in one commit', async () => {
    const id = await ticket();
    const before = (await store.nodeHistory(id)).split('\n').filter(Boolean).length;

    const held = await store.acquireClaim(id, 'warboss');
    expect(held.owner).toBe('warboss');
    // 256 bits, lowercase hex, exactly.
    expect(held.token).toMatch(/^[0-9a-f]{64}$/);
    // The full node ID, not the ref the caller may have used to get here.
    expect(held.node.fm.id).toBe(id);
    expect(held.node.fm.meta).toMatchObject({ claimed: 'warboss', claimToken: held.token });

    // One commit for the pair — never a claim that exists without its token.
    const after = (await store.nodeHistory(id)).split('\n').filter(Boolean).length;
    expect(after).toBe(before + 1);
    const onDisk = await readFile(join(store.dataDir, held.node.file), 'utf8');
    expect(onDisk).toContain(`claimed: warboss`);
    expect(onDisk).toContain(`claimToken: ${held.token}`);
  });

  it('gives two acquisitions two different tokens', async () => {
    const first = await store.acquireClaim(await ticket('one'), 'warboss');
    const second = await store.acquireClaim(await ticket('two'), 'warboss');
    expect(first.token).not.toBe(second.token);
  });

  it('conflicts on an already-claimed node, and names the owner', async () => {
    const id = await ticket();
    await store.acquireClaim(id, 'warboss');
    const err = (await store.acquireClaim(id, 'nob').catch((e: OrkError) => e)) as OrkError;
    expect(err).toBeInstanceOf(OrkClaimConflictError);
    expect(err.code).toBe(ORK_CLAIM_CONFLICT);
    expect(err.message).toContain('warboss');
  });

  it('conflicts under the *same* owner label too — a label is not a claimant', async () => {
    const id = await ticket();
    const held = await store.acquireClaim(id, 'warboss');
    await expect(store.acquireClaim(id, 'warboss')).rejects.toBeInstanceOf(OrkClaimConflictError);
    // And the first claim is untouched: a losing acquisition writes nothing,
    // so the token the winner is holding is still the token on the node.
    expect(claimOf((await store.resolve(id)).fm.meta).token).toBe(held.token);
  });

  it('refuses an empty owner label', async () => {
    const id = await ticket();
    await expect(store.acquireClaim(id, '   ')).rejects.toThrow(/owner label/);
    expect(claimOf((await store.resolve(id)).fm.meta).owner).toBeNull();
  });

  it('leaves the frontier reading the same `claimed` key it always read', async () => {
    const id = await ticket();
    expect(isClaimed((await store.resolve(id)).fm.meta)).toBe(false);
    const held = await store.acquireClaim(id, 'warboss');
    expect(isClaimed(held.node.fm.meta)).toBe(true);
    await store.releaseClaim(id, held.token);
    expect(isClaimed((await store.resolve(id)).fm.meta)).toBe(false);
  });
});

describe('inspection', () => {
  it('recovers the owner and token after an acquisition whose answer was lost', async () => {
    const id = await ticket();
    const held = await store.acquireClaim(id, 'warboss');
    const read = await store.readClaim(id);
    expect(read.owner).toBe('warboss');
    expect(read.token).toBe(held.token);
    expect(read.node.fm.id).toBe(id);
  });

  it('says so about a node nothing holds', async () => {
    const read = await store.readClaim(await ticket());
    expect(read.owner).toBeNull();
    expect(read.token).toBeNull();
  });
});

describe('release', () => {
  it('clears both fields in one commit when the token matches', async () => {
    const id = await ticket();
    const held = await store.acquireClaim(id, 'warboss');
    const before = (await store.nodeHistory(id)).split('\n').filter(Boolean).length;

    const given = await store.releaseClaim(id, held.token);
    expect(given.owner).toBe('warboss');
    expect(given.forced).toBe(false);
    expect(given.node.fm.meta?.claimed).toBeUndefined();
    expect(given.node.fm.meta?.claimToken).toBeUndefined();
    const after = (await store.nodeHistory(id)).split('\n').filter(Boolean).length;
    expect(after).toBe(before + 1);
  });

  it('refuses a stale token and changes nothing', async () => {
    const id = await ticket();
    const first = await store.acquireClaim(id, 'warboss');
    await store.releaseClaim(id, first.token);
    const second = await store.acquireClaim(id, 'nob');

    const err = (await store
      .releaseClaim(id, first.token)
      .catch((e: OrkError) => e)) as OrkError;
    expect(err).toBeInstanceOf(OrkClaimTokenMismatchError);
    expect(err.code).toBe(ORK_CLAIM_TOKEN_MISMATCH);
    expect(err.message).toContain('nob');
    // Intact: same owner, same token.
    const still = claimOf((await store.resolve(id)).fm.meta);
    expect(still.owner).toBe('nob');
    expect(still.token).toBe(second.token);
  });

  it('refuses an absent token, and a release of nothing', async () => {
    const id = await ticket();
    const held = await store.acquireClaim(id, 'warboss');
    await expect(store.releaseClaim(id, '')).rejects.toBeInstanceOf(OrkClaimTokenMismatchError);
    expect(claimOf((await store.resolve(id)).fm.meta).token).toBe(held.token);

    const free = await ticket('never claimed');
    const err = (await store.releaseClaim(free, 'anything').catch((e: OrkError) => e)) as OrkError;
    expect(err.code).toBe(ORK_CLAIM_TOKEN_MISMATCH);
    expect(err.message).toContain('not claimed');
  });

  it('force-releases without a token, and says it was forced', async () => {
    const id = await ticket();
    await store.acquireClaim(id, 'warboss');
    const broken = await store.forceReleaseClaim(id);
    expect(broken.forced).toBe(true);
    expect(broken.owner).toBe('warboss');
    expect(claimOf(broken.node.fm.meta).owner).toBeNull();
    // And the graph says which it was, so a reader of the log can tell a
    // forced break from an ordinary release.
    expect(await store.nodeHistory(id)).toContain('force-release');
  });

  it('force-releases a legacy claim that has no token at all', async () => {
    // The claim shape the metadata idiom left behind: `claimed` with nothing
    // beside it. It blocks acquisition like any other claim, cannot be
    // released normally, and `--force` is its only exit until the cutover
    // clears it (specification `01M21RJYQP`, decision 9).
    const id = await ticket();
    await legacyClaim(id, 'an older session');
    await expect(store.acquireClaim(id, 'warboss')).rejects.toBeInstanceOf(OrkClaimConflictError);
    await expect(store.releaseClaim(id, 'guess')).rejects.toBeInstanceOf(
      OrkClaimTokenMismatchError,
    );
    const broken = await store.forceReleaseClaim(id);
    expect(broken.owner).toBe('an older session');
    expect(claimOf(broken.node.fm.meta).owner).toBeNull();
  });
});

describe('the protected fields', () => {
  it('cannot be written or cleared by setMeta — refused, not stripped', async () => {
    const id = await ticket();
    for (const patch of [
      { claimed: 'warboss' },
      { claimToken: 'a'.repeat(64) },
      { claimed: null },
      { claimToken: null },
      { ticket: 'build', claimed: 'warboss' },
    ]) {
      const err = (await store.setMeta(id, patch).catch((e: OrkError) => e)) as OrkError;
      expect(err.code, JSON.stringify(patch)).toBe('ORK_VALIDATION');
      expect(err.message).toMatch(/protected claim field/);
    }
    // And the refusal is total: the sibling key in the last patch did not land
    // either, so a partially-applied write cannot be mistaken for a claim.
    expect((await store.resolve(id)).fm.meta).toBeUndefined();
  });

  it('cannot be cleared by setMeta on a node that is claimed', async () => {
    const id = await ticket();
    const held = await store.acquireClaim(id, 'warboss');
    await expect(store.setMeta(id, { claimed: null })).rejects.toThrow(/protected claim field/);
    await expect(store.setMeta(id, { claimed: 'someone else' })).rejects.toThrow(
      /protected claim field/,
    );
    expect(claimOf((await store.resolve(id)).fm.meta).token).toBe(held.token);
  });

  it('cannot be seeded by create metadata', async () => {
    await expect(
      store.createNode({ type: 'feature', title: 'born claimed', meta: { claimed: 'warboss' } }),
    ).rejects.toThrow(/protected claim field/);
    await expect(
      store.createNode({ type: 'feature', title: 'born held', meta: { claimToken: 'x' } }),
    ).rejects.toThrow(/protected claim field/);
  });

  it('leaves every other meta key alone', async () => {
    const id = await ticket();
    await store.setMeta(id, { ticket: 'build', hitl: 'yes' });
    const held = await store.acquireClaim(id, 'warboss');
    // A claim is additive: it does not disturb the metadata already there.
    expect(held.node.fm.meta).toMatchObject({ ticket: 'build', hitl: 'yes' });
    await store.setMeta(id, { hitl: null });
    const after = await store.resolve(id);
    expect(after.fm.meta?.hitl).toBeUndefined();
    // ... and an ordinary meta write does not disturb the claim either.
    expect(claimOf(after.fm.meta).token).toBe(held.token);
  });
});

describe('the rules that still apply', () => {
  it('refuses a claim on an app-authored node the same way every write does', async () => {
    // Session records are app-authored, and meta writes on them are allowed
    // today — the restriction is on rewriting the record. A claim is a meta
    // move, so it behaves exactly as `setMeta` does and nothing new is
    // invented here; what must not change is that rewriting one is refused.
    const record = await store.createNode({ type: 'session', title: 'a close-out' });
    await expect(
      store.setBody(record.fm.id, 'rewritten', bodyVersion('')),
    ).rejects.toBeInstanceOf(OrkAppAuthoredError);
    const held = await store.acquireClaim(record.fm.id, 'warboss');
    expect(held.owner).toBe('warboss');
    await store.releaseClaim(record.fm.id, held.token);
  });

  it('refuses a claim on a node that is not there', async () => {
    await expect(store.acquireClaim('01ZZZZZZZZZZZZZZZZZZZZZZZZ', 'warboss')).rejects.toThrow(
      /no node/,
    );
    await expect(store.readClaim('01ZZZZZZZZZZZZZZZZZZZZZZZZ')).rejects.toThrow(/no node/);
  });
});

describe('the client seam speaks the same four operations', () => {
  it('claims, inspects, releases and force-releases through DirectClient', async () => {
    const client = new DirectClient(store);
    const id = await ticket();

    const held = await client.claim(id, 'warboss');
    expect(held.node.fm.id).toBe(id);
    expect(held.token).toMatch(/^[0-9a-f]{64}$/);

    const read = await client.claimInfo(id);
    expect(read.owner).toBe('warboss');
    expect(read.token).toBe(held.token);

    await expect(client.claim(id, 'warboss')).rejects.toHaveProperty(
      'code',
      ORK_CLAIM_CONFLICT,
    );
    await expect(client.release(id, 'not the token')).rejects.toHaveProperty(
      'code',
      ORK_CLAIM_TOKEN_MISMATCH,
    );

    const given = await client.release(id, held.token);
    expect(given.owner).toBe('warboss');
    expect(given.forced).toBe(false);
    expect((await client.claimInfo(id)).owner).toBeNull();

    await client.claim(id, 'nob');
    expect((await client.forceRelease(id)).forced).toBe(true);
  });
});

/**
 * A claim as the metadata idiom wrote it: the `claimed` key, no token.
 *
 * Written through the store's own migration door rather than `setMeta`, which
 * now refuses it — which is the point. Nothing in the API can produce this
 * shape any more; it can only be inherited from a graph written before
 * acquisition existed.
 */
async function legacyClaim(id: string, owner: string): Promise<void> {
  const node = await store.resolve(id);
  const path = join(store.dataDir, node.file);
  const text = await readFile(path, 'utf8');
  await writeFile(path, text.replace(/^---\n/, `---\nmeta:\n  claimed: ${owner}\n`), 'utf8');
  await store.invalidate();
}
