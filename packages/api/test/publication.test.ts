import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COALESCE_MS, GraphRefusal, RETRY_MAX_MS, RETRY_MIN_MS, retryDelay, type PublicationStatus } from '../src/index.js';
import {
  REF,
  acceptedOf,
  edit,
  externalCommit,
  git,
  kinds,
  pubFixture,
  publicationRow,
  remoteHead,
  settle,
  startPublishing,
  sync,
} from './publicationFixture.js';
import { ADMIN, READY, crash, peek, stop } from './recoveryFixture.js';

/**
 * Automatic publication and `sync` catch-up (ticket `01M44WRHC2`,
 * specification `01M44SZ5ZZ` §11, §6, §2): durable targets, five-second
 * coalescing and bounded backoff on a manual clock, fast-forward-only pushes
 * to disposable local bare remotes, divergence pause, availability through
 * provider failure, suspension only on authoritative loss, and restart from
 * durable state — including after real SIGKILLs around finalization.
 */

const accessOf = (f: { roots: Parameters<typeof peek>[0]; graphId: string }): string =>
  peek(f.roots, (db) => (db.query('select access_state as s from graph_access where graph_id = ?').get(f.graphId) as { s: string } | null)?.s ?? 'connected');

const statusOf = (answer: { result: unknown }): PublicationStatus => (answer.result as { publication: PublicationStatus }).publication;

