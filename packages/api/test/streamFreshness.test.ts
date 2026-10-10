import { describe, expect, it } from 'vitest';
import { makeProfile, successEnvelope } from '@ork/core/remote';
import { openGraphStream, type GraphStream } from '../../cli/src/graphBridge.js';
import { RemoteGraphBridge } from '../../../app/src/remote/bridge.js';
import { RemotePlane, PUBLICATION_POLL_MS, remoteKey } from '../../../app/src/remote/plane.js';
import { ManualTimers } from '../../../app/src/remote/fakeNative.js';
import { StreamHub, type StreamConnection, type StreamSource } from '../src/streams.js';
import { AuthorizationGate } from '../src/gate.js';
import type { Authorizer } from '../src/access.js';
import type { Principal } from '../src/credentials.js';
import type { CommittedSnapshot, GraphEventListener } from '../src/authority.js';

// Real Bun sockets and the CLI's framing meet the desktop's real consumer.
// Storage, credentials, status reads and the native relay are synthetic; no
// user's home, keychain, service or graphs are accessed. This runs on Mac too
// (no native service host), but does not exercise Tauri's emit or WebKit rendering.
const SERVICE = 'svc_fixture_0123456789';
const GRAPH = '01J00000000000000000000001';
const OTHER = '01J00000000000000000000002';
const GEN = 'fixture-generation';
const EPOCH = 'e'.repeat(32);
const rev = (n: number) => n.toString(16).padStart(40, '0');
const waitFor = async (check: () => boolean) => {
  const until = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > until) throw new Error('stream condition did not arrive');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe.skipIf(typeof Bun === 'undefined')('large snapshots over a real stream', () => {
  it('delivers later updates, recovers a dropped event without a write, and continues the fresh subscription', async () => {
    const nodes = Array.from({ length: 1550 }, (_, i) => ({
      fm: { id: `01J${String(i + 1).padStart(23, '0')}`, type: 'feature', title: `Synthetic ${i}`, status: 'todo' },
      body: 'Synthetic body. '.repeat(360), derived: { blockers: [] },
    }));
    expect(JSON.stringify(nodes).length).toBeGreaterThan(8_000_000);
    let sequence = 1;
    let snapshot: CommittedSnapshot = { revision: rev(sequence), graph: null as never };
    const listeners = new Map<string, Set<GraphEventListener>>();
    const source: StreamSource = {
      async subscribe(graph, listener) {
        const set = listeners.get(graph) ?? new Set<GraphEventListener>();
        listeners.set(graph, set);
        set.add(listener);
        return { snapshot, generation: GEN, sequence, unsubscribe: () => set.delete(listener) };
      },
      async renderSnapshot(_graph, captured) {
        return { nodes, problems: [], fixtureRevision: captured.revision };
      },
    };
    const commit = () => {
      const previousRevision = snapshot.revision;
      sequence += 1;
      snapshot = { revision: rev(sequence), graph: null as never };
      for (const listener of listeners.get(GRAPH) ?? []) listener.committed({ generation: GEN, sequence, previousRevision, revision: snapshot.revision, snapshot });
    };
    const hub = new StreamHub({ serviceId: SERVICE, epoch: EPOCH, authorizer: { recheck() {} } as unknown as Authorizer, gate: new AuthorizationGate(), source });
    const principal = { actorId: 'fixture-actor', credentialId: 'fixture-key' } as Principal;
    const server = Bun.serve<{ connection?: StreamConnection }>({
      hostname: '127.0.0.1', port: 0,
      fetch(req, host) { if (host.upgrade(req, { data: {} })) return; return new Response(null, { status: 400 }); },
      websocket: {
        open(ws) { ws.data.connection = hub.connect(principal, ws); },
        message(ws, text) { void ws.data.connection?.receive(String(text)); },
        drain(ws) { ws.data.connection?.drain(); },
        close(ws) { ws.data.connection?.terminate(); },
      },
    });
    const profile = makeProfile({ profileId: 'fixture', serviceId: SERVICE, origin: 'https://fixture.invalid', account: 'fixture' });
    const streams = new Map<number, GraphStream>();
    let streamId = 0;
    let listener: ((id: number, line: string) => void) | null = null;
    let drop = false;
    let dropped = 0;
    const requests: string[] = [];
    const native = {
      async request(r: Record<string, unknown>) {
        requests.push(`${r.op}:${r.name}`);
        return { graphId: r.graphId, generation: GEN, revision: snapshot.revision, result: r.name === 'info' ? { config: { types: {}, edgeTypes: [] } } : { acceptedRevision: snapshot.revision, publication: { state: 'pending' }, recovery: { state: 'pending' } } };
      },
      async onStreamLine(fn: typeof listener) { listener = fn; return () => { listener = null; }; },
      async openStream() {
        const id = ++streamId;
        const stream = await openGraphStream({
          profile, lookup: async () => 'fixture-only',
          fetch: async () => ({ status: 200, text: async () => JSON.stringify(successEnvelope({ serviceId: SERVICE, result: { ticket: 'T'.repeat(43), epoch: EPOCH } })) }),
          socket: () => new WebSocket(`ws://127.0.0.1:${server.port}`),
          emit(line) {
            if (line.kind === 'frame' && (line.frame as { type?: string }).type === 'event' && drop) { dropped += 1; return; }
            listener?.(id, JSON.stringify(line));
          },
        });
        streams.set(id, stream);
        return id;
      },
      async sendStream(id: number, frame: unknown) { streams.get(id)!.send(frame); },
      async closeStream(id: number) { streams.get(id)?.close(); },
    };
    const timers = new ManualTimers();
    const recoveries: string[] = [];
    const plane = new RemotePlane(native, new RemoteGraphBridge((r) => native.request(r)), { timers, onRecovery: (_p, why) => { recoveries.push(why); } });
    const key = remoteKey({ serviceId: SERVICE, graphId: GRAPH });
    try {
      await plane.start();
      for (const graphId of [GRAPH, OTHER]) plane.open({ profileId: 'fixture', serviceId: SERVICE, graphId }, null, graphId);
      await waitFor(() => plane.all().every((e) => e.availability === 'live'));
      commit();
      await waitFor(() => plane.entry(key)?.revision === rev(2));
      drop = true;
      commit();
      await waitFor(() => dropped === 1);
      expect(plane.entry(key)?.revision).toBe(rev(2));
      timers.runDelay(PUBLICATION_POLL_MS);
      await waitFor(() => plane.entry(key)?.availability === 'stale');
      drop = false;
      timers.runDelay(250);
      await waitFor(() => plane.entry(key)?.revision === rev(3) && plane.entry(key)?.availability === 'live');
      expect(streamId).toBe(2);
      expect(recoveries).toEqual(['accepted-revision-mismatch']);
      expect(plane.entry(key)!.snapshot!.nodes).toHaveLength(1550);
      commit();
      await waitFor(() => plane.entry(key)?.revision === rev(4));
      expect(requests.every((r) => r.startsWith('read:'))).toBe(true);
    } finally {
      plane.dispose();
      for (const stream of streams.values()) stream.close();
      hub.close();
      server.stop(true);
    }
  }, 30_000);
});
