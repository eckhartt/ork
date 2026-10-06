import { describe, expect, it } from 'vitest';
import { RemoteClient, parseEnvelope, type RemoteFetch } from '@ork/core/remote';
import { serviceHostPath } from '@ork/core';
import { ADMIN, GIT, admin, peek } from './recoveryFixture.js';
import { REF, acceptedOf, edit, pubFixture, remoteHead, settle, type PubFixture } from './publicationFixture.js';
import { RECOVERY_REF, catchUp, cpFixture, create, sync as cpSync } from './checkpointFixture.js';
import { stop } from './recoveryFixture.js';

/**
 * Read-only publication status (owner ruling D3 in ticket `01M44WRMWZ`;
 * specification `01M44SZ5ZZ` §11: "read-only clients may inspect safe
 * publication status").
 *
 * Over a real managed service with publication configured to a disposable
 * local bare remote: `publicationStatus` answers to a read-only key; it
 * reports accepted, published and recoverable as separate facts and moves
 * with publication; it reserves, journals, audits, commits, schedules and
 * wakes nothing; it is graph-scoped (another graph, a suspended graph and a
 * revoked key refuse); and RemoteClient negotiates it like any read.
 */

const READY = process.platform === 'linux' && serviceHostPath() !== null && GIT !== null;

function counts(f: PubFixture): { journal: number; audit: number; recoveryNeeded: number; publicationTarget: string | null } {
  return peek(f.roots, (db) => ({
    journal: Number((db.query('select count(*) as n from operation_journal').get() as { n: number | bigint }).n),
    audit: Number((db.query('select count(*) as n from audit_event').get() as { n: number | bigint }).n),
    recoveryNeeded: Number((db.query("select coalesce(max(needed), 0) as n from recovery_sequence where scope = ?").get(`graph:${f.graphId}`) as { n: number | bigint }).n),
    publicationTarget: ((db.query('select target_revision as t from graph_publication where graph_id = ?').get(f.graphId) as { t: string | null } | null)?.t) ?? null,
  }));
}

