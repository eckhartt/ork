import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DraftSaver,
  ORK_DEVICE_STATE_WRITE_FAILED,
  ORK_DRAFT_NO_BASE,
  draftKeyString,
  makeBase,
  openClientPersistence,
  openDraftStore,
  type DraftKey,
  type DraftRecord,
  type DurableFaults,
} from '../src/clientPersistence.js';
import { bodyVersion, canonicalBody, requestDigest } from '../src/remote.js';
import { FakeService, GEN, GEN_2, GRAPH, GRAPH_2, NODE, OTHER_SERVICE, SERVICE } from './draftFixture.js';

/**
 * Durable body drafts (`01M44WRFQP`): the record, its compare-and-swap, the
 * reusable saver and reconnect reconciliation, against the real file-backed
 * ClientPersistence in disposable directories. The service is scripted
 * (`draftFixture.ts`) with RemoteClient's own error classifications; the API
 * package repeats the saver against the real HTTP ingress, and the CLI suite
 * drives it as separate processes.
 */

const KEY: DraftKey = { serviceId: SERVICE, graphId: GRAPH, nodeId: NODE };

let box: string;
let root: string;

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-drafts-'));
  root = join(box, 'device');
});
afterEach(() => rmSync(box, { recursive: true, force: true }));

const storeAt = (faults: DurableFaults = {}) => openDraftStore(openClientPersistence(root, { faults }));

let ids = 0;
function saverFor(service: FakeService, key: DraftKey = KEY, faults: DurableFaults = {}): DraftSaver {
  return new DraftSaver({
    store: storeAt(faults),
    transport: service,
    key,
    newOperationId: () => `op-draft-${String(++ids).padStart(12, '0')}`,
  });
}

/** A saver whose base is the service's current body. */
async function opened(service: FakeService, key: DraftKey = KEY): Promise<DraftSaver> {
  const saver = saverFor(service, key);
  const current = await service.body(key.graphId, key.nodeId);
  saver.recordBase(makeBase(current.generation!, current.result.body, current.result.bodyVersion));
  return saver;
}

/** Read the record from disk through a brand-new store, as another process would. */
function onDisk(key: DraftKey = KEY): { revision: number; record: DraftRecord } {
  const read = storeAt().read(key);
  if (read.state !== 'ok') throw new Error(`no readable draft on disk: ${JSON.stringify(read)}`);
  return read;
}

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
};

describe('the draft record', () => {
  it('holds identity, base, exact pending text, revisions, recoveries and the in-flight send — recorded before the request leaves', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    const typed = 'my edit  \r\nwith a CRLF and trailing spaces   \n\n';
    const saved = saver.edit(typed, saver.view().revision);
    expect(saved.outcome).toBe('saved');

    let atSend: { revision: number; record: DraftRecord } | null = null;
    service.onWrite = () => {
      // As the request arrives, a fresh reader of the disk already sees the whole intent.
      atSend = onDisk();
    };
    const outcome = await saver.submit();
    expect(outcome.outcome).toBe('accepted');

    const seen = atSend!.record;
    expect(seen).toMatchObject({ schema: 1, serviceId: SERVICE, graphId: GRAPH, nodeId: NODE, localRevision: 1, acceptedLocalRevision: 0 });
    expect(seen.base).toEqual({ generation: GEN, body: 'server text', bodyVersion: bodyVersion('server text') });
    expect(seen.pending).toMatchObject({ text: typed, localRevision: 1 });
    const sent = service.sent[0]!;
    expect(seen.inFlight).toMatchObject({
      operationId: sent.operationId,
      text: typed,
      localRevision: 1,
      base: { generation: GEN, bodyVersion: bodyVersion('server text') },
      state: 'sending',
      args: sent.args,
    });
    expect(seen.inFlight!.digest).toBe(requestDigest(GRAPH, 'setBody', sent.args));
    expect(sent.args).toEqual({ operationId: sent.operationId, expectGeneration: GEN, nodeId: NODE, body: typed, expectBodyVersion: bodyVersion('server text') });
    expect(atSend!.revision).toBeGreaterThan(saved.view.revision);

    // Settled: the base is the accepted canonical text, nothing pending.
    const after = onDisk().record;
    expect(after.base.body).toBe(canonicalBody(typed));
    expect(after.pending).toBeNull();
    expect(after.inFlight).toBeNull();
    expect(after.acceptedLocalRevision).toBe(1);
    expect(saver.view().status).toBe('accepted');
  });

  it('sends nothing when the intent cannot be made durable', async () => {
    const service = new FakeService();
    await opened(service);
    const ok = saverFor(service);
    ok.edit('typed', ok.view().revision);
    const failing = saverFor(service, KEY, {
      beforeRename: () => {
        throw new Error('EIO: rename refused by fixture');
      },
    });
    await expect(failing.submit()).rejects.toMatchObject({ code: ORK_DEVICE_STATE_WRITE_FAILED });
    expect(service.sent).toEqual([]);
    expect(onDisk().record.inFlight).toBeNull();
    expect(onDisk().record.pending?.text).toBe('typed');
  });

  it('refuses a draft with no recorded base', async () => {
    const saver = saverFor(new FakeService());
    expect(codeOf(() => saver.edit('text', 0))).toBe(ORK_DRAFT_NO_BASE);
    await expect(saver.submit()).rejects.toMatchObject({ code: ORK_DRAFT_NO_BASE });
    expect(storeAt().read(KEY).state).toBe('absent');
  });
});

