import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_OPS,
  CLIENT_OPS,
  DAEMON_OPS,
  artifactBuild,
  OrkStore,
  serializeNodeFile,
  newUlid,
  type GraphSnapshot,
  type HealthInfo,
  type RepoOpenResult,
  type ServerEvent,
} from '@ork/core';
import { MAX_RPC_BODY_BYTES, OrkDaemon } from '../src/server.js';
import { attachedUi, electDaemon, openSession, releaseHomes } from './fixtures/elected.js';

const execFileP = promisify(execFile);

/**
 * Every ordinary request names the build that sent it, and the daemon refuses
 * one that names another or none (specification `01M21RJYQP`, decision 4). The
 * suite runs as an artifact of the checkout's build, so this is the same
 * manifest the daemon under test resolved — which is exactly the point: a
 * client and a daemon from one build.
 */
const BUILD = artifactBuild().id;
const buildHeaders = { 'x-ork-build': BUILD };

/** A websocket URL that names this build, the way a real client's does. */
const wsSocket = (socketPath: string) => `ws+unix:${socketPath}:/ws?build=${BUILD}`;
const wsLoopback = (port: number, token: string) =>
  `ws://127.0.0.1:${port}/ws?token=${token}&build=${BUILD}`;

let box: string;
let repo: string;
let daemon: OrkDaemon;
/** The logical session and repository handle every request below carries. */
let session: string;
let handle: string;
let registration: string;
let dataDir: string;

/** POST a body to /rpc over the unix socket, status code and all. */
async function postSocket(body: string): Promise<{ status: number; body: any }> {
  const http = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: daemon.socketPath, path: '/rpc', method: 'POST', headers: buildHeaders },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * One request, carrying what every request now carries: the session, and — for
 * anything but a global op — the repository handle it is addressed to.
 */
async function rpc(op: string, args: unknown[] = []): Promise<any> {
  // `zoom` left this list with the follow ticket: it is handle-requiring now,
  // because "explicit zoom carries the CLI's repository handle and full
  // resolved node ID" (specification `01M21RJYQP`, decision 8).
  const global = ['tethers', 'ui.credentials'].includes(op);
  return (
    await postSocket(
      JSON.stringify({ op, args, session, ...(global ? {} : { handle }) }),
    )
  ).body;
}

/**
 * A request written byte for byte. Node's HTTP client sanitizes the targets
 * these tests are about, and llhttp on the server side accepts them, so the
 * only way to send one is to speak the protocol directly.
 */
function raw(
  to: { port: number } | { socketPath: string },
  requestLine: string,
  headers = '',
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket =
      'port' in to ? net.connect(to.port, '127.0.0.1') : net.connect(to.socketPath);
    socket.on('connect', () =>
      socket.write(`${requestLine}\r\nHost: 127.0.0.1\r\n${headers}Connection: close\r\n\r\n`),
    );
    let data = '';
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(data);
    }, 2000);
    socket.on('data', (chunk: Buffer) => (data += chunk.toString()));
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(data);
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Poll until a condition holds, or say what we were waiting for. */
async function until(what: string, ready: () => Promise<boolean>, ms = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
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
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-daemon-')));
  repo = join(box, 'repo');
  await mkdir(repo);
  // Point this suite's daemon at an atc socket nothing serves: on a developer
  // machine running atc, the default path connects to the REAL fleet from
  // inside the test, and live event traffic under full-sweep load has tipped
  // timing-sensitive assertions here.
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
  daemon = await electDaemon(join(box, 'home'), { ui: true });
  // The two round trips a client makes before any command: a session on the
  // service, and a handle on the repository this suite means.
  session = await openSession(daemon);
  const opened = (
    await postSocket(
      JSON.stringify({ op: 'repo.open', args: [{ checkout: repo }], session }),
    )
  ).body as { ok: boolean; result: RepoOpenResult; error?: { message: string } };
  if (!opened.ok) throw new Error(opened.error!.message);
  handle = opened.result.handle;
  registration = opened.result.registration.id;
  dataDir = opened.result.info.dataDir;
}, 60_000);

afterAll(async () => {
  await daemon.stop();
  releaseHomes();
  await rm(box, { recursive: true, force: true });
});

