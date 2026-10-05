import { describe, expect, it } from 'vitest';
import {
  RemoteClient,
  RemoteError,
  bodyVersion,
  buildCapabilities,
  canonicalOrigin,
  failureEnvelope,
  makeProfile,
  parseGraphSelector,
  readProfile,
  successEnvelope,
  type Capabilities,
  type OperationName,
  type Receipt,
  type RemoteFetch,
} from '../src/remote.js';

/**
 * RemoteClient (`01M44WRE3T`) against answers built by the contract's own
 * strict producers — the same `successEnvelope`/`failureEnvelope`/
 * `buildCapabilities` the service sends — through a scripted fetch. Every
 * case also checks what was (and was not) put on the wire.
 */

const SERVICE = 'svc_0123456789abcdef';
const GRAPH = '01K0000000000000000000000G';
const NODE = '01K0000000000000000000000N';
const GEN = 'gen-0123456789';
const REV = 'a'.repeat(40);
const KEY = 'ork1.01K00000000000000000000KEY.' + 'k'.repeat(43);
const ORIGIN = 'https://ork.example.test';

const SERVED: OperationName[] = ['capabilities', 'listGraphs', 'operationStatus', 'resolve', 'body', 'create', 'setBody'];

function caps(over: Partial<Parameters<typeof buildCapabilities>[0]> = {}): Capabilities {
  return buildCapabilities({
    serviceId: SERVICE,
    graphFormats: [4],
    operations: SERVED,
    preconditions: ['body-v1'],
    receipts: true,
    snapshotStream: false,
    ...over,
  });
}

const node = (body = 'hello') => ({
  fm: { id: NODE, type: 'feature', title: 'A node', status: 'todo' },
  body,
  bodyVersion: bodyVersion(body),
  versions: { title: 'object-v1:' + '0'.repeat(64) },
});

const receipt = (state: Receipt['state'], extra: Partial<Receipt> = {}): Receipt => ({
  operationId: 'op-0123456789abcdef',
  graphId: GRAPH,
  generation: GEN,
  state,
  affectedIds: [],
  ...(state === 'committed' ? { changed: true, revision: REV } : {}),
  ...extra,
});

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  redirect: string;
}

type Handler = (req: Sent) => { status: number; body: unknown } | 'network' | { status: number; raw: string };

function scripted(handler: Handler): { fetch: RemoteFetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: RemoteFetch = async (url, init) => {
    const req: Sent = {
      url,
      method: init.method,
      headers: init.headers,
      redirect: init.redirect,
      ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }),
    };
    sent.push(req);
    const out = handler(req);
    if (out === 'network') throw new TypeError('fetch failed');
    const text = 'raw' in out ? out.raw : JSON.stringify(out.body);
    return { status: out.status, text: async () => text };
  };
  return { fetch, sent };
}

/** A service answering capabilities normally and `route` for everything else. */
function service(route: (req: Sent) => ReturnType<Handler>, capabilities: unknown = caps()): ReturnType<typeof scripted> {
  return scripted((req) => {
    if (req.url.endsWith('/v1/capabilities')) return { status: 200, body: successEnvelope({ serviceId: SERVICE, result: capabilities }) };
    return route(req);
  });
}

function client(fetch: RemoteFetch, credential: () => Promise<string> = async () => KEY): RemoteClient {
  return new RemoteClient({ origin: ORIGIN, serviceId: SERVICE, credential, fetch });
}

async function refusal(p: Promise<unknown>): Promise<RemoteError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(RemoteError);
    return err as RemoteError;
  }
  throw new Error('expected a refusal');
}

const writeArgs = (extra: Record<string, unknown> = {}) => ({
  operationId: 'op-0123456789abcdef',
  expectGeneration: GEN,
  nodeId: NODE,
  body: 'new text',
  expectBodyVersion: bodyVersion('hello'),
  ...extra,
});

