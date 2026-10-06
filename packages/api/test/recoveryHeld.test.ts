import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatOperationMarker, parseOperationMarker } from '@ork/core';
import { inspectManagedState, protectedStateDigest, reenrollValidated, restoreVerified } from '@ork/core/managed-state';
import { ADMIN_SOCKET_NAME, adminRequest } from '@ork/core/service-admin';
import type { ApiService, IssuedKey } from '../src/index.js';
import {
  READY,
  commitCount,
  crash,
  createArgs,
  dbPath,
  enospc,
  fixture,
  git,
  headOf,
  observe,
  once,
  peek,
  receiptOf,
  recoveredFor,
  repoOf,
  retry,
  setBodyArgs,
  start,
  startReady,
  stop,
  titled,
  traces,
  type Fixture,
} from './recoveryFixture.js';

/**
 * Held outcomes, storage failures, witness mismatch, restore and tombstones
 * (ticket `01M44WQV74`, specification `01M44SZ5ZZ` §6, §9).
 *
 * Every scenario runs on a disposable managed home with real Git and SQLite.
 * Intrusions into a graph's history are made with ordinary Git on the
 * fixture's own store, exactly as an operator or a stray program could;
 * storage failures are one-shot throws at the protected transaction's own
 * durable-write boundaries (a disk-full `ENOSPC` where the witness or the
 * finalization would land), never a mocked outcome of the operation itself.
 */

const intruder = (cwd: string, ...args: string[]) => git(cwd, '-c', 'user.name=intruder', '-c', 'user.email=intruder@ork.invalid', '-c', 'commit.gpgSign=false', ...args);

/** The held audit rows of an operation, and the journal row, read independently. */
function heldAudits(f: Fixture, operationId: string): number {
  return observe(f, operationId).audits.filter((a) => JSON.parse(a.detail as string).held !== undefined).length;
}

/** Bounded check that a write is refused before any reservation. */
async function refusedWithoutReservation(service: ApiService, f: Fixture, args: Record<string, unknown>): Promise<string | undefined> {
  const tried = await retry(service, f, 'setBody', args);
  const row = service.managed.metadata.read((db) => db.query('select 1 from operation_journal where operation_id = ?').get(args.operationId as string));
  expect(row).toBeNull();
  return tried.code;
}

describe.skipIf(!READY)('a reconciliation is one protected transaction or nothing', () => {
  it.each([
    { name: 'a fault inside it', fault: 'transaction' as const },
    { name: 'a disk-full witness write', fault: 'disk-full' as const },
  ])('$name records nothing; the next restart reconstructs everything together', async ({ fault }) => {
    const f = await fixture();
    const args = setBodyArgs(f);
    await stop(f.service);
    const child = await crash(f, 'after-store-outcome', 'setBody', args);
    expect(child.signal).toBe('SIGKILL');
    const killed = observe(f, args.operationId);

    const failing =
      fault === 'transaction'
        ? await startReady(f.roots, f.gh, {
            recoveryFaults: {
              inTransaction: once(() => new Error('fixture: the reconciliation transaction fails')),
            },
          })
        : await startReady(f.roots, f.gh, { faults: { witness: { beforeRename: once(enospc) } } });
    const report = failing.recovery.find((g) => g.graphId === f.graphId)!;
    expect(report).toMatchObject({ state: 'unreconciled', operations: [{ outcome: 'held' }] });
    expect(report.error).toMatch(fault === 'transaction' ? /reconciliation transaction fails/ : /ENOSPC/);
    expect(failing.directory.availability(f.graphId)).toEqual({ available: false, reason: 'needs-recovery' });
    expect(failing.managed.metadata.admission.open).toBe(true);
    await stop(failing);
    const untouched = observe(f, args.operationId);
    expect(untouched).toEqual(killed);

    const service = await startReady(f.roots, f.gh);
    const after = observe(f, args.operationId);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'committed', changed: true, revision: killed.branchHead });
    // Exactly one protected transaction: receipt, audit, accepted head, publication target and recovery-needed together.
    expect(after.database.sequence).toBe(killed.database.sequence + 1);
    expect([after.accepted, after.target, after.needed]).toEqual([killed.branchHead, killed.branchHead, killed.needed + 1]);
    traces.push({ scenario: `reconcile-atomic-${fault}`, killed, failedReport: report, untouched, after, recovery: service.recovery });
    await stop(service);
  }, 120_000);
});

