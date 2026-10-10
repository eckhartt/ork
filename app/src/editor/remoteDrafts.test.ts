import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PREFERENCES } from '@ork/core/types';
/*
 * The approved DraftSaver and its transitions, from their own built modules
 * rather than the `@ork/core/client-persistence` entry: that entry also
 * re-exports the file store, whose advisory lock binds `flock` through
 * `bun:ffi`, and the app suite runs on Node. The saver and the transitions
 * import neither (the store contract is a type), so the same code runs here
 * over an in-memory store with the same compare-and-swap contract.
 */
import { DraftSaver } from '../../../packages/core/dist/clientPersistence/draftSaver.js';
import { makeBase, type DraftKey, type DraftRecord } from '../../../packages/core/dist/clientPersistence/drafts.js';
import type { DraftPersistence } from '../../../packages/core/dist/clientPersistence/draftStore.js';
import { FakeService, GEN, GEN_2 } from './fakeDraftService.js';
import { setCurrentRepo } from '../launch/repoScope.js';
import type { RemoteDraftPort } from '../remote/drafts.js';
import { remoteKey } from '../remote/keys.js';
import { DirectWindow } from '../data/directWindow.js';
import { RemoteGraphBridge } from '../remote/bridge.js';
import { CONN, EPOCH, FakeNative, ManualTimers, rev, settle } from '../remote/fakeNative.js';
import { PUBLICATION_POLL_MS, RemotePlane } from '../remote/plane.js';
import {
  discardDraft,
  discardRecovery,
  draftSeed,
  draftStatus,
  draftText,
  flushAllDrafts,
  flushDraft,
  forgetDrafts,
  holdDraft,
  loadRemoteDrafts,
  noteEdit,
  observeBody,
  rebaseRemoteDraft,
  reconcileRemoteDraft,
  reconcileRemoteScope,
  recoveriesOf,
  setRemoteDraftPort,
  unsavedIn,
} from './drafts.js';

/**
 * The editor's draft store on a migrated graph (`01M44WRMWZ`), driven
 * through the approved `DraftSaver` (`01M44WRFQP`) exactly as the native
 * bridge drives it — each step a fresh saver over the durable records — with
 * core's own scripted service standing in for the network.
 *
 * What must hold: text is durable on this device before it is sent and is
 * never shown saved before that; an acknowledgement settles only the text it
 * was sent with; an uncertain save is settled by its receipt and never resent
 * under a new ID; a conflict, a changed generation or lost access keeps the
 * text; a restart (the window's memory gone) brings everything back from the
 * record.
 */

const SERVICE = 'svc_draft_fixture_01';
let n = 0;
const nextGraph = () => `01K00000000000000000000${String((n += 1)).padStart(3, '0')}`;
const NODE = '01K0000000000000000000000N';

/** ClientPersistence's draft contract, in memory: CAS on a persistence revision. */
class MemoryDrafts implements DraftPersistence {
  readonly records = new Map<string, { revision: number; record: DraftRecord }>();
  private k = (key: DraftKey) => `${key.serviceId}\n${key.graphId}\n${key.nodeId}`;
  read(key: DraftKey) {
    const got = this.records.get(this.k(key));
    return got === undefined ? ({ state: 'absent', revision: 0 } as const) : ({ state: 'ok', revision: got.revision, record: structuredClone(got.record) } as const);
  }
  update<R>(key: DraftKey, step: (current: DraftRecord | null, revision: number) => { next: DraftRecord | null; result: R }) {
    const current = this.read(key);
    const record = current.state === 'ok' ? current.record : null;
    const { next, result } = step(record, current.revision);
    if (next === null) return { revision: current.revision, record, result, wrote: false };
    const revision = current.revision + 1;
    this.records.set(this.k(key), { revision, record: structuredClone(next) });
    return { revision, record: next, result, wrote: true };
  }
}

interface World {
  scope: string;
  service: FakeService;
  store: MemoryDrafts;
  shown: { generation: string };
  saverFor(nodeId: string): DraftSaver;
}

