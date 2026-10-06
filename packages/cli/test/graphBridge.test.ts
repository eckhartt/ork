import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openClientPersistence, type ClientPersistence } from '@ork/core/client-persistence';
import {
  STREAM_TICKETS_ROUTE,
  bodyVersion,
  buildCapabilities,
  failureEnvelope,
  makeProfile,
  successEnvelope,
  type RemoteFetch,
} from '@ork/core/remote';
import {
  answerGraphBridgeRequest,
  listProfiles,
  mintStreamTicket,
  openGraphStream,
  readDesktopMode,
  streamUrl,
  writeDesktopMode,
  type StreamLine,
  type StreamSocket,
} from '../src/graphBridge.js';
import { REMOTE_RECORD_KINDS } from '../src/remote.js';
import { listLegacyDrafts } from '@ork/core/handover';

/**
 * The desktop's native bridge to migrated graphs (`01M44WRMWZ`), unit by
 * unit, against a scripted service: the request allowlist, the explicit
 * desktop mode, profile listing that never returns a key or its reference,
 * routing by this device's associations, the draft key bound to its
 * service, and the stream ticket — minted with the profile's configured
 * Origin, the key only in its Authorization header, nothing emitted to the
 * page but frames.
 */

const SERVICE = 'svc_fixture_0123456789';
const GRAPH = '01K0000000000000000000000G';
const KEY = 'ork1.01K00000000000000000000KEY.' + 'k'.repeat(43);
const ORIGIN = 'https://ork.example.test';
const TICKET = 'T'.repeat(43);
const EPOCH = 'e'.repeat(32);

let box: string;
let n = 0;

beforeAll(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-graph-bridge-'));
});
afterAll(() => rmSync(box, { recursive: true, force: true }));

const id = (v: unknown) => ({ ok: true as const, value: v as never });

function home(): { store: ClientPersistence; root: string } {
  const root = join(box, `h${(n += 1)}`);
  mkdirSync(root, { mode: 0o700 });
  return { store: openClientPersistence(join(root, 'device')), root };
}

function withProfile(store: ClientPersistence, profileId = 'htpc', serviceId = SERVICE): void {
  const profile = makeProfile({ profileId, serviceId, origin: ORIGIN, account: 'fixture-gui' });
  store.casRecord(REMOTE_RECORD_KINDS.profile, profileId, 0, profile, id);
}

/** A scripted service: capabilities, then whatever `answer` says, every request recorded. */
function service(answer: (url: string, init: Parameters<RemoteFetch>[1]) => { status: number; body: unknown }) {
  const seen: Array<{ url: string; init: Parameters<RemoteFetch>[1] }> = [];
  const fetch: RemoteFetch = async (url, init) => {
    seen.push({ url, init });
    const { status, body } = url.endsWith('/v1/capabilities')
      ? {
          status: 200,
          body: successEnvelope({
            serviceId: SERVICE,
            result: buildCapabilities({ serviceId: SERVICE, graphFormats: [4], operations: ['capabilities', 'listGraphs', 'operationStatus', 'snapshot', 'info', 'body', 'setBody', 'setTitle'], preconditions: ['body-v1', 'object-v1'], receipts: true, snapshotStream: true }),
          }),
        }
      : answer(url, init);
    return { status, text: async () => JSON.stringify(body) };
  };
  return { fetch, seen };
}

const lookup = async () => KEY;