describe.skipIf(!READY)('automatic publication from durable targets', () => {
  it('an accepted edit publishes after at most five seconds of coalescing, as one fast-forward of the newest head', async () => {
    const f = await pubFixture();
    expect(remoteHead(f)).toBeNull();
    let pushes = 0;
    f.hooks.afterPush = () => {
      pushes += 1;
    };
    await edit(f);
    f.clock.advance(2_000);
    await edit(f);
    f.clock.advance(2_000);
    await edit(f);
    const head = acceptedOf(f);
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'pending', targetRevision: head, publishedRevision: null, upToDate: false });
    // The window runs from the first unpushed wake: nothing at 4.999 s, the push at 5 s.
    f.clock.advance(COALESCE_MS - 4_000 - 1);
    await settle(f);
    expect(pushes).toBe(0);
    expect(remoteHead(f)).toBeNull();
    f.clock.advance(1);
    await settle(f);
    expect(f.log).toEqual([{ graphId: f.graphId, outcome: 'published', target: head }]);
    expect(pushes).toBe(1);
    expect(remoteHead(f)).toBe(head);
    expect(publicationRow(f)).toMatchObject({ target: head, published: head, failures: 0, retryAt: null });
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'published', upToDate: true, publishedRevision: head });
    // Only fast-forwards: the remote's history is exactly the server's.
    expect(git(f.remote, 'rev-list', REF)).toBe(git(f.repo, 'rev-list', head));
    await stop(f.service);
  });

  it('sync is read/write only, schedules atomically, answers accepted/scheduled/publication separately, and catches up at once', async () => {
    const f = await pubFixture();
    await edit(f);
    const head = acceptedOf(f);
    const before = peek(f.roots, (db) => Number((db.query('select needed from recovery_sequence where scope = ?').get(`graph:${f.graphId}`) as { needed: number }).needed));

    // A read-only key cannot trigger catch-up: refused at the final gate, nothing scheduled beyond its rejected receipt.
    const readOnly = await f.service.graphs
      .invoke(f.service.keys.authenticate(f.reader.token), f.graphId, 'sync', { expectGeneration: f.generation, operationId: randomUUID() })
      .catch((e: GraphRefusal) => e);
    expect((readOnly as GraphRefusal).code).toBe('ORK_SCOPE_DENIED');
    expect((readOnly as GraphRefusal).receipt?.state).toBe('rejected');

    // A caller can name no remote, ref or source branch.
    for (const extra of [{ remote: 'file:///elsewhere' }, { ref: 'refs/heads/main' }, { branch: 'main' }, { force: true }]) {
      const bad = await sync(f, extra).catch((e: GraphRefusal) => e);
      expect(['ORK_BAD_REQUEST', 'ORK_VALIDATION']).toContain((bad as GraphRefusal).code);
      expect((bad as GraphRefusal).receipt).toBeUndefined();
    }

    // The sync's own receipt answers before any upload: obligations, not success.
    let pushedBeforeAnswer = false;
    f.hooks.afterPush = () => {
      pushedBeforeAnswer = true;
    };
    const answer = await sync(f);
    expect(pushedBeforeAnswer).toBe(false);
    expect(answer.receipt).toMatchObject({ state: 'committed', changed: false, revision: head, affectedIds: [] });
    expect(answer.result).toMatchObject({ acceptedRevision: head, scheduledTarget: head });
    expect(statusOf(answer)).toMatchObject({ state: 'pending', acceptedRevision: head, targetRevision: head, publishedRevision: null, upToDate: false });
    const operationId = answer.receipt!.operationId;
    const recorded = peek(f.roots, (db) => ({
      journal: db.query('select phase, changed, terminal_revision from operation_journal where operation_id = ?').get(operationId),
      audit: db.query("select action, outcome from audit_event where detail like ?").all(`%${operationId}%`),
      target: (db.query('select target_revision as t from graph_publication where graph_id = ?').get(f.graphId) as { t: string }).t,
      needed: Number((db.query('select needed from recovery_sequence where scope = ?').get(`graph:${f.graphId}`) as { needed: number }).needed),
    }));
    expect(recorded.journal).toEqual({ phase: 'committed', changed: 0, terminal_revision: head });
    expect(recorded.audit).toEqual([{ action: 'graph.sync', outcome: 'succeeded' }]);
    expect(recorded.target).toBe(head);
    // The rejected read-only attempt and this sync each advance it.
    expect(recorded.needed).toBe(before + 2);

    // Sync wakes publication immediately: no clock movement needed.
    await settle(f);
    expect(remoteHead(f)).toBe(head);
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'published', upToDate: true });

    // The same ID again returns the same receipt and the publisher's current status; nothing new is scheduled.
    const again = await f.service.graphs.invoke(f.service.keys.authenticate(f.writer.token), f.graphId, 'sync', {
      expectGeneration: f.generation,
      operationId,
    });
    expect(again.receipt).toEqual(answer.receipt);
    expect(statusOf(again)).toMatchObject({ state: 'published', publishedRevision: head });
    await stop(f.service);
  });

  it('a sync whose finalization fails records nothing: no receipt, audit, target or sequence move alone', async () => {
    const f = await pubFixture();
    const read = () =>
      peek(f.roots, (db) => ({
        target: (db.query('select target_revision as t from graph_publication where graph_id = ?').get(f.graphId) as { t: string } | null)?.t ?? null,
        needed: Number((db.query('select needed from recovery_sequence where scope = ?').get(`graph:${f.graphId}`) as { needed: number } | null)?.needed ?? 0),
        audits: (db.query("select count(*) as n from audit_event where action = 'graph.sync'").get() as { n: number }).n,
      }));
    const before = read();
    f.switches.finalize.beforeAudit = () => {
      throw new Error('injected audit failure');
    };
    const refused = await sync(f).catch((e: GraphRefusal) => e);
    f.switches.finalize.beforeAudit = undefined;
    expect((refused as GraphRefusal).code).toBe('ORK_RECOVERY_REQUIRED');
    expect((refused as GraphRefusal).receipt?.state).toBe('unknown');
    expect(read()).toEqual(before);
    expect(f.log).toEqual([]);
    await stop(f.service);
  });

  it('sync may name an accepted ancestor (target stays the accepted head); anything else is refused', async () => {
    const f = await pubFixture();
    await edit(f);
    const older = acceptedOf(f);
    await edit(f);
    const head = acceptedOf(f);
    const answer = await sync(f, { revision: older });
    expect(answer.result).toMatchObject({ acceptedRevision: head, scheduledTarget: head });
    expect(publicationRow(f)!.target).toBe(head);
    const unknown = await sync(f, { revision: 'f'.repeat(40) }).catch((e: GraphRefusal) => e);
    expect((unknown as GraphRefusal).code).toBe('ORK_NOT_FOUND');
    expect((unknown as GraphRefusal).receipt?.state).toBe('rejected');
    await settle(f);
    expect(remoteHead(f)).toBe(head);
    await stop(f.service);
  });
});