function world(): World {
  const graphId = nextGraph();
  const service = new FakeService(SERVICE, graphId);
  const store = new MemoryDrafts();
  const scope = remoteKey({ serviceId: SERVICE, graphId });
  const shown = { generation: GEN };
  const saverFor = (nodeId: string) => new DraftSaver({ store, transport: service, key: { serviceId: SERVICE, graphId, nodeId } });
  const mine = (s: string) => {
    if (s !== scope) throw Object.assign(new Error('another graph'), { code: 'ORK_NOT_FOUND' });
  };
  const port: RemoteDraftPort = {
    generationOf: (s) => (s === scope ? shown.generation : null),
    view: async (s, id) => (mine(s), saverFor(id).view()) as never,
    recordBase: async (s, id, base) => (mine(s), saverFor(id).recordBase(makeBase(base.generation, base.body, base.bodyVersion))) as never,
    edit: async (s, id, text, revision) => (mine(s), saverFor(id).edit(text, revision)) as never,
    submit: async (s, id) => (mine(s), saverFor(id).submit()) as never,
    reconcile: async (s, id) => (mine(s), saverFor(id).reconcile()) as never,
    rebase: async (s, id, text) => (mine(s), saverFor(id).rebase(text)) as never,
    discardRecovery: async (s, id, recoveryId) => (mine(s), saverFor(id).discardRecovery(recoveryId)) as never,
    list: async (s) => {
      mine(s);
      return [...store.records.values()].map(({ revision, record }) => ({ revision, record: structuredClone(record) })) as never;
    },
  };
  setRemoteDraftPort(port);
  setCurrentRepo(scope);
  return { scope, service, store, shown, saverFor };
}

const record = (w: World) => w.store.records.get(`${SERVICE}\n${w.service.graphId}\n${NODE}`)?.record ?? null;

/** What the stream showed the editor before the first keystroke. */
function shownBody(w: World): void {
  observeBody(NODE, w.service.body_, w.service.version());
}

function type(text: string): void {
  noteEdit(NODE, () => text);
}

afterEach(() => {
  setRemoteDraftPort(null);
  setCurrentRepo(null);
});

describe('a save on a migrated graph', () => {
  it('is durable on this device first, then accepted — two facts, in that order', async () => {
    const w = world();
    shownBody(w);
    type('my text');
    expect(draftStatus(NODE).state).toBe('dirty'); // memory only: not saved anywhere yet
    w.service.mode = 'hang';
    await flushDraft(NODE);
    // Durable before the send answers, and said so.
    expect(record(w)?.pending?.text ?? record(w)?.inFlight?.text).toBe('my text');
    expect(['local', 'saving']).toContain(draftStatus(NODE).state);
    w.service.release();
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('accepted'));
    expect(w.service.body_).toBe('my text');
    expect(draftStatus(NODE).detail).toBe('accepted by the service');
  });

  it('offline: saved on this device, not accepted, and it survives the window forgetting it', async () => {
    const w = world();
    shownBody(w);
    type('written offline');
    w.service.mode = 'offline';
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).detail).toMatch(/could not be reached/));
    expect(draftStatus(NODE).state).toBe('local');
    expect(unsavedIn(w.scope)).toBeNull(); // durable on this device: closing does not lose it
    // A restart: the window's memory is gone; the record is not.
    forgetDrafts(w.scope);
    expect(draftText(NODE)).toBeNull();
    await loadRemoteDrafts(w.scope);
    expect(draftText(NODE)).toBe('written offline');
    expect(draftSeed(NODE, w.service.body_)).toBe('written offline');
    expect(draftStatus(NODE).state).toBe('local');
    // Back online: reconcile sends it, against the base it was written on.
    w.service.mode = 'online';
    await reconcileRemoteDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('accepted'));
    expect(w.service.body_).toBe('written offline');
  });

  it('memory-only typing counts as unsaved; a failed durable save says it is not saved', async () => {
    const w = world();
    shownBody(w);
    type('not yet durable');
    expect(unsavedIn(w.scope)).toMatch(/not yet saved on this device/);
    setRemoteDraftPort({
      ...(null as unknown as RemoteDraftPort),
      generationOf: () => GEN,
      recordBase: async () => {
        throw Object.assign(new Error('disk full'), { code: 'ORK_DEVICE_STATE_WRITE' });
      },
    } as RemoteDraftPort);
    await flushDraft(NODE);
    expect(draftStatus(NODE).state).toBe('error');
    expect(draftStatus(NODE).error).toMatch(/not saved on this device \(disk full\)/);
    expect(draftText(NODE)).toBe('not yet durable');
    expect(unsavedIn(w.scope)).toMatch(/not saved on this device/);
  });
  it('a settled draft follows the body the stream shows: typing on a newer body is not a conflict', async () => {
    const w = world();
    shownBody(w);
    type('v1');
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('accepted'));
    // Someone else edits; the stream shows it and the editor adopts it.
    w.service.serverEdit('v2 from elsewhere');
    observeBody(NODE, w.service.body_, w.service.version());
    type('v3 on top of v2');
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('accepted'));
    expect(w.service.body_).toBe('v3 on top of v2');
    expect(w.service.sent).toHaveLength(2); // no conflict, no retry
  });
});