describe('two writers', () => {
  it('compare-and-swap the persistence revision; the stale writer becomes a retained recovery copy', async () => {
    const service = new FakeService();
    await opened(service);
    // Two windows, two independent stores on the same device directory.
    const one = saverFor(service);
    const two = saverFor(service);
    const seenByBoth = one.view().revision;
    expect(two.view().revision).toBe(seenByBoth);

    const first = one.edit('window one text', seenByBoth);
    expect(first.outcome).toBe('saved');
    const second = two.edit('window two text', seenByBoth);
    expect(second.outcome).toBe('stale');
    if (second.outcome !== 'stale') throw new Error('unreachable');

    const { record, revision } = onDisk();
    expect(record.pending?.text).toBe('window one text');
    expect(record.recoveries).toHaveLength(1);
    expect(record.recoveries[0]).toMatchObject({ id: second.recoveryId, text: 'window two text', reason: 'stale-writer', displacedBy: { persistenceRevision: first.view.revision } });

    // Reloaded, the second writer saves normally on top of the current text.
    const reloaded = two.edit('window two, after reload', revision);
    expect(reloaded.outcome).toBe('saved');
    expect(onDisk().record.pending?.text).toBe('window two, after reload');
    expect(onDisk().record.recoveries).toHaveLength(1);
  });

  it('serialize across separate processes: every save lands or is retained, none is lost', async () => {
    const service = new FakeService();
    await opened(service);
    const start = onDisk().revision;
    const run = (text: string) =>
      new Promise<Record<string, unknown>>((done, fail) => {
        const child = spawn(process.execPath, [join(import.meta.dirname, 'draftChild.ts'), root, 'save', text, String(start)], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => {
          out += String(d);
          if (out.includes('\n')) {
            child.kill('SIGKILL');
            done(JSON.parse(out.split('\n')[0]!));
          }
        });
        child.stderr.on('data', (d) => (err += String(d)));
        child.on('exit', (code) => (out.includes('\n') ? undefined : fail(new Error(`child exited ${code}: ${err}`))));
      });
    const results = await Promise.all(['alpha', 'beta', 'gamma', 'delta'].map(run));
    expect(results.filter((r) => r.outcome === 'saved')).toHaveLength(1);
    const { record } = onDisk();
    const kept = [record.pending!.text, ...record.recoveries.map((r) => r.text)].sort();
    expect(kept).toEqual(['alpha', 'beta', 'delta', 'gamma']);
  });

  it('keep identical node IDs in different graphs and services apart', async () => {
    const a = new FakeService(SERVICE, GRAPH);
    const b = new FakeService(SERVICE, GRAPH_2);
    const c = new FakeService(OTHER_SERVICE, GRAPH);
    const keyB = { ...KEY, graphId: GRAPH_2 };
    const keyC = { ...KEY, serviceId: OTHER_SERVICE };
    const sa = await opened(a);
    const sb = await opened(b, keyB);
    const sc = await opened(c, keyC);
    sa.edit('graph one text', sa.view().revision);
    sb.edit('graph two text', sb.view().revision);
    sc.edit('other service text', sc.view().revision);

    expect(onDisk(KEY).record.pending?.text).toBe('graph one text');
    expect(onDisk(keyB).record.pending?.text).toBe('graph two text');
    expect(onDisk(keyC).record.pending?.text).toBe('other service text');
    expect(new Set([draftKeyString(KEY), draftKeyString(keyB), draftKeyString(keyC)]).size).toBe(3);

    // A saver bound to one service refuses to carry another service's draft.
    expect(() => new DraftSaver({ store: storeAt(), transport: c, key: KEY })).toThrow(/belongs to service/);

    // Each sends only to its own graph, and one graph's ACK settles only its own draft.
    await sb.submit();
    expect(b.sent).toHaveLength(1);
    expect(a.sent).toHaveLength(0);
    expect(b.body_).toBe('graph two text');
    expect(a.body_).toBe('server text');
    expect(onDisk(KEY).record.pending?.text).toBe('graph one text');
    expect(onDisk(keyC).record.pending?.text).toBe('other service text');

    // A record filed under one key that names another draft is refused, not read.
    const list = storeAt().list();
    expect(list.drafts).toHaveLength(3);
    expect(storeAt().list({ graphId: GRAPH_2 }).drafts.map((d) => d.record.graphId)).toEqual([GRAPH_2]);
  });
});

