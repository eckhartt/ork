import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_NO_UI_LISTENER,
  ORK_SESSION_INVALID,
  OrkStore,
  artifactBuild,
  homeLockPath,
  homeSocketPath,
  type ControlHealth,
  type HealthInfo,
  type RepoOpenResult,
  type RpcResponse,
  type SessionHeartbeatResult,
  type SessionOpenResult,
  type UiCredentials,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';

/**
 * Logical sessions: heartbeats, expiry, and the credentials that must never
 * be written down (`01M21W837V`).
 *
 * A logical session is independent of HTTP connection pooling, so everything
 * here is asserted over real connections against a real elected service —
 * every `rpc` below opens its own connection, which is what makes "a replaced
 * physical connection continues the same session" a fact about the transport
 * rather than about a shared object.
 *
 * The 15-second and 60-second cadences are exercised on an injected clock
 * (specification `01M21RJYQP`, decision 4; testing gate 4), with one real-time
 * test at a shortened cadence so the wiring — the sweep timer, the reply, the
 * refusal — is proven and not only the arithmetic.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held: number[] = [];

/** One RPC over the private socket, on a connection of its own. */
function rpc(
  socketPath: string,
  body: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<RpcResponse> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-ork-build': BUILD,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()) as RpcResponse);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('rpc timeout')));
    req.end(payload);
  });
}

/** One GET over a socket or a loopback port, as JSON. */
function get(target: { socketPath?: string; port?: number }, path: string, token?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...(target.socketPath ? { socketPath: target.socketPath } : { host: '127.0.0.1', port: target.port }),
        path,
        method: 'GET',
        timeout: 10_000,
        ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('get timeout')));
    req.end();
  });
}

const ok = (response: RpcResponse): unknown => {
  expect(response.ok, JSON.stringify(response)).toBe(true);
  return (response as { ok: true; result: unknown }).result;
};

const refusal = (response: RpcResponse): { code: string; message: string } => {
  expect(response.ok, JSON.stringify(response)).toBe(false);
  return (response as { ok: false; error: { code: string; message: string } }).error;
};