describe('uncertain saves and late acknowledgements', () => {
  it.each(['pending', 'unknown'] as const)('a stream freshness recovery preserves a durable %s draft and reconciles without resending it', async (kind) => {
    const w = world();
    const graphId = w.service.graphId;
    let revision = rev(1);
    const native = new FakeNative((r) => {
      if (r.op === 'profiles') return { profiles: [{ profileId: 'fixture', serviceId: SERVICE }] };
      return { graphId, generation: GEN, revision, result: r.name === 'info' ? { config: { types: {}, edgeTypes: [] } } : { acceptedRevision: revision } };
    });
    const timers = new ManualTimers();
    const plane = new RemotePlane(native, new RemoteGraphBridge((r) => native.request(r)), { timers, onRecovery: () => {} });
    const window = new DirectWindow({
      plane,
      readStateStrict: async () => ({ open: [], selected: null, preferences: { ...DEFAULT_PREFERENCES }, globalSeedCompleted: false }),
      readView: async () => {}, saveOpenList: () => {},
      loadDrafts: loadRemoteDrafts, reconcileDrafts: reconcileRemoteScope, onSelected: setCurrentRepo,
    });
    const deliver = (id: number) => {
      const identity = { serviceId: SERVICE, epoch: EPOCH, connectionId: CONN };
      native.frame(id, { type: 'hello', ...identity });
      native.frame(id, {
        type: 'snapshot', ...identity, subscriptionId: native.subscriptions(id)[0]![0],
        graphId, generation: GEN, sequence: w.service.revision, revision,
        snapshot: { nodes: [], problems: [] },
      });
    };
    try {
      await plane.start();
      await window.restore();
      await window.openKey(w.scope);
      await settle();
      deliver(native.opened[0]!.stream);
      shownBody(w);
      type('saved locally before recovery');
      w.service.mode = kind === 'pending' ? 'offline' : 'lose-reply';
      await flushDraft(NODE);
      await vi.waitFor(() => expect(draftStatus(NODE).state).toBe(kind === 'pending' ? 'local' : 'unknown'));
      const operationId = record(w)!.inFlight?.operationId;
      expect(record(w)!.pending?.text ?? record(w)!.inFlight?.text).toBe('saved locally before recovery');
      if (kind === 'pending') w.service.serverEdit('edited elsewhere');
      revision = rev(2); // the corresponding external event never reached this window
      timers.runDelay(PUBLICATION_POLL_MS);
      await settle();
      expect(plane.entry(w.scope)!.availability).toBe('stale');
      expect(draftText(NODE)).toBe('saved locally before recovery');
      w.service.mode = 'online';
      timers.runDelay(250);
      await settle();
      deliver(native.opened.at(-1)!.stream);
      await vi.waitFor(() => expect(draftStatus(NODE).state).toBe(kind === 'pending' ? 'held' : 'accepted'));
      if (kind === 'pending') {
        expect(draftStatus(NODE).hold).toBe('base-changed');
        expect([record(w)!.pending?.text, ...record(w)!.recoveries.map((r) => r.text)]).toContain('saved locally before recovery');
        expect(w.service.body_).toBe('edited elsewhere');
        expect(w.service.sent).toEqual([]);
      } else {
        expect(w.service.body_).toBe('saved locally before recovery');
        expect(w.service.sent.map((s) => s.operationId)).toEqual([operationId]);
      }
      expect(plane.entry(w.scope)!.availability).toBe('live');
      expect(native.requests.some((r) => r.op === 'write')).toBe(false);
    } finally {
      plane.dispose();
      forgetDrafts(w.scope);
    }
  });

  it('a lost answer is unknown under its ID, and the receipt — not a resend — settles it', async () => {
    const w = world();
    shownBody(w);
    type('maybe landed');
    w.service.mode = 'lose-reply';
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('unknown'));
    const operationId = record(w)!.inFlight!.operationId;
    expect(draftStatus(NODE).detail).toBe(`operation ${operationId}`);
    w.service.mode = 'online';
    await reconcileRemoteDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('accepted'));
    expect(w.service.sent.map((s) => s.operationId)).toEqual([operationId]); // never a second ID
  });

  it('a late acknowledgement settles only the text it carried; newer typing stays pending and goes next', async () => {
    const w = world();
    shownBody(w);
    type('first');
    w.service.mode = 'hang';
    await flushDraft(NODE);
    await vi.waitFor(() => expect(w.service.sent).toHaveLength(1));
    type('first and more');
    const second = flushDraft(NODE); // waits behind the send in flight
    w.service.mode = 'online';
    w.service.release(); // the late ACK, for 'first'
    await second;
    await vi.waitFor(() => expect(w.service.body_).toBe('first and more'));
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('accepted'));
    expect(w.service.sent.map((s) => s.args.body)).toEqual(['first', 'first and more']);
    expect(new Set(w.service.sent.map((s) => s.operationId)).size).toBe(2);
  });
});