describe('the request allowlist', () => {
  it.each([
    ['not JSON', 'nope', /not JSON/],
    ['not an object', '[1]', /not an object/],
    ['an unknown op', '{"op":"exec","cmd":"rm"}', /not a remote-graph bridge operation/],
    ['an unknown argument', '{"op":"mode","home":"/elsewhere"}', /'home' is not an argument of mode/],
    ['a bare body write', JSON.stringify({ op: 'write', profileId: 'htpc', graphId: GRAPH, name: 'setBody', args: {} }), /draft saver/],
    ['a read that is a write', JSON.stringify({ op: 'read', profileId: 'htpc', graphId: GRAPH, name: 'setTitle', args: {} }), /not a graph read/],
    ['a write that is a read', JSON.stringify({ op: 'write', profileId: 'htpc', graphId: GRAPH, name: 'snapshot', args: {} }), /not a graph write/],
  ])('refuses %s before any work', async (_what, text, message) => {
    const { store } = home();
    const answer = await answerGraphBridgeRequest(text, { store, lookup: async () => { throw new Error('no key may be read'); } });
    expect(answer).toMatchObject({ ok: false, error: { code: 'ORK_BAD_REQUEST' } });
    expect(answer.ok ? '' : answer.error.message).toMatch(message);
  });

  it('a profile this device does not have sends nothing', async () => {
    const { store } = home();
    const { fetch, seen } = service(() => ({ status: 500, body: null }));
    const answer = await answerGraphBridgeRequest(JSON.stringify({ op: 'read', profileId: 'htpc', graphId: GRAPH, name: 'snapshot', args: {} }), { store, fetch, lookup });
    expect(answer).toMatchObject({ ok: false, error: { code: 'ORK_REMOTE_NOT_CONFIGURED' } });
    expect(seen).toEqual([]);
  });
});

describe('the desktop mode', () => {
  it('is legacy until this device says direct, and an unreadable record refuses', async () => {
    const { store, root } = home();
    expect(readDesktopMode(store)).toBe('legacy');
    writeDesktopMode(store, 'direct');
    expect(readDesktopMode(store)).toBe('direct');
    expect(await answerGraphBridgeRequest('{"op":"mode"}', { store })).toEqual({ ok: true, result: { mode: 'direct' } });
    writeDesktopMode(store, 'legacy');
    expect(readDesktopMode(store)).toBe('legacy');
    store.casRecord('remote-desktop', 'mode', 2, { v: 1, mode: 'sideways', setAt: 'x' } as never, id);
    expect(() => readDesktopMode(store)).toThrow();
    expect(await answerGraphBridgeRequest('{"op":"mode"}', { store })).toMatchObject({ ok: false });
    void root;
  });

  it('configuring a profile does not move the desktop by itself', () => {
    const { store } = home();
    withProfile(store);
    expect(readDesktopMode(store)).toBe('legacy');
  });
});

describe('profiles and routes', () => {
  it('lists profiles by identity and origin — never a key or its reference', async () => {
    const { store } = home();
    withProfile(store, 'htpc');
    withProfile(store, 'other', 'svc_other_0123456789');
    const listed = listProfiles(store);
    expect(listed.profiles.sort((a, b) => a.profileId.localeCompare(b.profileId))).toEqual([
      { profileId: 'htpc', serviceId: SERVICE, origin: ORIGIN },
      { profileId: 'other', serviceId: 'svc_other_0123456789', origin: ORIGIN },
    ]);
    expect(JSON.stringify(await answerGraphBridgeRequest('{"op":"profiles"}', { store }))).not.toMatch(/fixture-gui|credential|ork1\./);
  });

  it('routes a checkout by its explicit association, and an unassociated one to local', async () => {
    const { store } = home();
    withProfile(store);
    const checkout = join(box, `co${n}`);
    mkdirSync(join(checkout, 'deep'), { recursive: true });
    store.casRecord(REMOTE_RECORD_KINDS.association, checkout, 0, { v: 1, profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH, checkout, verifiedAt: new Date().toISOString() }, id);
    expect(await answerGraphBridgeRequest(JSON.stringify({ op: 'route', checkout: join(checkout, 'deep') }), { store })).toEqual({
      ok: true,
      result: { kind: 'remote', profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH, origin: ORIGIN, checkout },
    });
    expect(await answerGraphBridgeRequest(JSON.stringify({ op: 'route', checkout: box }), { store })).toEqual({ ok: true, result: { kind: 'local' } });
    expect(await answerGraphBridgeRequest(JSON.stringify({ op: 'route', graph: `htpc:${GRAPH}` }), { store })).toMatchObject({ ok: true, result: { kind: 'remote', graphId: GRAPH, checkout: null } });
    expect(await answerGraphBridgeRequest(JSON.stringify({ op: 'route' }), { store })).toMatchObject({ ok: false, error: { code: 'ORK_BAD_REQUEST' } });
  });
});