describe('profiles hold identity and a key reference, never a key', () => {
  it('accepts only a bare https origin', () => {
    expect(canonicalOrigin('https://Ork.Example.test:8443/')).toBe('https://ork.example.test:8443');
    for (const bad of ['http://ork.example.test', 'https://u:p@ork.example.test', 'https://ork.example.test/v1', 'https://ork.example.test/?k=1', 'https://ork.example.test#x', 'ork.example.test']) {
      expect(() => canonicalOrigin(bad), bad).toThrow();
    }
  });

  it('refuses a key where a credential reference belongs, and stores no key field', () => {
    expect(() => makeProfile({ profileId: 'htpc', serviceId: SERVICE, origin: ORIGIN, account: KEY })).toThrow(/never the key/);
    const profile = makeProfile({ profileId: 'htpc', serviceId: SERVICE, origin: ORIGIN, account: 'ork-htpc-cli' });
    expect(profile).toEqual({ v: 1, profileId: 'htpc', serviceId: SERVICE, origin: ORIGIN, credential: { store: 'os', service: 'ork', account: 'ork-htpc-cli' } });
    expect(JSON.stringify(profile)).not.toContain(KEY);
    expect(readProfile(profile)).toEqual({ ok: true, value: profile });
    // Exact on read: a field smuggled into the document refuses rather than riding along.
    expect(readProfile({ ...profile, key: KEY }).ok).toBe(false);
    expect(readProfile({ ...profile, origin: 'http://ork.example.test' }).ok).toBe(false);
  });

  it('selects a graph only by profile and full graph ID', () => {
    expect(parseGraphSelector(`htpc:${GRAPH}`)).toEqual({ profileId: 'htpc', graphId: GRAPH });
    for (const bad of ['htpc', `:${GRAPH}`, 'htpc:ork', `https://x:${GRAPH}`]) expect(() => parseGraphSelector(bad), bad).toThrow();
  });
});