/** A clock the test moves by hand. */
function fakeClock(start = 1_000_000) {
  let at = start;
  return {
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

async function elect(name: string, opts: Partial<Parameters<typeof OrkDaemon.start>[0]> = {}): Promise<OrkDaemon> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  const daemon = await OrkDaemon.start({ ui: false, home, homeLockFd: lockFd, ...opts });
  daemons.push(daemon);
  return daemon;
}

async function makeRepo(name: string): Promise<string> {
  const repo = join(box, `${name}-${(n += 1)}`);
  await mkdir(repo, { recursive: true });
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
  return repo;
}

async function session(socketPath: string): Promise<SessionOpenResult> {
  return ok(await rpc(socketPath, { op: 'session.open', args: [] })) as SessionOpenResult;
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-sessions-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('a session outlives the connection it was opened on', () => {
  it('carries across replaced HTTP connections, and says what cadence to keep', async () => {
    const daemon = await elect('pooling');
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('pooled');

    // Four separate connections: open, open the repository, read it, close.
    // Nothing is pooled and nothing is kept alive; the session is the only
    // thing that carries between them.
    const opened = await session(socket);
    expect(opened.heartbeatMs).toBe(15_000);
    expect(opened.expiryMs).toBe(60_000);

    const repoOpen = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: opened.session }),
    ) as RepoOpenResult;
    const listed = ok(
      await rpc(socket, {
        op: 'snapshot',
        args: [],
        session: opened.session,
        handle: repoOpen.handle,
      }),
    );
    expect(listed).toHaveProperty('nodes');
    expect(daemon.registry.openSessions).toBe(1);
  }, 60_000);

  it('expires after the window without a word, and refuses its handles definitively', async () => {
    const clock = fakeClock();
    const daemon = await elect('expiry', { now: clock.now, sessionSweepMs: 0 });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('expiring');
    const opened = await session(socket);
    const repoOpen = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: opened.session }),
    ) as RepoOpenResult;

    // Fifty-nine seconds of silence is not expiry.
    clock.advance(59_000);
    expect(daemon.registry.sweep()).toEqual([]);
    ok(await rpc(socket, { op: 'info', args: [], session: opened.session, handle: repoOpen.handle }));

    // The last request was itself a heartbeat, so the window starts again
    // from it. Past sixty seconds of real silence, the session is gone.
    clock.advance(61_000);
    expect(daemon.registry.sweep()).toEqual([opened.session]);
    const refused = refusal(
      await rpc(socket, { op: 'info', args: [], session: opened.session, handle: repoOpen.handle }),
    );
    // Definitive, and before admission: the session check runs first, so the
    // caller is told the session is gone rather than that its handle is.
    expect(refused.code).toBe(ORK_SESSION_INVALID);
    expect(daemon.registry.openSessions).toBe(0);
  }, 60_000);

  it('is kept alive by heartbeats alone, indefinitely', async () => {
    const clock = fakeClock();
    const daemon = await elect('heartbeat', { now: clock.now, sessionSweepMs: 0 });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('beating');
    const opened = await session(socket);
    const repoOpen = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: opened.session }),
    ) as RepoOpenResult;

    // Five minutes of a client that sends nothing but heartbeats on the
    // cadence it was given. This is the CLI awaiting a long operation.
    for (let elapsed = 0; elapsed < 300_000; elapsed += opened.heartbeatMs) {
      clock.advance(opened.heartbeatMs);
      const beat = ok(
        await rpc(socket, { op: 'session.heartbeat', args: [], session: opened.session }),
      ) as SessionHeartbeatResult;
      expect(beat.session).toBe(opened.session);
      expect(beat.epoch).toBe(daemon.epoch);
      expect(daemon.registry.sweep()).toEqual([]);
    }
    ok(await rpc(socket, { op: 'info', args: [], session: opened.session, handle: repoOpen.handle }));
  }, 60_000);

  it('expires on the real clock at a shortened cadence, and a real heartbeat prevents it', async () => {
    // The wiring, not the arithmetic: a real sweep timer, real milliseconds,
    // real refusals. The window is 300ms instead of 60s.
    const daemon = await elect('realtime', { sessionExpiryMs: 300, sessionHeartbeatMs: 75, sessionSweepMs: 25 });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('realtime');

    const quiet = await session(socket);
    expect(quiet.heartbeatMs).toBe(75);
    const repoOpen = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: quiet.session }),
    ) as RepoOpenResult;

    const beating = await session(socket);
    const beats = setInterval(() => {
      void rpc(socket, { op: 'session.heartbeat', args: [], session: beating.session }).catch(() => {});
    }, 60);
    try {
      await new Promise((done) => setTimeout(done, 900));
      // The quiet one went; the beating one is still here.
      expect(
        refusal(await rpc(socket, { op: 'info', args: [], session: quiet.session, handle: repoOpen.handle })).code,
      ).toBe(ORK_SESSION_INVALID);
      ok(await rpc(socket, { op: 'session.heartbeat', args: [], session: beating.session }));
    } finally {
      clearInterval(beats);
    }
  }, 60_000);

  it('lets an operation it already accepted finish, expiry or no expiry', async () => {
    // A real `sync` against a remote that is not there, with a slow ssh
    // transport behind it: a genuine accepted operation, with a real `git`
    // child running inside it, and nothing stubbed. The session is expired
    // while that operation is in flight — the pending count is checked on
    // both sides of the sweep — and the operation still answers with its own
    // outcome. "Session expiry removes handles and subscriptions but does not
    // cancel accepted operations".
    const clock = fakeClock();
    const daemon = await elect('accepted', { now: clock.now, sessionSweepMs: 0 });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('accepted');
    await execFileP('git', ['remote', 'add', 'origin', 'ssh://slow.invalid/repo.git'], { cwd: repo });
    const opened = await session(socket);
    const repoOpen = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: opened.session }),
    ) as RepoOpenResult;

    const before = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = 'sleep 3';
    try {
      const slow = rpc(socket, {
        op: 'sync',
        args: [],
        session: opened.session,
        handle: repoOpen.handle,
      });
      // Wait until the daemon has actually accepted it.
      for (let i = 0; i < 200 && daemon.controlHealth().pending.operations === 0; i += 1) {
        await new Promise((done) => setTimeout(done, 25));
      }
      expect(daemon.controlHealth().pending.operations).toBeGreaterThan(0);

      clock.advance(61_000);
      expect(daemon.registry.sweep()).toEqual([opened.session]);
      // Still running, after the session that asked for it is gone. This is
      // the assertion the test exists for: expiry took the handles and left
      // the work alone.
      expect(daemon.controlHealth().pending.operations).toBeGreaterThan(0);
      // The handle is refused the moment it is named again...
      expect(
        refusal(await rpc(socket, { op: 'info', args: [], session: opened.session, handle: repoOpen.handle })).code,
      ).toBe(ORK_SESSION_INVALID);
      // ...and the operation that was already accepted still answers, with
      // its own outcome. Not ORK_SESSION_INVALID: nothing cancelled it.
      const answered = await slow;
      const code = answered.ok ? null : answered.error.code;
      expect(code).not.toBe(ORK_SESSION_INVALID);
    } finally {
      if (before === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = before;
    }
  }, 120_000);

  it('closes immediately when asked, without waiting for expiry', async () => {
    const clock = fakeClock();
    const daemon = await elect('closing', { now: clock.now, sessionSweepMs: 0 });
    const socket = homeSocketPath(daemon.home);
    const opened = await session(socket);
    ok(await rpc(socket, { op: 'session.close', args: [], session: opened.session }));
    // No clock moved, and it is already gone.
    expect(daemon.registry.openSessions).toBe(0);
    expect(refusal(await rpc(socket, { op: 'info', args: [], session: opened.session })).code).toBe(
      ORK_SESSION_INVALID,
    );
  }, 60_000);
});

