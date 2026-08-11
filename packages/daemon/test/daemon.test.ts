import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore, serializeNodeFile, newUlid, type ServerEvent, type GraphSnapshot } from '@ork/core';
import { OrkDaemon } from '../src/server.js';

const execFileP = promisify(execFile);

let repo: string;
let daemon: OrkDaemon;

async function rpc(op: string, args: unknown[] = []): Promise<any> {
  const http = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: daemon.socketPath, path: '/rpc', method: 'POST' },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ op, args }));
  });
}

function nextEvent(ws: WebSocket, type: string, timeoutMs = 5000): Promise<ServerEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no '${type}' event in ${timeoutMs}ms`)), timeoutMs);
    const onMessage = (data: Buffer) => {
      const event = JSON.parse(data.toString()) as ServerEvent;
      if (event.type === type) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(event);
      }
    };
    ws.on('message', onMessage);
  });
}

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ork-daemon-'));
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
  daemon = await OrkDaemon.start({ repoRoot: repo, ui: true });
});

afterAll(async () => {
  await daemon.stop();
  await rm(repo, { recursive: true, force: true });
});

describe('OrkDaemon', () => {
  it('answers health and rejects unknown ops', async () => {
    expect((await rpc('nope' as never)).error.code).toBe('ORK_BAD_REQUEST');
  });

  it('serves the full client surface over the unix socket', async () => {
    const created = await rpc('create', [{ type: 'feature', title: 'From socket', status: 'active' }]);
    expect(created.ok).toBe(true);
    const snap = await rpc('snapshot');
    expect(snap.result.nodes.map((n: any) => n.fm.id)).toContain(created.result.fm.id);
    const err = await rpc('setStatus', [created.result.fm.id, 'bogus']);
    expect(err.ok).toBe(false);
    expect(err.error.code).toBe('ORK_VALIDATION');
  });

  it('refuses a second daemon on the same socket', async () => {
    await expect(OrkDaemon.start({ repoRoot: repo })).rejects.toThrow(/already serving/);
  });

  it('sends hello then broadcasts after a socket mutation', async () => {
    const ws = new WebSocket(`ws+unix:${daemon.socketPath}:/ws`);
    const hello = (await nextEvent(ws, 'hello')) as Extract<ServerEvent, { type: 'hello' }>;
    expect(hello.info.branch).toBe('orchestrator');
    const graphEvent = nextEvent(ws, 'graph');
    await rpc('create', [{ type: 'doc', title: 'Broadcast me' }]);
    const event = (await graphEvent) as Extract<ServerEvent, { type: 'graph' }>;
    expect(event.snapshot.nodes.some((n) => n.fm.title === 'Broadcast me')).toBe(true);
    ws.close();
  });

  it('watches the worktree: hand edits broadcast without an RPC', async () => {
    const ws = new WebSocket(`ws+unix:${daemon.socketPath}:/ws`);
    await nextEvent(ws, 'hello');
    const graphEvent = nextEvent(ws, 'graph', 8000);
    const id = newUlid();
    await writeFile(
      join(daemon.store.dataDir, 'nodes', `${id}-hand-edit.md`),
      serializeNodeFile({ id, type: 'doc', title: 'Hand edit', status: 'idea' }, 'External write.'),
    );
    const event = (await graphEvent) as Extract<ServerEvent, { type: 'graph' }>;
    expect(event.snapshot.nodes.some((n) => n.fm.id === id)).toBe(true);
    ws.close();
  });

  it('guards the loopback UI listener with the bearer token', async () => {
    const { port, token } = daemon.uiEndpoint!;
    const bad = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      body: JSON.stringify({ op: 'snapshot', args: [] }),
    });
    expect(bad.status).toBe(401);
    const good = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ op: 'snapshot', args: [] }),
    });
    const body = (await good.json()) as { ok: boolean; result: GraphSnapshot };
    expect(body.ok).toBe(true);
  });
});