// ── held: nothing proves an outcome ───────────────────────────────────

interface Intrusion {
  name: string;
  point: 'after-store-outcome' | 'before-git-commit' | 'gate:transitioned';
  /** Make the intrusion; returns how to undo it as an operator would, when the case then resolves. */
  intrude: (f: Fixture, operationId: string) => (() => void) | null;
  reason: RegExp;
  /** What a restart after the operator's undo establishes. */
  resolves?: 'committed' | 'rejected';
}

const INTRUSIONS: Intrusion[] = [
  {
    name: 'an unknown file beside a landed commit',
    point: 'after-store-outcome',
    intrude: (f) => {
      const stray = join(f.worktree, 'nodes', 'stray-residue.md');
      writeFileSync(stray, 'left behind\n');
      return () => rmSync(stray);
    },
    reason: /not clean/,
    resolves: 'committed',
  },
  {
    name: 'a written but uncommitted node file',
    point: 'before-git-commit',
    intrude: (f) => {
      const file = git(f.worktree, 'ls-files', `nodes/${f.nodeId}*`);
      writeFileSync(join(f.worktree, file), readFileSync(join(f.worktree, file), 'utf8').replace('first draft', 'half written'));
      return () => git(f.worktree, 'checkout', '--', file);
    },
    reason: /not clean/,
    resolves: 'rejected',
  },
  {
    name: 'a commit carrying its operation ID with another digest',
    point: 'gate:transitioned',
    intrude: (f, operationId) => {
      const row = observe(f, operationId).journal!;
      const file = git(f.worktree, 'ls-files', `nodes/${f.nodeId}*`);
      writeFileSync(join(f.worktree, file), `${readFileSync(join(f.worktree, file), 'utf8')}\nforged\n`);
      intruder(f.worktree, 'add', '--', file);
      const digest = row.request_digest as string;
      const marker = formatOperationMarker({
        version: 1,
        operationId,
        operation: 'setBody',
        actorId: row.actor_id as string,
        generation: row.request_generation as string,
        requestDigest: `${digest.slice(0, -1)}${digest.endsWith('0') ? '1' : '0'}`,
        auditTime: new Date().toISOString(),
        parentRevision: row.starting_revision as string,
        affectedIds: [f.nodeId],
        reservedIds: [],
      });
      intruder(f.worktree, 'commit', '--quiet', '--no-verify', '--cleanup=verbatim', '-m', `node: body ${f.nodeId}`, '-m', marker);
      return null;
    },
    reason: /conflicting marker.*another request digest/,
  },
  {
    name: 'two commits naming it',
    point: 'after-store-outcome',
    intrude: (f) => {
      const message = git(repoOf(f), 'log', '-1', '--format=%B', 'refs/heads/orchestrator');
      const [subject, ...rest] = message.split('\n\n');
      intruder(f.worktree, 'commit', '--quiet', '--allow-empty', '--no-verify', '--cleanup=verbatim', '-m', subject!, '-m', rest.join('\n\n'));
      return null;
    },
    reason: /conflicting markers: 2 commits/,
  },
  {
    name: 'history rewound beneath its base',
    point: 'after-store-outcome',
    intrude: (f) => {
      const root = git(repoOf(f), 'rev-list', '--max-parents=0', 'refs/heads/orchestrator');
      intruder(f.worktree, 'reset', '--quiet', '--hard', root);
      return null;
    },
    reason: /missing, merged or not on the branch/,
  },
  {
    name: 'a detached worktree',
    point: 'after-store-outcome',
    intrude: (f) => {
      intruder(f.worktree, 'checkout', '--quiet', '--detach');
      return () => intruder(f.worktree, 'checkout', '--quiet', 'orchestrator');
    },
    reason: /not attached/,
    resolves: 'committed',
  },
  {
    name: 'an unexplained commit beyond its own',
    point: 'after-store-outcome',
    intrude: (f) => {
      intruder(f.worktree, 'commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'someone else');
      return null;
    },
    reason: /commits no reconciled operation explains/,
  },
];

describe.skipIf(!READY)('conflicting markers, missing history, dirt and ambiguous refs stay held with files preserved', () => {
  it.each(INTRUSIONS)('$name', async ({ name, point, intrude, reason, resolves }) => {
    const f = await fixture();
    const args = setBodyArgs(f);
    await stop(f.service);
    const child = await crash(f, point, 'setBody', args);
    expect(child.signal).toBe('SIGKILL');
    const killed = observe(f, args.operationId);
    const undo = intrude(f, args.operationId);
    const intruded = observe(f, args.operationId);

    const service = await startReady(f.roots, f.gh);
    const decided = recoveredFor(service, args.operationId)!;
    expect(decided.outcome).toBe('held');
    expect(decided.reason).toMatch(reason);
    // Held unknown with its original ID: never committed, never rejected.
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'unknown', errorCode: 'ORK_RECOVERY_REQUIRED' });
    expect(service.directory.availability(f.graphId)).toEqual({ available: false, reason: 'needs-recovery' });
    await stop(service);
    const held = observe(f, args.operationId);
    expect(held.journal).toMatchObject({ phase: 'unknown', error_code: 'ORK_RECOVERY_REQUIRED' });
    // Nothing adopted, nothing swept: the head, the branch and every file are exactly as the intrusion left them.
    expect([held.accepted, held.target, held.branchHead, held.worktreeStatus]).toEqual([killed.accepted, killed.target, intruded.branchHead, intruded.worktreeStatus]);
    expect(heldAudits(f, args.operationId)).toBe(1);

    // Restarting again holds it again and records nothing new: no checkpoint loop.
    const again = await startReady(f.roots, f.gh);
    expect(recoveredFor(again, args.operationId)?.outcome).toBe('held');
    await stop(again);
    const twice = observe(f, args.operationId);
    expect([twice.database, twice.needed, heldAudits(f, args.operationId)]).toEqual([held.database, held.needed, 1]);

    const trace: Record<string, unknown> = { scenario: `held-${name.replace(/\W+/g, '-')}`, killed, intruded, held, recovery: decided };
    if (resolves !== undefined && undo !== null) {
      // The operator puts the files back; the next restart proves the outcome from the same evidence.
      undo();
      const fixed = await startReady(f.roots, f.gh);
      expect(receiptOf(fixed, f, args.operationId)).toMatchObject(
        resolves === 'committed' ? { state: 'committed', changed: true, revision: killed.branchHead } : { state: 'rejected', errorCode: 'ORK_INTERRUPTED' },
      );
      expect(fixed.directory.availability(f.graphId)).toEqual({ available: true });
      trace.resolved = { receipt: receiptOf(fixed, f, args.operationId), recovery: fixed.recovery };
      await stop(fixed);
      // The stray file was never committed by anyone.
      expect(git(repoOf(f), 'log', '--all', '--name-only', '--format=')).not.toContain('stray-residue');
    }
    traces.push(trace);
  }, 120_000);
});