describe.skipIf(!READY)('pinned targets and concurrent edits', () => {
  it('advances published only to the pinned target; an edit made during the push stays pending and publishes next', async () => {
    const f = await pubFixture();
    await edit(f);
    const pinned = acceptedOf(f);
    let during: string | null = null;
    f.hooks.beforePush = async () => {
      f.hooks.beforePush = undefined;
      await edit(f, 'written while the push was in flight');
      during = acceptedOf(f);
    };
    f.clock.advance(COALESCE_MS);
    await settle(f);
    expect(during).not.toBeNull();
    expect(during).not.toBe(pinned);
    expect(remoteHead(f)).toBe(pinned);
    expect(publicationRow(f)).toMatchObject({ published: pinned, target: during });
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'pending', publishedRevision: pinned, targetRevision: during, upToDate: false });
    f.clock.advance(COALESCE_MS);
    await settle(f);
    expect(remoteHead(f)).toBe(during);
    expect(publicationRow(f)).toMatchObject({ published: during, target: during });
    await stop(f.service);
  });

  it('a push that succeeded but was never recorded is not called published; restart verifies it without pushing again', async () => {
    const f = await pubFixture();
    await edit(f);
    const head = acceptedOf(f);
    f.hooks.beforeRecord = () => {
      throw new Error('process lost before recording');
    };
    f.clock.advance(COALESCE_MS);
    await settle(f);
    expect(remoteHead(f)).toBe(head);
    expect(publicationRow(f)).toMatchObject({ published: null, target: head, failures: 1 });
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'retrying', publishedRevision: null, upToDate: false });
    f.hooks.beforeRecord = undefined;
    await stop(f.service);

    let pushes = 0;
    f.hooks.afterPush = () => {
      pushes += 1;
    };
    const restarted = await startPublishing(f);
    // The durable retry time stands across restart; reaching it verifies the remote and records it.
    f.clock.advance(RETRY_MIN_MS);
    await restarted.publisher.settled();
    expect(pushes).toBe(0);
    expect(publicationRow(f)).toMatchObject({ published: head, failures: 0 });
    expect(f.log.at(-1)).toMatchObject({ outcome: 'published' });
    await stop(restarted);
  });
});

describe.skipIf(!READY)('restart and lost notifications resume from durable targets', () => {
  it('an edit whose wake was lost (stopped before its timer) is published by the startup scan', async () => {
    const f = await pubFixture();
    await edit(f);
    const head = acceptedOf(f);
    await stop(f.service); // its five-second timer never fires
    expect(remoteHead(f)).toBeNull();
    const restarted = await startPublishing(f);
    f.clock.advance(0);
    await restarted.publisher.settled();
    expect(remoteHead(f)).toBe(head);
    expect(restarted.publisher.status(f.graphId)).toMatchObject({ state: 'published', upToDate: true });
    await stop(restarted);
  });

  // `after-store-outcome`: the commit landed and nothing was finalized — marker recovery rebuilds receipt and target together.
  // (A kill between witness and SQLite commit is the managed-state maintenance case, covered by the recovery suite.)
  for (const point of ['after-store-outcome', 'finalize:after-sqlite-commit', 'after-finalization'] as const) {
    it(`a real SIGKILL at ${point}: restart reconstructs the receipt and its target, then publishes it`, async () => {
      const f = await pubFixture();
      await stop(f.service);
      const args = { expectGeneration: f.generation, operationId: randomUUID(), type: 'feature', title: `killed at ${point}`, body: 'b' };
      const child = await crash({ ...f, nodeId: '', worktree: '', control: undefined!, switches: f.switches, service: f.service }, point, 'create', args);
      expect(child.stdout).toContain(`KILL ${point}`);
      expect(child.signal).toBe('SIGKILL');
      const restarted = await startPublishing(f);
      const branch = git(f.repo, 'rev-parse', 'refs/heads/orchestrator');
      // Marker recovery (or the finalized transaction) leaves the accepted head and its publication obligation together.
      expect(acceptedOf({ service: restarted, graphId: f.graphId })).toBe(branch);
      expect(publicationRow(f)!.target).toBe(branch);
      f.clock.advance(0);
      await restarted.publisher.settled();
      expect(remoteHead(f)).toBe(branch);
      expect(git(f.remote, 'log', '-1', '--format=%B', REF)).toContain(args.operationId);
      expect(publicationRow(f)).toMatchObject({ published: branch, target: branch });
      await stop(restarted);
    });
  }
});

