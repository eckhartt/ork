import { afterEach, describe, expect, it } from 'vitest';
import { migratedRefusal, setMigratedCheck } from './connection.js';

/**
 * A legacy (daemon) window never opens a migrated graph's checkout on the
 * local daemon (`01M44WRMWZ`; specification `01M44SZ5ZZ` §8): the CLI's own
 * routing answers, and a check that cannot be answered refuses too.
 */

afterEach(() => setMigratedCheck(null));

describe('the legacy window and migrated checkouts', () => {
  it('opens an unassociated checkout as before', async () => {
    setMigratedCheck(async () => ({ kind: 'local' }));
    expect(await migratedRefusal('/work/plain')).toBeNull();
  });

  it('refuses an associated checkout, naming the graph and the way to edit it', async () => {
    setMigratedCheck(async () => ({ kind: 'remote', profileId: 'htpc', serviceId: 'svc_0123456789abcdef', graphId: '01J00000000000000000000001', origin: 'https://ork.example', checkout: '/work/plans' }));
    const refusal = await migratedRefusal('/work/plans');
    expect(refusal?.code).toBe('ORK_MIGRATED_GRAPH');
    expect(refusal?.message).toMatch(/not opened on the local daemon/);
    expect(refusal?.message).toMatch(/ork remote desktop direct/);
  });

  it('fails closed when the routing cannot be read', async () => {
    setMigratedCheck(async () => {
      throw Object.assign(new Error('association record unreadable'), { code: 'ORK_DEVICE_STATE_INVALID' });
    });
    expect(await migratedRefusal('/work/plans')).toMatchObject({ code: 'ORK_DEVICE_STATE_INVALID', message: expect.stringMatching(/was not opened locally/) });
  });

  it('with no chassis to ask (browser development, the suites) nothing changes', async () => {
    expect(await migratedRefusal('/anything')).toBeNull();
  });
});