describe('drafts through the bridge', () => {
  it("a key on another service is refused before anything is read or sent", async () => {
    const { store } = home();
    withProfile(store);
    const { fetch, seen } = service(() => ({ status: 500, body: null }));
    const answer = await answerGraphBridgeRequest(
      JSON.stringify({ op: 'draft', profileId: 'htpc', key: { serviceId: 'svc_someone_else_0001', graphId: GRAPH, nodeId: 'N' }, action: 'view' }),
      { store, fetch, lookup },
    );
    expect(answer).toMatchObject({ ok: false, error: { code: 'ORK_SERVICE_MISMATCH' } });
    expect(seen).toEqual([]);
  });

  it('a local save is durable with no network at all, and a stale writer keeps a recovery copy', async () => {
    const { store } = home();
    withProfile(store);
    const offline: RemoteFetch = async () => {
      throw new Error('no network');
    };
    const key = { serviceId: SERVICE, graphId: GRAPH, nodeId: '01K0000000000000000000000N' };
    const call = (rest: Record<string, unknown>) => answerGraphBridgeRequest(JSON.stringify({ op: 'draft', profileId: 'htpc', key, ...rest }), { store, fetch: offline, lookup });
    const based = await call({ action: 'recordBase', base: { generation: 'gen-1', body: 'server', bodyVersion: bodyVersion('server') } });
    expect(based).toMatchObject({ ok: true, result: { recorded: true, view: { revision: 1 } } });
    expect(await call({ action: 'edit', text: 'mine', expectedRevision: 1 })).toMatchObject({ ok: true, result: { outcome: 'saved', view: { revision: 2, status: 'local' } } });
    const stale = await call({ action: 'edit', text: 'a stale window', expectedRevision: 1 });
    expect(stale).toMatchObject({ ok: true, result: { outcome: 'stale' } });
    const view = await call({ action: 'view' });
    const record = (view as { result: { record: { pending: { text: string }; recoveries: Array<{ text: string; reason: string }> } } }).result.record;
    expect(record.pending.text).toBe('mine');
    expect(record.recoveries).toMatchObject([{ text: 'a stale window', reason: 'stale-writer' }]);
    const offlineSubmit = await call({ action: 'submit' });
    expect(offlineSubmit).toMatchObject({ ok: true, result: { outcome: 'local', reason: 'offline' } });
    const listed = await answerGraphBridgeRequest(JSON.stringify({ op: 'drafts', serviceId: SERVICE, graphId: GRAPH }), { store });
    expect(listed).toMatchObject({ ok: true, result: { drafts: [{ revision: expect.any(Number) }] } });
  });
});

describe('a key that cannot be had', () => {
  it('is a definite refusal: a draft is held for access, never left as an uncertain save', async () => {
    const { store } = home();
    withProfile(store);
    const missing = async () => {
      throw Object.assign(new Error("no key is stored under credential reference 'fixture-gui'"), { code: 'ORK_CREDENTIAL_UNAVAILABLE' });
    };
    const { fetch, seen } = service(() => ({ status: 500, body: null }));
    const key = { serviceId: SERVICE, graphId: GRAPH, nodeId: '01K0000000000000000000000N' };
    const call = (rest: Record<string, unknown>) => answerGraphBridgeRequest(JSON.stringify({ op: 'draft', profileId: 'htpc', key, ...rest }), { store, fetch, lookup: missing });
    await call({ action: 'recordBase', base: { generation: 'gen-1', body: 'server' } });
    await call({ action: 'edit', text: 'kept', expectedRevision: 1 });
    expect(await call({ action: 'submit' })).toMatchObject({ ok: true, result: { outcome: 'held', hold: { reason: 'access', code: 'ORK_CREDENTIAL_UNAVAILABLE' } } });
    expect(seen).toEqual([]);
    const read = await answerGraphBridgeRequest(JSON.stringify({ op: 'read', profileId: 'htpc', graphId: GRAPH, name: 'snapshot', args: {} }), { store, fetch, lookup: missing });
    expect(read).toMatchObject({ ok: false, error: { code: 'ORK_CREDENTIAL_UNAVAILABLE', outcome: 'refused' } });
  });
});