describe.skipIf(!READY)('provider failure degrades publication only; authoritative loss follows suspension', () => {
  it('timeouts, rate limits and outages retry 5 s → 5 min while connected reads and writes continue', async () => {
    const f = await pubFixture();
    f.credentials.degraded = 'timeout';
    await edit(f);
    f.clock.advance(COALESCE_MS);
    await settle(f);
    expect(publicationRow(f)).toMatchObject({ failures: 1, reason: 'provider-timeout', published: null });
    const expected = [RETRY_MIN_MS, 10_000, 20_000, 40_000, 80_000, 160_000, RETRY_MAX_MS, RETRY_MAX_MS];
    expect(expected.map((_, i) => retryDelay(i + 1))).toEqual(expected);
    for (const [i, reason] of (['rate-limited', 'provider-error', 'timeout', 'rate-limited', 'provider-error', 'timeout', 'timeout'] as const).entries()) {
      f.credentials.degraded = reason;
      const delay = retryDelay(i + 1);
      f.clock.advance(delay - 1);
      await settle(f);
      expect(publicationRow(f)!.failures).toBe(i + 1);
      f.clock.advance(1);
      await settle(f);
      expect(publicationRow(f)).toMatchObject({ failures: i + 2, reason: `provider-${reason}` });
      // The graph stays connected and fully usable: an accepted edit is not a backup, and not blocked by one.
      const answer = await edit(f);
      expect(answer.receipt?.state).toBe('committed');
      const read = await f.service.graphs.invoke(f.service.keys.authenticate(f.reader.token), f.graphId, 'body', {
        nodeId: (answer.result as { nodeId: string }).nodeId,
      });
      expect(read.revision).toBe(acceptedOf(f));
      expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'retrying', publishedRevision: null, upToDate: false });
    }
    expect(accessOf(f)).toBe('connected');
    expect(remoteHead(f)).toBeNull();
    // A sync during the backoff wakes it now; the provider has recovered.
    f.credentials.degraded = null;
    const answer = await sync(f);
    expect(statusOf(answer).state).toBe('retrying');
    await settle(f);
    expect(remoteHead(f)).toBe(acceptedOf(f));
    expect(publicationRow(f)).toMatchObject({ failures: 0, retryAt: null, reason: null });
    await stop(f.service);
  });

  it('an unreachable remote is a transport failure that retries, never a suspension', async () => {
    const f = await pubFixture();
    await edit(f);
    // The fixture remote is unreachable for the attempt: an empty directory where the repository was.
    const away = `${f.remote}-away`;
    renameSync(f.remote, away);
    mkdirSync(f.remote);
    f.clock.advance(COALESCE_MS);
    await settle(f);
    expect(publicationRow(f)).toMatchObject({ failures: 1, published: null });
    expect(['remote-missing', 'transport']).toContain(publicationRow(f)!.reason);
    expect(accessOf(f)).toBe('connected');
    rmdirSync(f.remote);
    renameSync(away, f.remote);
    f.clock.advance(RETRY_MIN_MS);
    await settle(f);
    expect(remoteHead(f)).toBe(acceptedOf(f));
    await stop(f.service);
  });

  it('confirmed access loss suspends through the registry: publication blocks with its obligation kept, and resumes after reconnect', async () => {
    const f = await pubFixture();
    await edit(f);
    const head = acceptedOf(f);
    f.gh.revoke('7001', '1001');
    f.clock.advance(COALESCE_MS);
    await settle(f);
    const view = await f.service.registry.reconcile(f.graphId);
    expect(view[0]).toMatchObject({ evidence: 'not-granted' });
    expect(accessOf(f)).toBe('suspended');
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'blocked', reason: 'access-suspended', targetRevision: head, publishedRevision: null });
    expect(remoteHead(f)).toBeNull();
    // Suspended content is not served.
    expect(() => f.service.authorizer.recheck(f.service.keys.authenticate(f.reader.token), 'read', f.graphId)).toThrow(
      expect.objectContaining({ code: 'ORK_GRAPH_SUSPENDED' }),
    );
    // Reconnect is the explicit administrator operation; publication then resumes on its schedule.
    f.gh.grant('7001', { repositoryId: '1001', owner: 'acme', name: 'plans', private: true });
    await f.service.registry.reconnect(ADMIN, { graph: f.graphId });
    f.clock.advance(RETRY_MAX_MS);
    await settle(f);
    expect(remoteHead(f)).toBe(head);
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'published', upToDate: true });
    await stop(f.service);
  });
});