describe('durability failures never report saved', () => {
  const failures: Array<[string, DurableFaults]> = [
    ['a failed fsync', { fsync: () => { throw new Error('EIO: fsync failed (fixture)'); } }],
    ['a failed rename', { beforeRename: () => { throw new Error('EXDEV: rename failed (fixture)'); } }],
    ['a short write that stops', { write: () => 0 }],
  ];
  for (const [what, faults] of failures) {
    it(`${what} throws and leaves the previous record exactly as it was`, async () => {
      const service = new FakeService();
      const saver = await opened(service);
      saver.edit('before', saver.view().revision);
      const before = readFileSync(join(root, 'records', 'draft', readdirSync(join(root, 'records', 'draft'))[0]!), 'utf8');
      const broken = saverFor(service, KEY, faults);
      expect(codeOf(() => broken.edit('after', broken.view().revision))).toBe(ORK_DEVICE_STATE_WRITE_FAILED);
      const after = readFileSync(join(root, 'records', 'draft', readdirSync(join(root, 'records', 'draft')).find((n) => n.endsWith('.json') && !n.startsWith('.'))!), 'utf8');
      expect(after).toBe(before);
      expect(onDisk().record.pending?.text).toBe('before');
      // No temp file is left behind to be mistaken for a document.
      expect(readdirSync(join(root, 'records', 'draft')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    });
  }

  it('a failed directory fsync after the rename is still reported as not saved', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    const broken = saverFor(service, KEY, { fsyncDir: () => { throw new Error('EIO: directory fsync failed (fixture)'); } });
    expect(codeOf(() => broken.edit('maybe', saver.view().revision))).toBe(ORK_DEVICE_STATE_WRITE_FAILED);
  });
});

describe('acknowledgements', () => {
  it('a late ACK acknowledges only the sent local revision; newer typing stays pending', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('revision one', saver.view().revision);
    service.mode = 'hang';
    const inFlight = saver.submit();
    await new Promise((r) => setTimeout(r, 10));
    expect(saver.view().status).toBe('pending');
    // Typing continues while the save is out.
    const typing = saver.edit('revision two', saver.view().revision);
    expect(typing.outcome).toBe('saved');
    service.mode = 'online';
    service.release();
    const acked = await inFlight;
    expect(acked).toMatchObject({ outcome: 'accepted', newerPending: true });

    const { record } = onDisk();
    expect(record.acceptedLocalRevision).toBe(1);
    expect(record.pending).toMatchObject({ text: 'revision two', localRevision: 2 });
    // The base advanced to the acknowledged text, its direct predecessor.
    expect(record.base).toEqual({ generation: GEN, body: 'revision one', bodyVersion: bodyVersion('revision one') });
    expect(saver.view().status).toBe('local');

    // The next save names the acknowledged version, so an intervening server edit would still be caught.
    const next = await saver.submit();
    expect(next.outcome).toBe('accepted');
    expect(service.sent[1]!.args.expectBodyVersion).toBe(bodyVersion('revision one'));
    expect(service.body_).toBe('revision two');
    expect(onDisk().record).toMatchObject({ pending: null, acceptedLocalRevision: 2 });
  });

  it('an ACK for an operation the draft no longer waits on changes nothing', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('sent text', saver.view().revision);
    service.mode = 'lose-reply';
    const lost = await saver.submit();
    expect(lost.outcome).toBe('unknown');
    const operationId = service.sent[0]!.operationId;
    // Explicitly reconciled away while the service is unreachable for receipts...
    service.mode = 'online';
    service.receipts.delete(operationId);
    service.serverEdit('someone else');
    await saver.rebase();
    const before = onDisk();
    // ...then a late receipt for the old operation arrives: ignored.
    const late = (saver as unknown as { accepted(id: string, r: unknown): { outcome: string; view: { revision: number } } }).accepted(operationId, {
      operationId, graphId: GRAPH, generation: GEN, state: 'committed', changed: true, affectedIds: [NODE], revision: '9',
    });
    expect(late.view.revision).toBe(before.revision);
    expect(onDisk().record).toEqual(before.record);
    expect(before.record.recoveries.map((r) => r.reason)).toEqual(['unresolved-send']);
    expect(before.record.recoveries[0]).toMatchObject({ text: 'sent text', displacedBy: { operationId } });
  });
});