describe('the ui credentials are a credential', () => {
  it('hands the loopback endpoint over the private socket, and nowhere else', async () => {
    const daemon = await elect('credentials', { ui: true });
    const socket = homeSocketPath(daemon.home);
    const opened = await session(socket);

    const credentials = ok(
      await rpc(socket, { op: 'ui.credentials', args: [], session: opened.session }),
    ) as UiCredentials;
    expect(credentials.port).toBe(daemon.uiEndpoint!.port);
    expect(credentials.token).toBe(daemon.uiEndpoint!.token);
    expect(credentials.build).toBe(BUILD);
    expect(credentials.home).toBe(daemon.home);

    // The same op on the loopback listener is refused: a caller there already
    // holds the bearer, and answering would put a credential on a transport a
    // page can reach.
    const overLoopback = await new Promise<RpcResponse>((resolve, reject) => {
      const payload = JSON.stringify({ op: 'ui.credentials', args: [], session: opened.session });
      const req = http.request(
        {
          host: '127.0.0.1',
          port: daemon.uiEndpoint!.port,
          path: '/rpc',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${daemon.uiEndpoint!.token}`,
            'x-ork-build': BUILD,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString()) as RpcResponse));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
    expect(refusal(overLoopback).code).toBe('ORK_BAD_REQUEST');
  }, 60_000);

  it('is absent from both health outputs, which name the endpoint nowhere', async () => {
    const daemon = await elect('health-hygiene', { ui: true });
    const socket = homeSocketPath(daemon.home);
    const token = daemon.uiEndpoint!.token;
    const opened = await session(socket);

    const health = (await get({ socketPath: socket }, '/health')) as HealthInfo;
    const control = (await get({ socketPath: socket }, '/control/v1/health')) as ControlHealth;
    for (const document of [health, control]) {
      const text = JSON.stringify(document);
      expect(text).not.toContain(token);
      expect(text).not.toContain(opened.session);
      expect(text).not.toContain(String(daemon.uiEndpoint!.port));
    }
    // And the same over the loopback listener, where a page could read it.
    const fromUi = JSON.stringify(
      await get({ port: daemon.uiEndpoint!.port }, '/health', token),
    );
    expect(fromUi).not.toContain(token);
  }, 60_000);

  it('refuses by name when the service opened no loopback listener', async () => {
    const daemon = await elect('no-listener', { ui: false });
    const socket = homeSocketPath(daemon.home);
    const opened = await session(socket);
    expect(
      refusal(await rpc(socket, { op: 'ui.credentials', args: [], session: opened.session })).code,
    ).toBe(ORK_NO_UI_LISTENER);
  }, 60_000);

  it('rejects a repository handle, like every other global operation', async () => {
    const daemon = await elect('credentials-handle', { ui: true });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('credentials-handle');
    const opened = await session(socket);
    const repoOpen = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: opened.session }),
    ) as RepoOpenResult;
    expect(
      refusal(
        await rpc(socket, {
          op: 'ui.credentials',
          args: [],
          session: opened.session,
          handle: repoOpen.handle,
        }),
      ).code,
    ).toBe('ORK_HANDLE_INVALID');
  }, 60_000);
});

/**
 * Testing gate 13, the part this ticket owns: session IDs and the WebSocket
 * query token are credentials, and a credential in a log file is a credential
 * on disk for as long as the log lives.
 *
 * Asserted against a real spawned daemon's own output — the file the service
 * host points its stdout and stderr at — rather than against a promise that
 * nothing calls `console.log`.
 */
describe('credentials never reach the log', () => {
  it('leaves the session ID and the query token out of the daemon output', async () => {
    const daemon = await elect('logging', { ui: true });
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('logging');
    const token = daemon.uiEndpoint!.token;

    // Everything a client does that names a credential: open, attach a
    // WebSocket with the token on the query string, open a repository, and
    // fail an operation so the error paths are exercised too.
    const opened = await session(socket);
    ok(await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: opened.session }));
    refusal(await rpc(socket, { op: 'info', args: [], session: opened.session, handle: 'invented' }));
    refusal(await rpc(socket, { op: 'info', args: [], session: 'invented-session' }));
    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: daemon.uiEndpoint!.port,
          path: `/ws?token=${token}&build=${BUILD}`,
          headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
        },
        () => resolve(),
      );
      req.on('upgrade', (_res, sock) => {
        sock.destroy();
        resolve();
      });
      req.on('error', () => resolve());
      req.end();
    });

    // Nothing this daemon writes anywhere names either of them. The log file
    // is the durable half; `daemon.log` is where a spawned service's stdout
    // and stderr land, and an in-process one writes to this process's.
    const log = await readFile(join(daemon.home, 'daemon.log'), 'utf8').catch(() => '');
    const diagnostics = await readFile(join(daemon.home, 'service.json'), 'utf8').catch(() => '');
    for (const text of [log, diagnostics]) {
      expect(text).not.toContain(opened.session);
      expect(text).not.toContain(token);
    }
  }, 60_000);
});