describe('OrkDaemon', () => {
  it('answers health and rejects unknown ops', async () => {
    expect((await rpc('nope' as never)).error.code).toBe('ORK_BAD_REQUEST');
  });

  it('serves the full client surface over the unix socket', async () => {
    const created = await rpc('create', [{ type: 'feature', title: 'From socket', status: 'active' }]);
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const snap = await rpc('snapshot');
    expect(snap.result.nodes.map((n: any) => n.fm.id)).toContain(created.result.fm.id);
    const err = await rpc('setStatus', [created.result.fm.id, 'bogus']);
    expect(err.ok).toBe(false);
    expect(err.error.code).toBe('ORK_VALIDATION');
  });

  /**
   * The webview renders session records read-only, but /rpc is reachable
   * without it. The store's guard is what makes both transports answer the
   * same way, so the refusal is asserted here on the wire, not just in core.
   */
  it('refuses to rewrite an app-authored record over /rpc', async () => {
    const target = await rpc('create', [{ type: 'feature', title: 'RPC target', status: 'active' }]);
    const record = await rpc('create', [
      {
        type: 'session',
        title: 'session: RPC target',
        status: 'closed',
        parent: target.result.fm.id,
        body: 'Closed out over RPC.',
      },
    ]);
    expect(record.ok, JSON.stringify(record)).toBe(true);
    const id = record.result.fm.id;

    const rewrites: [string, unknown[]][] = [
      ['setBody', [id, 'rewrote the audit record']],
      ['setTitle', [id, 'never happened']],
      ['retype', [id, 'doc']],
    ];
    for (const [op, args] of rewrites) {
      const refused = await rpc(op, args);
      expect(refused.ok, op).toBe(false);
      expect(refused.error.code, op).toBe('ORK_FROZEN');
      expect(refused.error.message, op).toMatch(/app-authored/);
    }

    // Archiving one is triage, not a rewrite, and stays available — and it no
    // longer overwrites the one status a session record is allowed to hold.
    const archived = await rpc('archive', [id]);
    expect(archived.result.fm.archived).toBe(true);
    expect(archived.result.fm.status).toBe('closed');
    expect(archived.result.derived.archived).toBe(true);
    // Restore rides the same wire, which is the whole reason it is an op and
    // not a flag some client sets for itself.
    const restored = await rpc('restore', [id]);
    expect(restored.result.fm.archived).toBeUndefined();
    expect(restored.result.fm.status).toBe('closed');

    // Nor can a hand-written node be retyped into the app's provenance.
    const doc = await rpc('create', [{ type: 'doc', title: 'fake close-out' }]);
    const forged = await rpc('retype', [doc.result.fm.id, 'session']);
    expect(forged.ok).toBe(false);
    expect(forged.error.code).toBe('ORK_FROZEN');
  });

  it('refuses to start without the home lock it would have to hold', async () => {
    // The one shape of daemon there is. A process that has won nothing cannot
    // serve a graph, and the refusal names how one is started.
    await expect(OrkDaemon.start({ home: join(box, 'home'), ui: false })).rejects.toThrow(
      /--home-lock-fd/,
    );
  });

  /**
   * The activity feed's one daemon requirement: a bounded, read-only log RPC
   * returning hash + ISO timestamp + raw subject, newest first. Same error
   * shape as every other op; no write surface anywhere near it.
   */
  it('serves the bounded activity log over /rpc', async () => {
    const made = await rpc('create', [{ type: 'feature', title: 'Feed fodder' }]);
    expect(made.ok, JSON.stringify(made)).toBe(true);

    const log = await rpc('activityLog', [10]);
    expect(log.ok).toBe(true);
    expect(log.result.length).toBeGreaterThan(0);
    expect(log.result.length).toBeLessThanOrEqual(10);
    // Newest first: the create this test just made is at the top.
    expect(log.result[0].subject).toBe(`node: create ${made.result.fm.id} feed-fodder`);
    for (const entry of log.result) {
      expect(entry.hash).toMatch(/^[0-9a-f]{40}$/);
      expect(Number.isNaN(Date.parse(entry.timestamp))).toBe(false);
      expect(typeof entry.subject).toBe('string');
    }

    // The bound is validated like any other bad argument — the daemon's
    // ordinary error shape, not a transport failure.
    const bad = await rpc('activityLog', [0]);
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe('ORK_VALIDATION');
    const huge = await rpc('activityLog', [100_000]);
    expect(huge.ok).toBe(false);
    expect(huge.error.code).toBe('ORK_VALIDATION');

    // The create above scheduled a debounced broadcast; let it fire before the
    // next test registers a graph listener, or that test's first event is this
    // test's stale snapshot.
    await new Promise((resolve) => setTimeout(resolve, 250));
  });

  it('acknowledges an attach, snapshots the subscription, then events it', async () => {
    // The whole opening of a client connection: attach, subscribe, snapshot,
    // and an event in sequence after it. There is no `hello` — this service
    // serves many repositories and says nothing about one until a client names
    // a session and a handle.
    const ws = new WebSocket(wsSocket(daemon.socketPath));
    await new Promise<void>((resolve) => ws.once('open', resolve));
    const attached = nextEvent(ws, 'session.attached');
    ws.send(JSON.stringify({ type: 'session.attach', session }));
    const ack = (await attached) as Extract<ServerEvent, { type: 'session.attached' }>;
    expect(ack.build).toBe(BUILD);

    const snapshot = nextEvent(ws, 'repo.snapshot');
    ws.send(JSON.stringify({ type: 'subscribe', id: 's1', handle }));
    const first = (await snapshot) as Extract<ServerEvent, { type: 'repo.snapshot' }>;
    expect(first.info.branch).toBe('orchestrator');

    const changed = nextEvent(ws, 'repo.event');
    await rpc('create', [{ type: 'doc', title: 'Broadcast me' }]);
    const event = (await changed) as Extract<ServerEvent, { type: 'repo.event' }>;
    expect(event.sequence).toBeGreaterThan(first.sequence);
    expect(event.snapshot.nodes.some((n) => n.fm.title === 'Broadcast me')).toBe(true);
    ws.close();
  });

  it('watches the worktree: hand edits reach a subscription without an RPC', async () => {
    const ws = new WebSocket(wsSocket(daemon.socketPath));
    await new Promise<void>((resolve) => ws.once('open', resolve));
    const attached = nextEvent(ws, 'session.attached');
    ws.send(JSON.stringify({ type: 'session.attach', session }));
    await attached;
    const snapshot = nextEvent(ws, 'repo.snapshot');
    ws.send(JSON.stringify({ type: 'subscribe', id: 's2', handle }));
    await snapshot;

    const changed = nextEvent(ws, 'repo.event', 20_000);
    const id = newUlid();
    await writeFile(
      join(dataDir, 'nodes', `${id}-hand-edit.md`),
      serializeNodeFile({ id, type: 'doc', title: 'Hand edit', status: 'planned' }, 'External write.'),
    );
    const event = (await changed) as Extract<ServerEvent, { type: 'repo.event' }>;
    expect(event.snapshot.nodes.some((n) => n.fm.id === id)).toBe(true);
    ws.close();
  }, 30_000);

  it('guards the loopback UI listener with the bearer token', async () => {
    const { port, token } = daemon.uiEndpoint!;
    const bad = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      body: JSON.stringify({ op: 'snapshot', args: [], session, handle }),
    });
    expect(bad.status).toBe(401);
    const good = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, ...buildHeaders },
      body: JSON.stringify({ op: 'snapshot', args: [], session, handle }),
    });
    const body = (await good.json()) as { ok: boolean; result: GraphSnapshot };
    expect(body.ok).toBe(true);
  });
});