describe('a send that hangs never holds local durability (review M1)', () => {
  it('newer typing is durable at once, the quit flush resolves without the network, and a restart keeps it', async () => {
    const w = world();
    shownBody(w);
    type('first');
    w.service.mode = 'hang';
    await flushDraft(NODE);
    await vi.waitFor(() => expect(w.service.sent).toHaveLength(1)); // the send is out, and stays out
    type('first and newer typing');
    const started = Date.now();
    await flushAllDrafts(w.scope); // a quit: it must not wait for the hung send
    expect(Date.now() - started).toBeLessThan(500);
    expect(record(w)!.pending!.text).toBe('first and newer typing');
    expect(record(w)!.inFlight!.text).toBe('first');
    expect(record(w)!.recoveries).toEqual([]); // the window's own send is not a foreign writer
    expect(unsavedIn(w.scope)).toBeNull();
    expect(draftStatus(NODE).state).not.toBe('dirty');
    // A crash now: the window's memory is gone, the record is not.
    forgetDrafts(w.scope);
    await loadRemoteDrafts(w.scope);
    expect(draftText(NODE)).toBe('first and newer typing');
    // The hung send answers late: it acknowledges only 'first'; the newer text stays pending, then goes.
    w.service.mode = 'online';
    w.service.release();
    await reconcileRemoteDraft(NODE);
    await vi.waitFor(() => expect(w.service.body_).toBe('first and newer typing'));
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('accepted'));
    expect(w.service.sent.map((x) => x.args.body)).toEqual(['first', 'first and newer typing']);
    expect(record(w)!.recoveries).toEqual([]);
  });

  it('a foreign writer while a send is out still keeps this text as a recovery copy, never over theirs', async () => {
    const w = world();
    shownBody(w);
    type('window text');
    w.service.mode = 'hang';
    await flushDraft(NODE);
    await vi.waitFor(() => expect(w.service.sent).toHaveLength(1));
    const cli = w.saverFor(NODE);
    cli.edit('cli text', cli.view().revision); // the CLI saves the same draft meanwhile
    type('window text, continued');
    await flushAllDrafts(w.scope);
    expect(record(w)!.pending!.text).toBe('cli text');
    expect(record(w)!.recoveries.map((r) => [r.reason, r.text])).toContainEqual(['stale-writer', 'window text, continued']);
    w.service.mode = 'online';
    w.service.release();
  });
});