describe('writes are recorded before they are sent', () => {
  it('a lost answer comes back unknown under the page’s ID, with the record still on this device', async () => {
    const { store } = home();
    withProfile(store);
    const operationId = 'op-gui-0000000000000001';
    const { fetch } = service(() => {
      throw new Error('connection reset');
    });
    const answer = await answerGraphBridgeRequest(
      JSON.stringify({ op: 'write', profileId: 'htpc', graphId: GRAPH, name: 'setTitle', args: { operationId, expectGeneration: 'gen-1', nodeId: '01K0000000000000000000000N', title: 't', expectVersion: `object-v1:${'0'.repeat(64)}` } }),
      { store, fetch: fetch as RemoteFetch, lookup },
    );
    expect(answer).toMatchObject({ ok: false, error: { outcome: 'unknown', operationId } });
    const recorded = store.readRecord(REMOTE_RECORD_KINDS.operation, operationId, id);
    expect(recorded).toMatchObject({ state: 'ok', value: { operationId, state: 'unknown' } });
  });
});

describe('the stream', () => {
  const profile = makeProfile({ profileId: 'htpc', serviceId: SERVICE, origin: ORIGIN, account: 'fixture-gui' });

  it('mints its ticket with the configured Origin; the key rides only the Authorization header', async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
    const fetch: RemoteFetch = async (url, init) => {
      seen.push({ url, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) });
      return { status: 200, text: async () => JSON.stringify(successEnvelope({ serviceId: SERVICE, result: { ticket: TICKET, expiresAt: new Date().toISOString(), epoch: EPOCH } })) };
    };
    const minted = await mintStreamTicket(profile, lookup, fetch);
    expect(minted).toEqual({ ticket: TICKET, epoch: EPOCH });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${ORIGIN}${STREAM_TICKETS_ROUTE}`);
    expect(seen[0]!.headers).toMatchObject({ authorization: `Bearer ${KEY}`, origin: ORIGIN });
    expect(seen[0]!.url).not.toContain(KEY);
    expect(streamUrl(profile)).toBe('wss://ork.example.test/v1/stream');
  });

  it('refuses another service answering, a redirect, and a malformed ticket', async () => {
    const answer = (status: number, body: unknown): RemoteFetch => async () => ({ status, text: async () => JSON.stringify(body) });
    await expect(mintStreamTicket(profile, lookup, answer(200, successEnvelope({ serviceId: 'svc_impostor_00000001', result: { ticket: TICKET, epoch: EPOCH } })))).rejects.toMatchObject({ code: 'ORK_SERVICE_MISMATCH' });
    await expect(mintStreamTicket(profile, lookup, answer(302, {}))).rejects.toMatchObject({ code: 'ORK_UNAVAILABLE' });
    await expect(mintStreamTicket(profile, lookup, answer(200, successEnvelope({ serviceId: SERVICE, result: { ticket: 'short', epoch: EPOCH } })))).rejects.toMatchObject({ code: 'ORK_UNAVAILABLE' });
    await expect(mintStreamTicket(profile, lookup, answer(401, failureEnvelope({ serviceId: SERVICE, error: { code: 'ORK_UNAUTHENTICATED', message: 'revoked' } })))).rejects.toMatchObject({ code: 'ORK_UNAUTHENTICATED' });
  });

  it('relays frames in order, sends only valid client frames, never emits the ticket or key, and ends once', async () => {
    const fetch: RemoteFetch = async () => ({ status: 200, text: async () => JSON.stringify(successEnvelope({ serviceId: SERVICE, result: { ticket: TICKET, expiresAt: '', epoch: EPOCH } })) });
    const listeners: Record<string, Array<(e: never) => void>> = {};
    const sent: string[] = [];
    let opened: { url: string; init: { protocols: string[]; headers: Record<string, string> } } | null = null;
    const socket: StreamSocket = {
      addEventListener: ((type: string, l: (e: never) => void) => (listeners[type] ??= []).push(l)) as StreamSocket['addEventListener'],
      send: (data) => sent.push(data),
      close: (code = 1000, reason = '') => listeners.close?.forEach((l) => l({ code, reason } as never)),
    };
    const lines: StreamLine[] = [];
    const stream = await openGraphStream({
      profile,
      lookup,
      fetch,
      emit: (l) => lines.push(l),
      socket: (url, init) => {
        opened = { url, init };
        return socket;
      },
    });
    expect(opened!.url).toBe('wss://ork.example.test/v1/stream');
    expect(opened!.init).toEqual({ protocols: ['ork.stream.v1', `ork.ticket.${TICKET}`], headers: { origin: ORIGIN } });
    listeners.open!.forEach((l) => l(undefined as never));
    listeners.message!.forEach((l) => l({ data: '{"type":"hello","n":1}' } as never));
    listeners.message!.forEach((l) => l({ data: '{"type":"event","n":2}' } as never));
    stream.send({ type: 'subscribe', subscriptionId: 's1', graphId: GRAPH });
    stream.send({ type: 'exec', cmd: 'rm -rf /' });
    expect(sent).toEqual([JSON.stringify({ type: 'subscribe', subscriptionId: 's1', graphId: GRAPH })]);
    stream.close();
    stream.close();
    await stream.ended;
    expect(lines.map((l) => l.kind)).toEqual(['open', 'frame', 'frame', 'end']);
    expect(lines.filter((l) => l.kind === 'frame').map((l) => (l as { frame: { n: number } }).frame.n)).toEqual([1, 2]);
    expect(JSON.stringify(lines)).not.toContain(TICKET);
    expect(JSON.stringify(lines)).not.toContain(KEY);
  });

  it('a ticket that cannot be had ends the stream with the reason and opens no socket', async () => {
    const lines: StreamLine[] = [];
    let sockets = 0;
    const stream = await openGraphStream({
      profile,
      lookup: async () => {
        throw Object.assign(new Error('no key is stored'), { code: 'ORK_CREDENTIAL_UNAVAILABLE' });
      },
      emit: (l) => lines.push(l),
      socket: () => {
        sockets += 1;
        return null as never;
      },
    });
    await stream.ended;
    expect(sockets).toBe(0);
    expect(lines).toEqual([{ kind: 'end', code: 1006, reason: 'no stream ticket', error: { code: 'ORK_CREDENTIAL_UNAVAILABLE', message: 'no key is stored' } }]);
  });
});

describe('desktop settings through the bridge (owner ruling D2)', () => {
  const call = (store: ClientPersistence, request: Record<string, unknown>, deps: Partial<Parameters<typeof answerGraphBridgeRequest>[1]> = {}) =>
    answerGraphBridgeRequest(JSON.stringify(request), { store, ...deps });

  it('saves a profile with a credential label and shows how to store the key — never taking or showing a key', async () => {
    const { store } = home();
    const saved = await call(store, { op: 'saveProfile', profileId: 'htpc', serviceId: SERVICE, origin: ORIGIN, account: 'gui-key' });
    expect(saved).toMatchObject({ ok: true, result: { profile: { profileId: 'htpc', serviceId: SERVICE, origin: ORIGIN, credentialAccount: 'gui-key' } } });
    const hint = (saved as { result: { profile: { storeHint: string } } }).result.profile.storeHint;
    expect(hint).toMatch(/gui-key/);
    expect(hint).not.toMatch(/ork1\./);
    // A pasted key is never accepted as a label; an http origin and a bad service ID refuse; nothing is written.
    for (const bad of [
      { account: KEY },
      { origin: 'http://ork.example.test' },
      { serviceId: 'x' },
    ]) {
      const refused = await call(store, { op: 'saveProfile', profileId: 'other', serviceId: SERVICE, origin: ORIGIN, account: 'gui-key', ...bad });
      expect(refused).toMatchObject({ ok: false, error: { code: 'ORK_VALIDATION' } });
    }
    expect(JSON.stringify(await call(store, { op: 'settings' }))).not.toContain(KEY);
  });

  it('replaces a profile only when asked, and never silently rebinds its service', async () => {
    const { store } = home();
    await call(store, { op: 'saveProfile', profileId: 'htpc', serviceId: SERVICE, origin: ORIGIN, account: 'gui-key' });
    const again = await call(store, { op: 'saveProfile', profileId: 'htpc', serviceId: 'svc_other_0123456789', origin: ORIGIN, account: 'gui-key' });
    expect(again).toMatchObject({ ok: false, error: { code: 'ORK_CONFLICT' } });
    const replaced = await call(store, { op: 'saveProfile', profileId: 'htpc', serviceId: 'svc_other_0123456789', origin: ORIGIN, account: 'gui-key', replace: true });
    expect(replaced).toMatchObject({ ok: true, result: { profile: { serviceId: 'svc_other_0123456789' } } });
  });

  it('associates a checkout only after the service confirms the graph, and lists it in the settings', async () => {
    const { store } = home();
    withProfile(store);
    const checkout = join(box, `assoc${n}`);
    mkdirSync(checkout);
    const graphs = (graphId: string, availability = 'available') =>
      service(() => ({ status: 200, body: successEnvelope({ serviceId: SERVICE, result: { graphs: [{ graphId, displayName: 'acme/plans', availability }] } }) })).fetch;
    const other = '01K0000000000000000000000H';
    expect(await call(store, { op: 'associate', profileId: 'htpc', graphId: GRAPH, checkout }, { fetch: graphs(other), lookup })).toMatchObject({
      ok: false,
      error: { code: 'ORK_GRAPH_NOT_FOUND' },
    });
    expect(await call(store, { op: 'associate', profileId: 'htpc', graphId: GRAPH, checkout }, { fetch: graphs(GRAPH, 'suspended'), lookup })).toMatchObject({
      ok: false,
      error: { code: 'ORK_UNAVAILABLE' },
    });
    const missingKey = async () => {
      throw Object.assign(new Error('no key is stored'), { code: 'ORK_CREDENTIAL_UNAVAILABLE' });
    };
    expect(await call(store, { op: 'associate', profileId: 'htpc', graphId: GRAPH, checkout }, { fetch: graphs(GRAPH), lookup: missingKey })).toMatchObject({
      ok: false,
      error: { code: 'ORK_CREDENTIAL_UNAVAILABLE', outcome: 'refused' },
    });
    const made = await call(store, { op: 'associate', profileId: 'htpc', graphId: GRAPH, checkout }, { fetch: graphs(GRAPH), lookup });
    expect(made).toMatchObject({ ok: true, result: { association: { profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH, checkout }, graph: { displayName: 'acme/plans' } } });
    expect(await call(store, { op: 'associate', profileId: 'htpc', graphId: GRAPH, checkout }, { fetch: graphs(GRAPH), lookup })).toMatchObject({
      ok: false,
      error: { code: 'ORK_CONFLICT' },
    });
    const listed = await call(store, { op: 'settings' });
    expect(listed).toMatchObject({
      ok: true,
      result: {
        mode: 'legacy',
        profiles: [{ profileId: 'htpc', credentialAccount: 'fixture-gui' }],
        associations: [{ checkout, profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH }],
        refused: [],
      },
    });
    // The checkout now routes to the graph, exactly as the CLI would route it.
    expect(await call(store, { op: 'route', checkout })).toMatchObject({ ok: true, result: { kind: 'remote', graphId: GRAPH } });
  });

  it('sets the desktop mode for the next launch, and refuses anything else', async () => {
    const { store } = home();
    expect(await call(store, { op: 'setMode', mode: 'direct' })).toEqual({ ok: true, result: { mode: 'direct', appliesAt: 'next-launch' } });
    expect(readDesktopMode(store)).toBe('direct');
    expect(await call(store, { op: 'setMode', mode: 'remote' })).toMatchObject({ ok: false, error: { code: 'ORK_BAD_REQUEST' } });
    expect(await call(store, { op: 'setMode', mode: 'legacy', extra: 1 })).toMatchObject({ ok: false, error: { code: 'ORK_BAD_REQUEST' } });
    expect(readDesktopMode(store)).toBe('direct');
  });
});

describe('the stopped-service handover through the bridge', () => {
  const capture = (store: ClientPersistence, extra: Record<string, unknown> = {}) =>
    answerGraphBridgeRequest(
      JSON.stringify({
        op: 'captureDraft',
        checkout: box,
        registration: 'registration-plans',
        nodeId: '01K00000000000000000000NOD',
        text: 'typed in the old window  ',
        base: { body: 'The base.', bodyVersion: bodyVersion('The base.') },
        recoveries: [{ text: 'lost to a conflict', reason: 'someone else saved first', code: 'ORK_BODY_CONFLICT' }],
        status: 'error',
        captureId: 'capture-1',
        ...extra,
      }),
      { store, lookup: async () => { throw new Error('no key may be read'); }, fetch: async () => { throw new Error('nothing may be sent'); } },
    );

  it('says whether the old window is asked to flush, from the device record only', async () => {
    const { store } = home();
    expect(await answerGraphBridgeRequest('{"op":"handover"}', { store })).toEqual({ ok: true, result: { captureDrafts: false } });
    store.casRecord('handover-prep', 'drafts', 0, { v: 1, captureDrafts: true, setAt: new Date().toISOString() }, id);
    expect(await answerGraphBridgeRequest('{"op":"handover"}', { store })).toEqual({ ok: true, result: { captureDrafts: true } });
    expect(await answerGraphBridgeRequest('{"op":"handover","home":"/elsewhere"}', { store })).toMatchObject({ ok: false, error: { code: 'ORK_BAD_REQUEST' } });
  });

  it('writes a flushed draft durably, exact text and recovery copies, without the network; a later flush keeps the earlier text', async () => {
    const { store } = home();
    const answer = await capture(store);
    expect(answer).toMatchObject({ ok: true, result: { captured: true, revision: 1 } });
    const listed = listLegacyDrafts(store).drafts.map((d) => d.draft);
    expect(listed).toMatchObject([{ text: 'typed in the old window  ', base: { body: 'The base.' }, recoveries: [{ text: 'lost to a conflict' }], registration: 'registration-plans' }]);
    await capture(store, { text: 'typed again', recoveries: [] });
    const again = listLegacyDrafts(store).drafts.map((d) => d.draft)[0]!;
    expect(again.text).toBe('typed again');
    expect(again.recoveries.map((r) => r.text)).toEqual(expect.arrayContaining(['typed in the old window  ', 'lost to a conflict']));
  });

  it('records no base rather than a wrong one, and refuses a capture that holds no text at all', async () => {
    const { store } = home();
    expect(await capture(store, { base: { body: 'The base.', bodyVersion: bodyVersion('Another body.') } })).toMatchObject({ ok: true });
    expect(listLegacyDrafts(store).drafts[0]!.draft.base).toBeNull();
    const empty = home().store;
    expect(await capture(empty, { text: null, recoveries: [] })).toMatchObject({ ok: false, error: { code: 'ORK_DEVICE_STATE_BAD_PATCH' } });
    expect(await capture(empty, { checkout: '/does/not/exist/anywhere' })).toMatchObject({ ok: false });
  });
});