describe('reconnect', () => {
  it('resolves the original receipt first: a lost reply that committed is accepted without resending', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('landed', saver.view().revision);
    service.mode = 'lose-reply';
    expect((await saver.submit()).outcome).toBe('unknown');
    expect(saver.view().status).toBe('unknown');
    service.mode = 'online';
    const outcome = await saver.reconcile();
    expect(outcome.outcome).toBe('local');
    expect(service.sent).toHaveLength(1);
    expect(onDisk().record).toMatchObject({ pending: null, inFlight: null, acceptedLocalRevision: 1, base: { body: 'landed' } });
  });

  it('a missing receipt on the same generation retries the identical request under the same ID', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('retry me', saver.view().revision);
    // Recorded, then the process "died" before anything reached the service.
    service.mode = 'hang';
    void saver.submit();
    await new Promise((r) => setTimeout(r, 10));
    const recorded = onDisk().record.inFlight!;
    const fresh = new FakeService();
    fresh.sent = [];
    const restarted = saverFor(fresh);
    const outcome = await restarted.reconcile();
    expect(outcome.outcome).toBe('accepted');
    expect(fresh.sent).toHaveLength(1);
    expect(fresh.sent[0]!.operationId).toBe(recorded.operationId);
    expect(fresh.sent[0]!.args).toEqual(recorded.args);
  });

  it('a missing receipt under a changed generation holds the draft and sends nothing', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('held text', saver.view().revision);
    service.mode = 'lose-reply';
    await saver.submit();
    service.mode = 'online';
    service.receipts.clear();
    service.generation = GEN_2;
    const outcome = await saver.reconcile();
    expect(outcome).toMatchObject({ outcome: 'held', hold: { reason: 'generation-changed' } });
    expect(service.sent).toHaveLength(1);
    const { record } = onDisk();
    expect(record.pending?.text).toBe('held text');
    expect(record.inFlight).toMatchObject({ state: 'unknown' });
  });

  it('a receipt still pending or unknown stays unknown', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('in doubt', saver.view().revision);
    service.mode = 'lose-reply';
    await saver.submit();
    const operationId = service.sent[0]!.operationId;
    service.mode = 'online';
    service.receipts.set(operationId, { operationId, graphId: GRAPH, generation: GEN, state: 'unknown', affectedIds: [] });
    const outcome = await saver.reconcile();
    expect(outcome).toMatchObject({ outcome: 'unknown', operationId });
    expect(service.sent).toHaveLength(1);
  });

  it('a changed generation preserves the text and requires reconciliation; it is never restamped', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('offline work', saver.view().revision);
    service.generation = GEN_2;
    const outcome = await saver.reconcile();
    expect(outcome).toMatchObject({ outcome: 'held', hold: { reason: 'generation-changed', current: { generation: GEN_2 } } });
    expect(service.sent).toEqual([]);
    const { record } = onDisk();
    expect(record.base.generation).toBe(GEN);
    expect(record.pending?.text).toBe('offline work');
    expect(record.recoveries).toMatchObject([{ reason: 'generation-changed', text: 'offline work' }]);
    // Reconnecting again does not pile up copies or send.
    await saver.reconcile();
    expect(onDisk().record.recoveries).toHaveLength(1);
    // Explicit reconciliation moves it onto the new generation; then it sends.
    await saver.rebase();
    expect(onDisk().record.base.generation).toBe(GEN_2);
    expect((await saver.submit()).outcome).toBe('accepted');
    expect(service.sent[0]!.args.expectGeneration).toBe(GEN_2);
  });

  it('a moved base is a conflict; the current server body is shown beside the text, never over it', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('my offline text', saver.view().revision);
    service.serverEdit('their newer text');
    const outcome = await saver.reconcile();
    expect(outcome).toMatchObject({ outcome: 'conflict', hold: { reason: 'base-changed', current: { body: 'their newer text' } } });
    expect(service.sent).toEqual([]);
    expect(onDisk().record.pending?.text).toBe('my offline text');
  });

  const holds: Array<[string, (s: FakeService) => void, string]> = [
    ['a frozen target', (s) => (s.frozen = true), 'frozen'],
    ['a missing target', (s) => (s.missing = true), 'missing'],
    ['a suspended graph', (s) => (s.refuseWith = { code: 'ORK_GRAPH_SUSPENDED', outcome: 'refused' }), 'suspended'],
    ['revoked access', (s) => (s.refuseWith = { code: 'ORK_UNAUTHENTICATED', outcome: 'refused' }), 'access'],
  ];
  for (const [what, arrange, reason] of holds) {
    it(`${what} preserves the text and holds the draft`, async () => {
      const service = new FakeService();
      const saver = await opened(service);
      saver.edit('precious', saver.view().revision);
      arrange(service);
      const outcome = await saver.reconcile();
      expect(outcome).toMatchObject({ hold: { reason } });
      expect(onDisk().record.pending?.text).toBe('precious');
      expect(onDisk().record.inFlight).toBeNull();
      expect(service.body_).toBe('server text');
    });
  }

  it('restored access lifts an access hold and the same-generation draft sends', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('after re-auth', saver.view().revision);
    service.refuseWith = { code: 'ORK_UNAUTHENTICATED', outcome: 'refused' };
    await saver.reconcile();
    service.refuseWith = null;
    const outcome = await saver.reconcile();
    expect(outcome.outcome).toBe('accepted');
    expect(service.body_).toBe('after re-auth');
  });

  it('offline: nothing is sent, the draft stays local and nothing becomes unknown', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('on the train', saver.view().revision);
    service.mode = 'offline';
    expect(await saver.submit()).toMatchObject({ outcome: 'local', reason: 'offline' });
    expect(await saver.reconcile()).toMatchObject({ outcome: 'local', reason: 'offline' });
    expect(onDisk().record).toMatchObject({ inFlight: null, hold: null, pending: { text: 'on the train' } });
    expect(saver.view().status).toBe('local');
  });
});