/**
 * `ork zoom` — the one navigation command, and the exchange behind it.
 *
 * It stopped being a broadcast with the follow ticket (`01M21W893A`): it names
 * a navigation, goes to one window, and waits for that window to say what it
 * did. What is asserted here is the exchange at the client boundary; who
 * receives it, and what happens when nobody answers, is `navigation.test.ts`.
 */
describe('zoom', () => {
  /**
   * A webview, as far as the daemon can tell: a stream attached on the UI
   * listener, answering every navigation it is sent.
   *
   * Attached, not merely connected — a socket that has named no session is not
   * a window, and navigation goes to streams.
   */
  async function openWebview(
    answer: 'navigated' | 'refused' | 'invalid' = 'navigated',
    reason: string | null = null,
  ): Promise<{ ws: WebSocket; commands: Extract<ServerEvent, { type: 'navigate' }>[] }> {
    const commands: Extract<ServerEvent, { type: 'navigate' }>[] = [];
    const box: { ws: WebSocket | null } = { ws: null };
    const { ws } = await attachedUi(daemon, (event) => {
      if (event.type !== 'navigate') return;
      commands.push(event);
      box.ws?.send(
        JSON.stringify({ type: 'navigation.result', navigation: event.navigation, outcome: answer, reason }),
      );
    });
    box.ws = ws;
    return { ws, commands };
  }

  const closed = (ws: WebSocket): Promise<void> =>
    new Promise((resolve) => {
      ws.on('close', () => resolve());
      ws.close();
    });

  it('refuses with ORK_NO_UI when no webview is attached', async () => {
    // A subscriber on the UNIX socket is not a window. This is the case the
    // code exists for: a navigation sent to it would be a zoom into a void
    // that the CLI then reported as a success. Nothing is launched either.
    const worker = new WebSocket(wsSocket(daemon.socketPath));
    await new Promise<void>((resolve) => worker.once('open', resolve));
    const attached = nextEvent(worker, 'session.attached');
    worker.send(JSON.stringify({ type: 'session.attach', session: await openSession(daemon) }));
    await attached;
    const refused = await rpc('zoom', ['01ZOOMNOBODYISWATCHING00']);
    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe('ORK_NO_UI');
    await closed(worker);
  });

  it('names a navigation, a registration and a checkout, and answers with the window’s result', async () => {
    const { ws, commands } = await openWebview();
    const answer = await rpc('zoom', ['01ZOOMTHISONE00000000000', false]);
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    expect(commands).toHaveLength(1);
    const command = commands[0]!;
    expect(command.id).toBe('01ZOOMTHISONE00000000000');
    expect(command.form).toBe('plain');
    // The registration comes off the handle: a node ID is not an identity, and
    // a window told to navigate to a bare one would have to guess the graph.
    expect(command.registration).toBe(registration);
    expect(command.checkout).toBe(repo);
    expect(answer.result).toEqual({
      navigation: command.navigation,
      outcome: 'navigated',
      reason: null,
    });
    await closed(ws);
  });

  it('forwards --new-tab as the form, untouched', async () => {
    // Decision `01m12qxf1r` §6, in decision 4's vocabulary. The daemon knows
    // which window to ask; it does not know what a tab or a neighbourhood is,
    // and every argument it passes through unread is a ruling it cannot fall
    // out of step with.
    const { ws, commands } = await openWebview();
    const answer = await rpc('zoom', ['01ZOOMINATABOFITSOWN0000', true]);
    expect(answer.ok).toBe(true);
    expect(commands[0]!.form).toBe('new-tab');
    await closed(ws);
  });

  it('defaults the flag to a plain form when the caller omits it', async () => {
    // The op shipped before the flag did, so an older CLI posts one argument.
    // A plain zoom is what it meant, and refusing it would be the daemon
    // breaking a command that is not wrong.
    const { ws, commands } = await openWebview();
    expect((await rpc('zoom', ['01ZOOMWITHNOFLAGATALL000'])).ok).toBe(true);
    expect(commands[0]!.form).toBe('plain');
    await closed(ws);
  });

  it('passes a refusal back rather than reporting a move nobody made', async () => {
    // The window's three answers are the window's. A refusal reported as a
    // success is exactly what the delivery count could not tell apart, and
    // the reason it was replaced.
    const { ws } = await openWebview('refused', 'that repository is unavailable');
    const answer = await rpc('zoom', ['01ZOOMINTOAGONEREPO00000']);
    expect(answer.ok).toBe(true);
    expect(answer.result.outcome).toBe('refused');
    expect(answer.result.reason).toBe('that repository is unavailable');
    await closed(ws);
  });

  it('passes an invalid target back the same way', async () => {
    const { ws } = await openWebview('invalid', "that repository's graph does not hold it");
    const answer = await rpc('zoom', ['01ZOOMATAVANISHEDNODE000']);
    expect(answer.result.outcome).toBe('invalid');
    await closed(ws);
  });

  it('rejects a new-tab flag that is not a boolean', async () => {
    const { ws } = await openWebview();
    const bad = await rpc('zoom', ['01ZOOMWITHAJUNKFLAG00000', 'yes']);
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe('ORK_BAD_REQUEST');
    await closed(ws);
  });

  it('stops finding a webview that went away', async () => {
    const { ws } = await openWebview();
    expect((await rpc('zoom', ['01ZOOMSTILLHERE000000000'])).ok).toBe(true);
    await closed(ws);
    // The close has to have reached the server, not just the client.
    await until('the daemon to drop the closed webview', async () =>
      (await rpc('zoom', ['01ZOOMGONENOW00000000000'])).error?.code === 'ORK_NO_UI',
    );
  });

  it('rejects a zoom with no id', async () => {
    const { ws } = await openWebview();
    const bad = await rpc('zoom', []);
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe('ORK_BAD_REQUEST');
    await closed(ws);
  });

  it('refuses a zoom that names no handle — the registration comes off one', async () => {
    const { ws } = await openWebview();
    const bare = (
      await postSocket(
        JSON.stringify({ op: 'zoom', args: ['01ZOOMWITHNOHANDLE000000'], session }),
      )
    ).body as { ok: boolean; error: { code: string } };
    expect(bare.ok).toBe(false);
    expect(bare.error.code).toBe('ORK_HANDLE_INVALID');
    await closed(ws);
  });
});