describe.skipIf(!READY)('divergence pauses; races reinspect; nothing is forced, pulled or adopted', () => {
  it('a remote ref holding history the server does not have pauses publication until an administrator resumes', async () => {
    const f = await pubFixture();
    await edit(f);
    await sync(f);
    await settle(f);
    const published = acceptedOf(f);
    expect(remoteHead(f)).toBe(published);
    const outside = externalCommit(f, published);
    await edit(f);
    f.clock.advance(COALESCE_MS);
    await settle(f);
    expect(remoteHead(f)).toBe(outside); // untouched
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'paused', reason: 'remote-unexpected', pausedRemote: outside, publishedRevision: published });
    // The outsider's commit never entered the managed repository.
    expect(() => git(f.repo, 'cat-file', '-e', `${outside}^{commit}`)).toThrow();
    // More edits and a sync stay pending; the pause holds and nothing is pushed.
    await edit(f);
    const answer = await sync(f);
    expect(statusOf(answer).state).toBe('paused');
    await settle(f);
    f.clock.advance(RETRY_MAX_MS * 2);
    await settle(f);
    expect(remoteHead(f)).toBe(outside);
    // Paused state survives restart.
    await stop(f.service);
    const restarted = await startPublishing(f);
    f.clock.advance(0);
    await restarted.publisher.settled();
    expect(remoteHead(f)).toBe(outside);
    expect(restarted.publisher.status(f.graphId).state).toBe('paused');
    // Resuming without reconciling pauses again.
    restarted.publisher.resume(ADMIN, f.graphId);
    await restarted.publisher.settled();
    expect(restarted.publisher.status(f.graphId).state).toBe('paused');
    // The administrator reconciles by hand (here: restores the remote ref to the server's published revision), then resumes.
    git(f.remote, 'update-ref', REF, published);
    const resumed = restarted.publisher.resume(ADMIN, f.graphId);
    expect(resumed.state).toBe('pending');
    await restarted.publisher.settled();
    expect(remoteHead(f)).toBe(acceptedOf({ service: restarted, graphId: f.graphId }));
    expect(
      peek(f.roots, (db) => db.query("select administrator, outcome from audit_event where action = 'graph.publication.resume'").all()),
    ).toEqual([
      { administrator: ADMIN.label, outcome: 'succeeded' },
      { administrator: ADMIN.label, outcome: 'succeeded' },
    ]);
    await stop(restarted);
  });

  it('a rewritten remote (not a descendant of what was published) pauses as well', async () => {
    const f = await pubFixture();
    await edit(f);
    await sync(f);
    await settle(f);
    const rewritten = externalCommit(f, null);
    await edit(f);
    f.clock.advance(COALESCE_MS);
    await settle(f);
    expect(remoteHead(f)).toBe(rewritten);
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'paused', pausedRemote: rewritten });
    await stop(f.service);
  });

  it('a push race is a failed publication followed by a new inspection: the racing commit is never overwritten', async () => {
    const f = await pubFixture();
    await edit(f);
    let raced: string | null = null;
    let pushCodes: Array<number | null> = [];
    f.hooks.beforePush = () => {
      f.hooks.beforePush = undefined;
      raced = externalCommit(f, null);
    };
    f.hooks.afterPush = (_g, _t, code) => {
      pushCodes.push(code);
    };
    f.clock.advance(COALESCE_MS);
    await settle(f);
    expect(pushCodes).toHaveLength(1);
    expect(pushCodes[0]).not.toBe(0); // rejected as non-fast-forward
    expect(remoteHead(f)).toBe(raced);
    expect(f.service.publisher.status(f.graphId)).toMatchObject({ state: 'paused', pausedRemote: raced, publishedRevision: null });
    pushCodes = [];
    await stop(f.service);
  });
});