describe('conflicts and recovery copies', () => {
  it('repeated conflicts retain several copies; Copy keeps them and Discard removes exactly one', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('mine, first try', saver.view().revision);
    service.serverEdit('theirs, one');
    const first = await saver.submit();
    expect(first).toMatchObject({ outcome: 'conflict', hold: { reason: 'conflict', current: { body: 'theirs, one' } } });

    await saver.rebase();
    service.serverEdit('theirs, two');
    const second = await saver.submit();
    expect(second.outcome).toBe('conflict');

    const { record } = onDisk();
    expect(record.pending?.text).toBe('mine, first try');
    const conflicts = record.recoveries.filter((r) => r.reason === 'conflict');
    expect(conflicts).toHaveLength(2);
    expect(conflicts.map((c) => c.displacedBy.bodyVersion)).toEqual([bodyVersion('theirs, one'), bodyVersion('theirs, two')]);

    const id = conflicts[0]!.id;
    expect(saver.copyRecovery(id)).toBe('mine, first try');
    expect(onDisk().record.recoveries).toHaveLength(2);
    saver.discardRecovery(id);
    expect(onDisk().record.recoveries.map((r) => r.id)).toEqual([conflicts[1]!.id]);
    expect(codeOf(() => saver.discardRecovery(id))).toBe('ORK_DRAFT_NOT_FOUND');
  });

  it('rebase with replacement text keeps the replaced text as recovery', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('draft A', saver.view().revision);
    service.serverEdit('server B');
    await saver.reconcile();
    await saver.rebase('merged A+B');
    const { record } = onDisk();
    expect(record.hold).toBeNull();
    expect(record.pending?.text).toBe('merged A+B');
    expect(record.recoveries.map((r) => [r.reason, r.text])).toEqual([
      ['base-changed', 'draft A'],
      ['replaced', 'draft A'],
    ]);
    expect((await saver.submit()).outcome).toBe('accepted');
    expect(service.body_).toBe('merged A+B');
  });
});