// ── storage and audit failures in a live service ──────────────────────

describe.skipIf(!READY)('no-op receipt, disk-full and audit failures: committed history is never called untouched', () => {
  it('a no-op whose durable receipt fails is unknown and holds writes, then is proven rejected', async () => {
    const f = await fixture();
    const count = commitCount(f);
    f.switches.outcome = (_id, o) => {
      if (o.outcome === 'noop') f.switches.transaction.beforeWitness = once(() => new Error('fixture: the no-op receipt transaction fails'));
      return o;
    };
    const args = setBodyArgs(f, 'first draft');
    const tried = await retry(f.service, f, 'setBody', args);
    f.switches.outcome = null;
    expect([tried.code, tried.receipt?.state]).toEqual(['ORK_RECOVERY_REQUIRED', 'unknown']);
    expect(await refusedWithoutReservation(f.service, f, setBodyArgs(f, 'blocked'))).toBe('ORK_RECOVERY_REQUIRED');
    expect(commitCount(f)).toBe(count);
    await stop(f.service);
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'rejected', changed: false, errorCode: 'ORK_INTERRUPTED' });
    expect((await retry(service, f, 'setBody', setBodyArgs(f, 'now admitted'))).receipt).toMatchObject({ state: 'committed' });
    await stop(service);
  }, 60_000);

  it('disk full before the reservation: nothing is reserved and nothing starts', async () => {
    const f = await fixture();
    const count = commitCount(f);
    f.switches.transaction.witness = { beforeRename: once(enospc) };
    const args = createArgs(f, 'Never reserved');
    const tried = await retry(f.service, f, 'create', args);
    f.switches.transaction.witness = undefined;
    expect([tried.code, tried.receipt]).toEqual(['ORK_WITNESS_WRITE', undefined]);
    expect(() => receiptOf(f.service, f, args.operationId)).toThrow(/no operation/);
    expect(commitCount(f)).toBe(count);
    expect(f.service.managed.metadata.admission.open).toBe(true);
    // Admission is untouched: the identical request now runs, once.
    expect((await retry(f.service, f, 'create', args)).receipt).toMatchObject({ state: 'committed', changed: true });
    expect(await titled(f.service, f, 'Never reserved')).toBe(1);
    await stop(f.service);
  }, 60_000);

  it('disk full after the commit: unknown, never rejected; no later write sweeps residue; restart recovers the marker', async () => {
    const f = await fixture();
    f.switches.outcome = (_id, o) => {
      if (o.outcome === 'committed') f.switches.transaction.witness = { beforeRename: once(enospc) };
      return o;
    };
    const args = setBodyArgs(f);
    const tried = await retry(f.service, f, 'setBody', args);
    f.switches.outcome = null;
    f.switches.transaction.witness = undefined;
    expect([tried.code, tried.receipt?.state, tried.receipt?.changed]).toEqual(['ORK_RECOVERY_REQUIRED', 'unknown', undefined]);
    const landed = headOf(f);
    expect(parseOperationMarker(git(repoOf(f), 'log', '-1', '--format=%B', landed))!.operationId).toBe(args.operationId);
    // Residue appears; the closed lane admits nothing that could sweep it.
    const stray = join(f.worktree, 'nodes', 'stray-after-unknown.md');
    writeFileSync(stray, 'residue\n');
    expect(await refusedWithoutReservation(f.service, f, setBodyArgs(f, 'sweeper', 'second draft'))).toBe('ORK_RECOVERY_REQUIRED');
    expect((await retry(f.service, f, 'setBody', args)).receipt?.state).toBe('unknown');
    await stop(f.service);
    // Restart with the residue: held, residue preserved.
    const held = await startReady(f.roots, f.gh);
    expect(receiptOf(held, f, args.operationId).state).toBe('unknown');
    await stop(held);
    expect(existsSync(stray)).toBe(true);
    rmSync(stray);
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'committed', changed: true, revision: landed });
    expect(git(repoOf(f), 'log', '--all', '--name-only', '--format=')).not.toContain('stray-after-unknown');
    await stop(service);
  }, 90_000);

  it('disk full as the finalization witness lands: metadata closes; maintenance re-establishes it; the marker recovers', async () => {
    const f = await fixture();
    f.switches.outcome = (_id, o) => {
      if (o.outcome === 'committed') f.switches.transaction.witness = { afterRename: once(enospc) };
      return o;
    };
    const args = setBodyArgs(f);
    const tried = await retry(f.service, f, 'setBody', args);
    f.switches.outcome = null;
    f.switches.transaction.witness = undefined;
    expect(tried.receipt?.state).toBe('unknown');
    expect(f.service.managed.metadata.admission.open).toBe(false);
    const landed = headOf(f);
    await stop(f.service);
    const refused = await start(f.roots, f.gh);
    expect([refused.service, refused.diagnosis.state]).toEqual([null, 'maintenance']);
    const report = inspectManagedState({ ...f.roots });
    expect(report.classification).toBe('witness-leads');
    reenrollValidated({ ...f.roots }, report.database!);
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'committed', revision: landed });
    await stop(service);
  }, 90_000);

  it('an audit write that fails fails its whole finalization: unknown, then recovered with exactly one audit', async () => {
    const f = await fixture();
    f.switches.finalize.beforeAudit = once(() => new Error('fixture: the audit insert fails'));
    const args = setBodyArgs(f);
    const tried = await retry(f.service, f, 'setBody', args);
    f.switches.finalize.beforeAudit = undefined;
    expect(tried.receipt?.state).toBe('unknown');
    const landed = headOf(f);
    expect(await refusedWithoutReservation(f.service, f, setBodyArgs(f, 'blocked', 'second draft'))).toBe('ORK_RECOVERY_REQUIRED');
    await stop(f.service);
    const unknown = observe(f, args.operationId);
    expect(unknown.audits.filter((a) => a.outcome === 'succeeded')).toEqual([]);
    const service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, args.operationId)).toMatchObject({ state: 'committed', revision: landed });
    await stop(service);
    const after = observe(f, args.operationId);
    expect(after.audits.filter((a) => a.outcome === 'succeeded')).toHaveLength(1);
    traces.push({ scenario: 'audit-failure', unknown, after });
  }, 90_000);
});