async function http(f: PubFixture, token: string, body: Record<string, unknown> = {}, graphId = f.graphId): Promise<{ status: number; env: any }> {
  const res = await fetch(`${f.service.http.url}/v1/graphs/${graphId}/operations/publicationStatus`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const env = JSON.parse(await res.text());
  parseEnvelope(env, 'strict');
  return { status: res.status, env };
}

describe.skipIf(!READY)('publication status for readers', () => {
  it('a read-only key sees accepted, published and recoverable separately, as publication moves — and the read changes nothing', async () => {
    const f = await pubFixture();
    await edit(f);
    const accepted = acceptedOf(f);
    const before = counts(f);
    const pending = await http(f, f.reader.token);
    expect(pending.status).toBe(200);
    expect(pending.env).toMatchObject({ ok: true, graphId: f.graphId, revision: accepted });
    expect(pending.env.receipt).toBeUndefined();
    expect(pending.env.result.acceptedRevision).toBe(accepted);
    expect(pending.env.result.publication).toMatchObject({ ref: REF, acceptedRevision: accepted, targetRevision: accepted, upToDate: false });
    expect(['pending', 'retrying']).toContain(pending.env.result.publication.state);
    expect(pending.env.result.recovery).toHaveProperty('state');
    // Reading it, repeatedly, records nothing and requests no catch-up.
    for (let i = 0; i < 3; i += 1) await http(f, f.reader.token);
    expect(counts(f)).toEqual(before);
    expect(remoteHead(f)).toBeNull();

    // The worker publishes on its own schedule; the read then reports it — still a read.
    f.clock.advance(5_000);
    await settle(f);
    expect(remoteHead(f)).toBe(accepted);
    const published = await http(f, f.reader.token);
    expect(published.env.result.publication).toMatchObject({ state: 'published', publishedRevision: accepted, upToDate: true });
    expect(counts(f).journal).toBe(before.journal);
  });

  it('is graph-scoped: an unregistered graph, a suspended graph and a revoked key refuse, with no status leaked', async () => {
    const f = await pubFixture();
    const other = '01K00000000000000000000NOP';
    const missing = await http(f, f.reader.token, {}, other);
    expect(missing.env.ok).toBe(false);
    expect(missing.env.result).toBeUndefined();
    // The same refusal any read of an unregistered graph gets.
    const snapshot = await fetch(`${f.service.http.url}/v1/graphs/${other}/operations/snapshot`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.reader.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(missing.env.error.code).toBe(JSON.parse(await snapshot.text()).error.code);
    expect(missing.status).toBe(snapshot.status);

    await f.service.registry.disconnect(ADMIN, { graph: f.graphId });
    const suspended = await http(f, f.reader.token);
    expect(suspended.env.error.code).toBe('ORK_GRAPH_SUSPENDED');
    expect(JSON.stringify(suspended.env)).not.toContain(REF);
    await f.service.registry.reconnect(ADMIN, { graph: f.graphId });

    await admin(f.roots, 'keys.revoke', { key: 'reader' });
    const revoked = await http(f, f.reader.token);
    expect(revoked.env.error.code).toBe('ORK_UNAUTHENTICATED');
  });

  it('RemoteClient negotiates and reads it like any graph read', async () => {
    const f = await pubFixture();
    const fetcher: RemoteFetch = (url, init) => fetch(url.replace('https://ork.fixture.invalid', f.service.http.url), init as RequestInit) as never;
    const client = new RemoteClient({ origin: 'https://ork.fixture.invalid', serviceId: f.service.managed.serviceId, credential: async () => f.reader.token, fetch: fetcher });
    expect((await client.capabilities()).operations).toContain('publicationStatus');
    const answer = await client.read<{ publication: { state: string } }>(f.graphId, 'publicationStatus', {});
    expect(answer).toMatchObject({ graphId: f.graphId, revision: acceptedOf(f) });
    expect(answer.result.publication.state).toBe('idle');
  });
});

describe.skipIf(!READY)('the recovery half is health only (review M1: recovery metadata is private)', () => {
  it("a reader sees the last recoverable checkpoint's sequence, revision and time — never the private repository, ref, checkpoint IDs or commits", async () => {
    const f = await cpFixture();
    await create(f, f.a);
    await catchUp(f, f.a);
    const full = f.service.checkpointer.status(f.a.graphId);
    expect(full).toMatchObject({ state: 'covered', upToDate: true, target: { repositoryId: f.a.recoveryRepositoryId, ref: RECOVERY_REF } });
    const manifestCommit = full.lastRecoverable!.manifestCommit;
    const checkpointId = full.lastRecoverable!.checkpointId;
    const journal = () => peek(f.roots, (db) => Number((db.query('select count(*) as n from operation_journal').get() as { n: number | bigint }).n));
    const before = journal();
    const res = await fetch(`${f.service.http.url}/v1/graphs/${f.a.graphId}/operations/publicationStatus`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.reader.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    const text = await res.text();
    const env = JSON.parse(text);
    expect(env.ok).toBe(true);
    expect(env.result.recovery).toEqual({
      state: 'covered',
      upToDate: true,
      failures: 0,
      ...(full.lastAttemptAt === undefined ? {} : { lastAttemptAt: full.lastAttemptAt }),
      lastRecoverable: { sequence: full.lastRecoverable!.sequence, revision: full.lastRecoverable!.revision, at: full.lastRecoverable!.at },
    });
    for (const secret of [f.a.recoveryRepositoryId, RECOVERY_REF, manifestCommit, checkpointId, 'plans-recovery']) {
      expect(text, secret).not.toContain(secret);
    }
    expect(journal()).toBe(before);
    // The write that requests catch-up keeps its full answer for writers.
    const synced = await cpSync(f, f.a);
    expect((synced.result as { recovery: Record<string, unknown> }).recovery).toHaveProperty('target');
    await stop(f.service);
  });
});