describe('process restart', () => {
  const child = (args: string[], until: (line: Record<string, unknown>) => boolean) =>
    new Promise<Record<string, unknown>>((done, fail) => {
      const proc = spawn(process.execPath, [join(import.meta.dirname, 'draftChild.ts'), root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      proc.stdout.on('data', (d) => {
        out += String(d);
        for (const line of out.split('\n').slice(0, -1)) {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (until(parsed)) {
            proc.kill('SIGKILL');
            proc.on('exit', (_code, signal) => done({ ...parsed, signal }));
            return;
          }
        }
      });
      proc.stderr.on('data', (d) => (err += String(d)));
      proc.on('exit', (code, signal) => {
        if (signal !== 'SIGKILL') fail(new Error(`child exited ${code}: ${err}`));
      });
    });

  it('SIGKILL after an acknowledged local save: the pending text and recovery copies survive', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('first', saver.view().revision);
    saver.edit('stale window', 0); // retained as recovery
    const revision = onDisk().revision;
    const said = await child(['save', 'typed in the killed process', String(revision)], (l) => l.outcome !== undefined);
    expect(said).toMatchObject({ outcome: 'saved', status: 'local', signal: 'SIGKILL' });

    const { record } = onDisk();
    expect(record.pending?.text).toBe('typed in the killed process');
    expect(record.recoveries.map((r) => r.text)).toEqual(['stale window']);
    expect(record.localRevision).toBe(2);
  });

  it('SIGKILL while a save is on the wire: restart finds the intent and settles it by its original receipt', async () => {
    const service = new FakeService();
    const saver = await opened(service);
    saver.edit('sent before the crash', saver.view().revision);
    const said = await child(['submit-hang'], (l) => typeof l.sending === 'string');
    const { record } = onDisk();
    expect(record.inFlight).toMatchObject({ operationId: said.sending, state: 'sending', text: 'sent before the crash' });

    // The service did commit it; the restarted client learns that from the receipt, and resends nothing.
    service.receipts.set(said.sending as string, {
      operationId: said.sending as string, graphId: GRAPH, generation: GEN, state: 'committed', changed: true, affectedIds: [NODE], revision: '2',
    });
    service.body_ = 'sent before the crash';
    const restarted = saverFor(service);
    expect(restarted.view().status).toBe('pending');
    const outcome = await restarted.reconcile();
    expect(outcome.outcome).toBe('local');
    expect(service.sent).toEqual([]);
    expect(onDisk().record).toMatchObject({ inFlight: null, pending: null, acceptedLocalRevision: 1 });
  });
});