describe('what reconciliation never does', () => {
  it('a concurrent edit holds the draft with its text; the reader chooses, and nothing is lost', async () => {
    const w = world();
    shownBody(w);
    type('mine');
    w.service.serverEdit('theirs'); // Xoji or the CLI, meanwhile
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('held'));
    expect(draftStatus(NODE).hold).toBe('conflict');
    expect(w.service.body_).toBe('theirs'); // not overwritten
    expect([record(w)!.pending?.text, ...record(w)!.recoveries.map((r) => r.text)]).toContain('mine');
    await rebaseRemoteDraft(NODE, 'theirs');
    expect(record(w)!.hold).toBeNull();
    expect(recoveriesOf(NODE).map((c) => c.text)).toContain('mine');
    expect(draftStatus(NODE).state).toBe('recovered');
    // Discard is explicit, and only Discard removes the copy.
    for (const copy of recoveriesOf(NODE)) discardRecovery(NODE, undefined, copy.id);
    await vi.waitFor(() => expect(recoveriesOf(NODE)).toEqual([]));
    expect(w.service.body_).toBe('theirs');
  });

  it("'keep mine' sends the text against the current body, as a new save", async () => {
    const w = world();
    shownBody(w);
    type('mine wins');
    w.service.serverEdit('theirs');
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).hold).toBe('conflict'));
    await rebaseRemoteDraft(NODE, 'mine');
    await vi.waitFor(() => expect(w.service.body_).toBe('mine wins'));
  });

  it('a changed generation holds the draft and resends nothing', async () => {
    const w = world();
    shownBody(w);
    type('before the restore');
    w.service.mode = 'offline';
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('local'));
    w.service.mode = 'online';
    w.service.generation = GEN_2; // a restore on the service
    await reconcileRemoteDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).hold).toBe('generation-changed'));
    expect(w.service.sent).toEqual([]);
    expect(draftText(NODE)).toBe('before the restore');
  });

  it('revoked access holds the text; it is never discarded', async () => {
    const w = world();
    shownBody(w);
    type('kept through revocation');
    w.service.refuseWith = { code: 'ORK_UNAUTHENTICATED', outcome: 'refused' };
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).hold).toBe('access'));
    expect(draftText(NODE)).toBe('kept through revocation');
    expect(draftStatus(NODE).error).toMatch(/not discarded/);
  });

  it('another writer saving the same draft first leaves this text as a recovery copy, not over theirs', async () => {
    const w = world();
    shownBody(w);
    type('window text');
    w.service.mode = 'offline';
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('local'));
    // The CLI saves the same draft from its own process.
    const cli = w.saverFor(NODE);
    cli.edit('cli text', cli.view().revision);
    type('window text, continued');
    await flushDraft(NODE);
    expect(record(w)!.pending!.text).toBe('cli text');
    expect(recoveriesOf(NODE).map((c) => c.text)).toContain('window text, continued');
    expect(draftSeed(NODE, '')).toBe('cli text');
  });

  it('Discard is explicit and local where nothing is held', async () => {
    const w = world();
    shownBody(w);
    type('to be dropped');
    w.service.mode = 'offline';
    await flushDraft(NODE);
    await vi.waitFor(() => expect(draftStatus(NODE).state).toBe('local'));
    discardDraft(NODE);
    await vi.waitFor(() => expect(record(w)!.pending).toBeNull());
    expect(draftText(NODE)).toBeNull();
  });

  it('text held because the node turned read-only is still made durable, and the service’s answer holds it', async () => {
    const w = world();
    shownBody(w);
    type('typed before the freeze');
    w.service.frozen = true;
    holdDraft(NODE, 'the node became read-only before this edit could be saved');
    await vi.waitFor(() => expect(draftStatus(NODE).hold).toBe('frozen'));
    expect(record(w)!.pending?.text ?? record(w)!.inFlight?.text).toBe('typed before the freeze');
    expect(w.service.body_).not.toBe('typed before the freeze');
  });

  it('a quit flush waits for durability, not for the network', async () => {
    const w = world();
    shownBody(w);
    type('flushed at quit');
    w.service.mode = 'hang';
    await flushAllDrafts(w.scope);
    expect(record(w)!.pending?.text ?? record(w)!.inFlight?.text).toBe('flushed at quit');
    expect(unsavedIn(w.scope)).toBeNull();
    w.service.release();
  });
});