// ── witness mismatch, restore and tombstones ──────────────────────────

/** A consistent single-file copy of the (stopped) service database, and its logical digest. */
function backup(f: Fixture, name: string): { path: string; digest: string } {
  const path = join(resolve(f.roots.home, '..'), name);
  const db = new Database(dbPath(f.roots), { readonly: true });
  try {
    db.run(`vacuum into '${path}'`);
  } finally {
    db.close();
  }
  const copy = new Database(path, { readonly: true });
  try {
    return { path, digest: protectedStateDigest(copy, 'service') };
  } finally {
    copy.close();
  }
}

describe.skipIf(!READY)('witness mismatch closes admission before any repair; a restore never authorizes a fresh ID', () => {
  it('an older metadata copy is refused untouched; verified restore holds older-generation outcomes unknown', async () => {
    const f = await fixture();
    // P: crossed the committing transition, then the service died. Back up that state.
    const p = setBodyArgs(f);
    await stop(f.service);
    expect((await crash(f, 'gate:transitioned', 'setBody', p)).signal).toBe('SIGKILL');
    const old = backup(f, 'older.db');
    // The live service carries on: P is proven interrupted, Q recovered from its marker, R committed.
    let service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, p.operationId)).toMatchObject({ state: 'rejected', errorCode: 'ORK_INTERRUPTED' });
    await stop(service);
    const q = setBodyArgs(f, 'q landed');
    expect((await crash(f, 'after-store-outcome', 'setBody', q)).signal).toBe('SIGKILL');
    service = await startReady(f.roots, f.gh);
    expect(receiptOf(service, f, q.operationId).state).toBe('committed');
    const r = createArgs(f, 'Created after the backup');
    expect((await retry(service, f, 'create', r)).receipt?.state).toBe('committed');
    await stop(service);
    const live = observe(f, p.operationId);

    // The older copy put in place: start refuses, and repairs nothing.
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath(f.roots)}${suffix}`, { force: true });
    copyFileSync(old.path, dbPath(f.roots));
    const refused = await start(f.roots, f.gh);
    expect([refused.service, refused.diagnosis.state]).toEqual([null, 'maintenance']);
    const copied = peek(f.roots, (db) => db.query('select phase from operation_journal where operation_id = ?').get(p.operationId));
    expect(copied).toEqual({ phase: 'committing' });
    // Controlled recovery cannot vouch for it by naming what was found …
    const report = inspectManagedState({ ...f.roots });
    expect(report.permits).toBe('verified-restore');
    expect(() => reenrollValidated({ ...f.roots }, report.database!)).toThrow();
    // … only a verified restore: new incarnation, fresh generations, no usable key.
    restoreVerified({ ...f.roots }, { source: old.path, expectDigest: old.digest });
    service = await startReady(f.roots, f.gh);
    // P is of an older generation now: never proven interrupted by restored history, so held unknown.
    expect(recoveredFor(service, p.operationId)).toMatchObject({ outcome: 'held', reason: expect.stringMatching(/older authority generation/) });
    expect(receiptOf(service, f, p.operationId)).toMatchObject({ state: 'unknown' });
    // The graph's branch is ahead of the restored accepted head: the store is verified and re-enrolled explicitly.
    expect(service.directory.availability(f.graphId)).toEqual({ available: false, reason: 'needs-recovery' });
    const head = headOf(f);
    const enrolled = await service.managed.reenrollGraph(f.graphId, { mode: 'verified-restore', verifiedHead: head });
    expect(enrolled.generation).not.toBe(live.generation);
    expect(service.directory.availability(f.graphId)).toEqual({ available: true });
    const writer = (await adminRequest(join(f.roots.hostState, ADMIN_SOCKET_NAME), 'keys.issue', { name: 'writer-after-restore', tier: 'read-write' })) as IssuedKey;
    const g: Fixture = { ...f, service, writer, generation: enrolled.generation };
    const count = commitCount(f);

    // Q happened after the backup: its receipt is absent, which is not proof it never ran …
    expect(() => receiptOf(service, g, q.operationId)).toThrow(/not proof/);
    // … and no retry of it, of R (also lost) or of P (held) can commit anything: the old generation is stale,
    // and P's ID belongs to its original actor and outcome.
    expect((await retry(service, g, 'setBody', q)).code).toBe('ORK_STALE_GENERATION');
    expect((await retry(service, g, 'create', r)).code).toBe('ORK_STALE_GENERATION');
    expect((await retry(service, g, 'setBody', p)).code).toBe('ORK_OPERATION_ID_REUSED');
    expect(commitCount(f)).toBe(count);
    // The stale retries reserved nothing: Q and R are still unknown, never a definite rejection under their IDs.
    expect(() => receiptOf(service, g, q.operationId)).toThrow(/not proof/);
    expect(() => receiptOf(service, g, r.operationId)).toThrow(/not proof/);
    expect(await titled(service, g, 'Created after the backup')).toBe(1);
    // The held older-generation operation does not close the new authority.
    expect((await retry(service, g, 'setBody', setBodyArgs(g, 'under the new generation', 'q landed'))).receipt).toMatchObject({ state: 'committed' });
    await stop(service);

    // Restored tombstones survive further restarts unchanged.
    const held = observe(f, p.operationId).journal;
    for (let i = 0; i < 2; i += 1) {
      const again = await startReady(f.roots, f.gh);
      expect(receiptOf(again, g, p.operationId).state).toBe('unknown');
      await stop(again);
    }
    expect(observe(f, p.operationId).journal).toEqual(held);
    traces.push({ scenario: 'older-copy-and-restore', live, refused: refused.diagnosis.reasons, report: { classification: report.classification, permits: report.permits }, held });
  }, 180_000);

  it('operation tombstones survive restart indefinitely and keep answering the same outcome', async () => {
    const f = await fixture();
    const committed = setBodyArgs(f);
    const rejected = setBodyArgs(f, 'stale', 'not the current body');
    expect((await retry(f.service, f, 'setBody', committed)).receipt?.state).toBe('committed');
    expect((await retry(f.service, f, 'setBody', rejected)).receipt?.state).toBe('rejected');
    const receipts = [receiptOf(f.service, f, committed.operationId), receiptOf(f.service, f, rejected.operationId)];
    await stop(f.service);
    const rows = peek(f.roots, (db) => db.query('select * from operation_journal order by operation_id').all());
    for (let i = 0; i < 3; i += 1) {
      const service = await startReady(f.roots, f.gh);
      expect((await retry(service, f, 'setBody', committed)).receipt).toEqual(receipts[0]);
      expect((await retry(service, f, 'setBody', rejected)).receipt).toEqual(receipts[1]);
      expect((await retry(service, f, 'setBody', { ...committed, body: 'changed payload' })).code).toBe('ORK_OPERATION_ID_REUSED');
      await stop(service);
    }
    expect(peek(f.roots, (db) => db.query('select * from operation_journal order by operation_id').all())).toEqual(rows);
  }, 90_000);

  it('no source path deletes or rewrites an operation tombstone', () => {
    const roots = [resolve(__dirname, '../src'), resolve(__dirname, '../../core/src')];
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith('.ts')) files.push(path);
      }
    };
    roots.forEach(walk);
    const offending = files.filter((file) => /delete\s+from\s+operation_journal|drop\s+table\s+operation_journal|set\s+operation_id\s*=/i.test(readFileSync(file, 'utf8')));
    expect(offending).toEqual([]);
  });
});