describe('identity and capabilities are checked before anything else is sent', () => {
  it('reads with the key in the Authorization header only, and never follows a redirect', async () => {
    const svc = service(() => ({ status: 200, body: successEnvelope({ serviceId: SERVICE, graphId: GRAPH, generation: GEN, revision: REV, result: { node: node() } }) }));
    const answer = await client(svc.fetch).resolve(GRAPH, 'a-node');
    expect(answer).toMatchObject({ graphId: GRAPH, generation: GEN, revision: REV, result: { node: { fm: { id: NODE } } } });
    expect(svc.sent.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET ${ORIGIN}/v1/capabilities`,
      `POST ${ORIGIN}/v1/graphs/${GRAPH}/operations/resolve`,
    ]);
    for (const r of svc.sent) {
      expect(r.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(r.url).not.toContain(KEY);
      expect(r.redirect).toBe('manual');
    }
  });

  it('refuses a different service ID before any graph request', async () => {
    const svc = scripted(() => ({ status: 200, body: successEnvelope({ serviceId: 'svc_someone_else_000', result: caps({ serviceId: 'svc_someone_else_000' }) }) }));
    const err = await refusal(client(svc.fetch).write(GRAPH, 'setBody', writeArgs()));
    expect([err.code, err.outcome]).toEqual(['ORK_SERVICE_MISMATCH', 'refused']);
    expect(svc.sent).toHaveLength(1);
  });

  it('refuses a capabilities document naming another service even inside the expected envelope', async () => {
    const svc = scripted(() => ({ status: 200, body: successEnvelope({ serviceId: SERVICE, result: caps({ serviceId: 'svc_someone_else_000' }) }) }));
    expect((await refusal(client(svc.fetch).capabilities())).code).toBe('ORK_SERVICE_MISMATCH');
  });

  it('refuses an unshared contract version and an unadvertised operation without sending it', async () => {
    const v2 = { ...caps(), contractVersions: [2] };
    const svc = service(() => ({ status: 500, body: {} }), v2);
    const err = await refusal(client(svc.fetch).resolve(GRAPH, 'x'));
    expect([err.code, err.outcome]).toEqual(['ORK_CAPABILITY_UNSUPPORTED', 'refused']);
    expect(svc.sent).toHaveLength(1);

    const readsOnly = service(() => ({ status: 500, body: {} }), caps({ operations: ['capabilities', 'listGraphs', 'resolve', 'body'] }));
    const write = await refusal(client(readsOnly.fetch).write(GRAPH, 'setBody', writeArgs()));
    expect(write.code).toBe('ORK_CAPABILITY_UNSUPPORTED');
    expect(write.details).toMatchObject({ missing: { operations: ['setBody', 'operationStatus'] } });
    expect(readsOnly.sent).toHaveLength(1);
  });

  it('requires the body precondition family before a conditional body write', async () => {
    const svc = service(() => ({ status: 500, body: {} }), caps({ preconditions: [] }));
    const err = await refusal(client(svc.fetch).write(GRAPH, 'setBody', writeArgs()));
    expect(err.details).toMatchObject({ missing: { preconditions: ['body-v1'] } });
    expect(svc.sent).toHaveLength(1);
  });

  it('never negotiates what a newer service set aside, but reads its additive fields', async () => {
    const newer = { ...caps(), operations: [...SERVED, 'tether', 'teleport'], features: ['presence'], shinyNewKey: true };
    const svc = service(
      () => ({
        status: 200,
        body: { ...successEnvelope({ serviceId: SERVICE, graphId: GRAPH, generation: GEN, revision: REV, result: { node: node() } }), traceId: 'abc' },
      }),
      newer,
    );
    const c = client(svc.fetch);
    const parsed = await c.capabilities();
    expect(parsed.unrecognized).toEqual({ operations: ['teleport', 'tether'], features: ['presence'], keys: ['shinyNewKey'] });
    await expect(c.resolve(GRAPH, 'x')).resolves.toMatchObject({ revision: REV });
  });

  it('a missing key refuses before anything is sent', async () => {
    const svc = service(() => ({ status: 500, body: {} }));
    const c = client(svc.fetch, async () => {
      throw Object.assign(new Error('no key is stored'), { code: 'ORK_CREDENTIAL_UNAVAILABLE' });
    });
    await expect(c.resolve(GRAPH, 'x')).rejects.toMatchObject({ code: 'ORK_CREDENTIAL_UNAVAILABLE' });
    expect(svc.sent).toHaveLength(0);
    // A value that could smuggle a header is not a key.
    const bad = client(svc.fetch, async () => 'abc\r\nx-evil: 1' + 'k'.repeat(20));
    expect((await refusal(bad.resolve(GRAPH, 'x'))).code).toBe('ORK_CREDENTIAL_UNAVAILABLE');
    expect(svc.sent).toHaveLength(0);
  });

  it('validates a request strictly before it is sent', async () => {
    const svc = service(() => ({ status: 500, body: {} }));
    const c = client(svc.fetch);
    const { expectBodyVersion: _v, ...noVersion } = writeArgs();
    expect((await refusal(c.write(GRAPH, 'setBody', noVersion))).code).toBe('ORK_PRECONDITION_REQUIRED');
    expect((await refusal(c.write(GRAPH, 'setBody', writeArgs({ smuggled: 1 })))).code).toBe('ORK_BAD_REQUEST');
    expect(svc.sent).toHaveLength(0);
  });
});

describe('answers pass through as the contract states them', () => {
  it('a committed write returns its receipt and the revision it produced', async () => {
    const svc = service((req) => ({
      status: 200,
      body: successEnvelope({ serviceId: SERVICE, graphId: GRAPH, generation: GEN, revision: REV, receipt: receipt('committed', { affectedIds: [NODE] }), result: { nodeId: NODE, node: node('new text') } }),
    }));
    const answer = await client(svc.fetch).write(GRAPH, 'setBody', writeArgs());
    expect(answer.receipt.state).toBe('committed');
    expect(svc.sent[1]!.body).toMatchObject({ operationId: 'op-0123456789abcdef', expectGeneration: GEN });
  });

  it('a body conflict stays a conflict, carrying the current body and its rejected receipt', async () => {
    const svc = service(() => ({
      status: 409,
      body: failureEnvelope({
        serviceId: SERVICE,
        graphId: GRAPH,
        generation: GEN,
        revision: REV,
        receipt: receipt('rejected', { changed: false, revision: REV, errorCode: 'ORK_BODY_CONFLICT' }),
        error: { code: 'ORK_BODY_CONFLICT', message: 'the body has changed', details: { nodeId: NODE, body: 'theirs', bodyVersion: bodyVersion('theirs') } },
      }),
    }));
    const err = await refusal(client(svc.fetch).write(GRAPH, 'setBody', writeArgs()));
    expect(err.code).toBe('ORK_BODY_CONFLICT');
    expect(err.outcome).toBe('rejected');
    expect(err.details).toMatchObject({ body: 'theirs', bodyVersion: bodyVersion('theirs') });
    expect(err.receipt?.state).toBe('rejected');
  });

  it('a held outcome stays unknown, with its receipt and code', async () => {
    const svc = service(() => ({
      status: 503,
      body: failureEnvelope({
        serviceId: SERVICE,
        graphId: GRAPH,
        generation: GEN,
        receipt: receipt('unknown', { errorCode: 'ORK_RECOVERY_REQUIRED' }),
        error: { code: 'ORK_RECOVERY_REQUIRED', message: 'held', details: { reason: 'outcome-unknown' } },
      }),
    }));
    const err = await refusal(client(svc.fetch).write(GRAPH, 'setBody', writeArgs()));
    expect([err.code, err.outcome, err.operationId, err.receipt?.state]).toEqual(['ORK_RECOVERY_REQUIRED', 'unknown', 'op-0123456789abcdef', 'unknown']);
  });

  it('a write whose answer is lost, redirected, garbled or receiptless is unknown — a read is just refused', async () => {
    for (const answer of [
      'network' as const,
      { status: 302, raw: '' },
      { status: 200, raw: '<html>' },
      { status: 200, body: successEnvelope({ serviceId: SERVICE, graphId: GRAPH, generation: GEN, revision: REV, result: {} }) },
      { status: 200, body: { ...successEnvelope({ serviceId: SERVICE, graphId: GRAPH, generation: GEN, revision: REV, result: {} }), receipt: { ...receipt('committed'), revision: undefined } } },
      { status: 401, body: failureEnvelope({ serviceId: SERVICE, error: { code: 'ORK_UNAUTHENTICATED', message: 'authentication is required' } }) },
    ]) {
      const svc = service(() => answer);
      const err = await refusal(client(svc.fetch).write(GRAPH, 'setBody', writeArgs()));
      expect([err.outcome, err.operationId], JSON.stringify(answer)).toEqual(['unknown', 'op-0123456789abcdef']);
    }
    const lostRead = service(() => 'network');
    const read = await refusal(client(lostRead.fetch).resolve(GRAPH, 'x'));
    expect([read.code, read.outcome]).toEqual(['ORK_UNAVAILABLE', 'refused']);
  });

  it('a refusal before reservation is definite even without a receipt', async () => {
    for (const code of ['ORK_PRECONDITION_REQUIRED', 'ORK_OPERATION_ID_REUSED', 'ORK_CAPABILITY_UNSUPPORTED'] as const) {
      const svc = service(() => ({ status: code === 'ORK_PRECONDITION_REQUIRED' ? 428 : 409, body: failureEnvelope({ serviceId: SERVICE, graphId: GRAPH, error: { code, message: code } }) }));
      const err = await refusal(client(svc.fetch).write(GRAPH, 'setBody', writeArgs()));
      expect([err.code, err.outcome]).toEqual([code, 'refused']);
    }
  });

  it('a stale generation on a read names the current one', async () => {
    const svc = service(() => ({
      status: 409,
      body: failureEnvelope({ serviceId: SERVICE, graphId: GRAPH, error: { code: 'ORK_STALE_GENERATION', message: 'refresh', details: { currentGeneration: 'gen-new-000000' } } }),
    }));
    const err = await refusal(client(svc.fetch).resolve(GRAPH, 'x', GEN));
    expect([err.code, err.details.currentGeneration]).toEqual(['ORK_STALE_GENERATION', 'gen-new-000000']);
  });

  it('receipt lookup answers the durable receipt, and a missing one is not proof of anything', async () => {
    const id = 'op-0123456789abcdef';
    const found = service(() => ({ status: 200, body: successEnvelope({ serviceId: SERVICE, graphId: GRAPH, result: { receipt: receipt('committed') } }) }));
    await expect(client(found.fetch).operationStatus(GRAPH, id)).resolves.toMatchObject({ result: { receipt: { state: 'committed', revision: REV } } });
    expect(found.sent[1]).toMatchObject({ method: 'GET', url: `${ORIGIN}/v1/graphs/${GRAPH}/operations/${id}` });
    const missing = service(() => ({ status: 404, body: failureEnvelope({ serviceId: SERVICE, graphId: GRAPH, error: { code: 'ORK_OPERATION_NOT_FOUND', message: 'none' } }) }));
    expect((await refusal(client(missing.fetch).operationStatus(GRAPH, id))).code).toBe('ORK_OPERATION_NOT_FOUND');
  });

  it('an envelope from another service is refused', async () => {
    const svc = service(() => ({ status: 200, body: successEnvelope({ serviceId: 'svc_someone_else_000', graphId: GRAPH, generation: GEN, revision: REV, result: { node: node() } }) }));
    expect((await refusal(client(svc.fetch).resolve(GRAPH, 'x'))).code).toBe('ORK_SERVICE_MISMATCH');
  });
});