describe('/health', () => {
  it('stays open on the unix socket, so a liveness probe needs no token', async () => {
    const { daemonAlive } = await import('./fixtures/alive.js');
    expect(await daemonAlive(daemon.socketPath)).toBe(true);
  });

  it('needs the token on the loopback listener', async () => {
    const { port, token } = daemon.uiEndpoint!;
    const anonymous = await fetch(`http://127.0.0.1:${port}/health`);
    expect(anonymous.status).toBe(401);
    // Nothing about the repo leaks to a page that never had the token.
    const refused = (await anonymous.json()) as any;
    expect(refused).not.toHaveProperty('pid');
    expect(refused).not.toHaveProperty('branch');

    const authorized = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(authorized.status).toBe(200);
    // The service serves no single branch: its repositories arrive through
    // `repo.open`, each with its own. Empty is "ask a handle".
    expect(((await authorized.json()) as any).branch).toBe('');
  });

  /**
   * The version handshake. `ops` is the daemon's own op tables rather than a
   * protocol number precisely so this test cannot go stale: adding an op to
   * core adds it here, and a CLI computes the mismatch instead of trusting a
   * number somebody has to remember to bump.
   */
  it('advertises the build, the script that spawned it, and every op it speaks', async () => {
    const { port, token } = daemon.uiEndpoint!;
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const health = (await res.json()) as HealthInfo;
    expect(health.build).toBe(BUILD);
    expect(health.manifest.id).toBe(BUILD);
    // Under vitest argv[1] is the runner, not main.js — the contract is that
    // the daemon reports the script it is running, whatever that is.
    expect(health.script).toBe(process.argv[1]);
    expect(health.ops).toEqual([...ALL_OPS]);
    for (const op of [...CLIENT_OPS, ...DAEMON_OPS]) expect(health.ops).toContain(op);
  });

  it('still answers a CORS preflight without auth', async () => {
    const { port } = daemon.uiEndpoint!;
    const preflight = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:1421' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');
  });
});

