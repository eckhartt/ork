import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceHostPath } from '../src/host.js';
import { newUlid } from '../src/ids.js';
import { initializeManagedService, startManagedState, type ManagedStateService } from '../src/managedState.js';

/**
 * The managed-state reconciliation primitive (`reconcileGraph`, ticket
 * `01M44WQV74`): a read-only view of one graph's history through its own
 * supervised seam, admitted or not, and `adopt` as the only way to move the
 * accepted head — every start-time check against the adopted head, then one
 * protected transaction. Real runner, real Git >= 2.42, real metadata.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null;
const IDENTITY = { name: 'ork-test-service', email: 'service@ork.invalid' };

let box: string;
let n = 0;

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-managed-reconcile-'));
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

function makeRoots() {
  const base = join(box, `r${(n += 1)}`);
  mkdirSync(base, { mode: 0o700 });
  const roots = { home: join(base, 'home'), hostState: join(base, 'hs') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  return roots;
}

const start = (roots: { home: string; hostState: string }) => startManagedState({ ...roots, runner: HOST!, git: GIT!, identity: IDENTITY });

const acceptedOf = (s: ManagedStateService, graphId: string): string =>
  s.metadata.read((db) => (db.query('select accepted_head as h from graph_enrollment where graph_id = ?').get(graphId) as { h: string }).h);

describe.skipIf(!READY)('reconcileGraph', () => {
  it('reads a held graph, refuses to adopt over dirt or a wrong head, re-closes it, and adopts in one transaction', async () => {
    const roots = makeRoots();
    initializeManagedService(roots);
    let service = (await start(roots)).service!;
    const { graphId, generation, acceptedHead, store } = await service.enrollNewGraph({ serverAuthority: true });
    const nodeId = newUlid();
    const operationId = randomUUID();
    const outcome = await store.serverCreateNode(
      nodeId,
      { type: 'feature', title: 'Landed, never accepted' },
      { operationId, operation: 'create', actorId: 'actor-fixture', generation, requestDigest: 'f'.repeat(64), expectRevision: acceptedHead },
    );
    expect(outcome.outcome).toBe('committed');
    const landed = (outcome as { revision: string }).revision;
    await service.stop();

    // Restart: the branch is ahead of the accepted head, so the graph is held and not admitted.
    const restarted = await start(roots);
    service = restarted.service!;
    expect(restarted.diagnosis.graphs[graphId]!.state).toBe('needs-recovery');
    const worktree = join(roots.home, 'graphs', graphId, 'repo', '.git', 'ork', 'worktree');
    const sequence = (): number => service.metadata.expected.sequence;
    const before = sequence();

    const read = await service.reconcileGraph(graphId, async (view) => {
      expect([view.admitted, view.acceptedHead, view.generation]).toEqual([false, acceptedHead, generation]);
      expect(await view.inspect()).toEqual({ branchHead: landed, reasons: [] });
      const chain = (await view.chain(acceptedHead, landed))!;
      expect(chain).toHaveLength(1);
      expect(chain[0]).toMatchObject({ revision: landed, parents: [acceptedHead], marker: { operationId, reservedIds: [nodeId], affectedIds: [nodeId] } });
      const file = chain[0]!.files[0]!;
      expect(file).toMatch(new RegExp(`^nodes/${nodeId}.*\\.md$`));
      // Not an ancestor, not a commit, not a path inside the tree: no answer rather than a guess.
      expect(await view.chain(landed, acceptedHead)).toBeNull();
      expect(await view.chain('0'.repeat(40), landed)).toBeNull();
      expect(await view.committedFile(landed, file)).toContain('Landed, never accepted');
      expect(await view.committedFile(acceptedHead, file)).toBeNull();
      expect(await view.committedFile(landed, '../escape')).toBeNull();
      // Adopting a head the branch is not at refuses and records nothing.
      await expect(view.adopt(acceptedHead, () => undefined)).rejects.toThrow(/cannot adopt/);
      return file;
    });
    const file = read.result;
    // Not adopted: closed again and still held; nothing was written.
    expect(read.diagnosis.state).toBe('needs-recovery');
    expect(() => service.graph(graphId)).toThrow(/needs-recovery/);
    expect([sequence(), acceptedOf(service, graphId)]).toEqual([before, acceptedHead]);

    // Dirt: inspect names it, committed bytes are not vouched for, adopt refuses — and the file stays.
    const stray = join(worktree, 'nodes', 'stray.md');
    writeFileSync(stray, 'not ours\n');
    await service.reconcileGraph(graphId, async (view) => {
      expect((await view.inspect()).reasons.map((r) => r.message).join(' ')).toMatch(/uncommitted or unknown files/);
      expect(await view.committedFile(landed, file)).toBeNull();
      await expect(view.adopt(landed, () => undefined)).rejects.toThrow(/cannot adopt/);
    });
    expect([sequence(), acceptedOf(service, graphId)]).toEqual([before, acceptedHead]);
    rmSync(stray);

    // A failing `alongside` rolls the head back with it.
    await service.reconcileGraph(graphId, async (view) => {
      await expect(
        view.adopt(landed, () => {
          throw new Error('fixture: the finalization fails');
        }),
      ).rejects.toThrow(/finalization fails/);
    });
    expect([sequence(), acceptedOf(service, graphId), service.diagnosis().graphs[graphId]!.state]).toEqual([before, acceptedHead, 'needs-recovery']);

    // Clean: adopt records the head and the caller's change in one protected transaction, then admits the graph.
    const adopted = await service.reconcileGraph(graphId, async (view) => {
      await view.adopt(landed, (db) => {
        db.query("insert into maintenance_log (at, actor, action, detail) values ('t', 'fixture', 'reconcile-fixture', '{}')").run();
      });
      await expect(view.adopt(landed, () => undefined)).rejects.toThrow(/at most once/);
    });
    expect(adopted.diagnosis).toMatchObject({ state: 'ready', acceptedHead: landed, generation });
    expect([sequence(), acceptedOf(service, graphId)]).toEqual([before + 1, landed]);
    expect(service.graph(graphId).worktree).toBe(worktree);
    expect(await service.checkGraphNow(graphId)).toEqual([]);
    await service.stop();

    // And a plain restart now finds it ready, with the same generation.
    const again = await start(roots);
    expect(again.diagnosis.graphs[graphId]).toMatchObject({ state: 'ready', acceptedHead: landed, generation });
    await again.service!.stop();
  }, 60_000);
});