describe('/rpc body cap', () => {
  it('refuses an oversized body on both transports and keeps serving', async () => {
    const huge = 'x'.repeat(MAX_RPC_BODY_BYTES + 1024);

    const overSocket = await postSocket(huge);
    expect(overSocket.status).toBe(413);
    expect(overSocket.body.error.code).toBe('ORK_TOO_LARGE');

    const { port, token } = daemon.uiEndpoint!;
    const overTcp = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...buildHeaders,
      },
      body: huge,
    });
    expect(overTcp.status).toBe(413);
    expect(((await overTcp.json()) as any).error.code).toBe('ORK_TOO_LARGE');

    expect((await rpc('info')).ok).toBe(true);
  });

  it('accepts a body under the cap', async () => {
    const body = 'y'.repeat(MAX_RPC_BODY_BYTES - 1024);
    const answer = await postSocket(JSON.stringify({ op: 'setBody', args: ['nope', body] }));
    expect(answer.status).toBe(200);
    // Refused for the reason the op itself gives, never for its size.
    expect(answer.body.error.code).not.toBe('ORK_TOO_LARGE');
  });
});

/**
 * Targets llhttp forwards and the WHATWG URL parser refuses. Unguarded, each
 * one is an uncaughtException on the front of the request path — pre-auth, and
 * fatal to the process serving every other client.
 */
const MALFORMED_TARGETS = ['//[', '/\\', '//%5B'];

describe('malformed request targets', () => {
  it('answers 400 on the loopback listener and keeps serving', async () => {
    const { port } = daemon.uiEndpoint!;
    for (const target of MALFORMED_TARGETS) {
      const response = await raw({ port }, `GET ${target} HTTP/1.1`);
      expect(response, target).toMatch(/^HTTP\/1\.1 400 /);
    }
    expect((await rpc('info')).ok).toBe(true);
  });

  it('answers 400 on the unix socket and keeps serving', async () => {
    for (const target of MALFORMED_TARGETS) {
      const response = await raw({ socketPath: daemon.socketPath }, `GET ${target} HTTP/1.1`);
      expect(response, target).toMatch(/^HTTP\/1\.1 400 /);
    }
    expect((await rpc('info')).ok).toBe(true);
  });

  it('refuses a websocket upgrade with one and keeps serving', async () => {
    const { port } = daemon.uiEndpoint!;
    const upgrade =
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
      'Sec-WebSocket-Version: 13\r\n';
    for (const target of MALFORMED_TARGETS) {
      const response = await raw({ port }, `GET ${target} HTTP/1.1`, upgrade);
      expect(response, target).toMatch(/^HTTP\/1\.1 400 /);
    }
    expect((await rpc('info')).ok).toBe(true);
  });
});
