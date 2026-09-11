import { execFile } from 'node:child_process';
import http from 'node:http';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { artifactBuild, homeLockPath, type HealthInfo, type ServerEvent } from '@ork/core';
import { BUILD_HEADER, BUILD_PARAM, OrkDaemon } from '../src/server.js';

/**
 * The build handshake at the daemon's own boundary.
 *
 * The rule is exact equality: artifacts of one build work together and
 * artifacts of two do not (specification `01M21RJYQP`, decision 4). There is no
 * compatibility window, no capability negotiation, and no version ordering —
 * so every case here is about what a *different* build is told, and about the
 * two controls that stay available when it is told it.
 *
 * The daemon under test resolves the checkout's manifest, exactly as the CLI
 * and the webview do, so `MINE` below is genuinely this build and not a stub.
 */

const execFileP = promisify(execFile);

const MINE = artifactBuild().id;
const THEIRS = '11111111-2222-4333-8444-555555555555';

let box: string;
let daemon: OrkDaemon;
let lockFd: number;

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-build-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
  const home = join(box, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  lockFd = openSync(homeLockPath(home), 'a', 0o600);
  daemon = await OrkDaemon.start({ ui: true, home, homeLockFd: lockFd });
});

afterAll(async () => {
  await daemon.stop();
  closeSync(lockFd);
  await rm(box, { recursive: true, force: true });
});

/**
 * POST an op over the unix socket, naming `build` — or naming none at all.
 *
 * `session.open` is the op, because the handshake happens *before* a session
 * is required: a client of the wrong build must be told which build it is,
 * rather than that it has no session.
 */
function post(
  build: string | null,
  op = 'session.open',
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (build !== null) headers[BUILD_HEADER] = build;
    const req = http.request(
      { socketPath: daemon.socketPath, path: '/rpc', method: 'POST', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ op, args: [] }));
  });
}

/**
 * The first frame on a websocket attach naming `build`.
 *
 * With `send`, the frame to write once the socket is open — because a socket
 * that passes the handshake says nothing until it is asked something. Without
 * one, the only frame that can arrive is the refusal.
 */
function firstFrame(build: string | null, send?: unknown): Promise<ServerEvent> {
  const query = build === null ? '' : `?${BUILD_PARAM}=${encodeURIComponent(build)}`;
  const ws = new WebSocket(`ws+unix:${daemon.socketPath}:/ws${query}`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no frame')), 5000);
    if (send !== undefined) ws.on('open', () => ws.send(JSON.stringify(send)));
    ws.on('message', (data) => {
      clearTimeout(timer);
      ws.close();
      resolve(JSON.parse(data.toString()) as ServerEvent);
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('an ordinary request from another build', () => {
  it('is refused with ORK_BUILD_MISMATCH before the op is even read', async () => {
    const { status, body } = await post(THEIRS);
    expect(status).toBe(409);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('ORK_BUILD_MISMATCH');
  });

  it('carries both IDs, the running installation and the recovery', async () => {
    const { body } = await post(THEIRS);
    const details = body.error.details;
    expect(details.daemon.build).toBe(MINE);
    expect(details.client.build).toBe(THEIRS);
    // Which installation the running daemon came from is the fact that decides
    // which of two copies on the machine has to go.
    expect(details.installation).toBe(process.argv[1]);
    expect(details.recovery).toEqual([
      'ork daemon stop',
      'wait for the daemon to finish draining',
      `ork daemon start from the installation you mean to run (the daemon now running came from ${process.argv[1]})`,
    ]);
    // And the same thing in prose, for a reader rather than an agent.
    expect(body.error.message).toContain('different builds');
    expect(body.error.message).toContain(MINE);
    expect(body.error.message).toContain(THEIRS);
    expect(body.error.message).toContain('ork daemon stop');
  });

  it('refuses a request that names no build at all', async () => {
    const { status, body } = await post(null);
    expect(status).toBe(409);
    expect(body.error.code).toBe('ORK_BUILD_MISMATCH');
    expect(body.error.message).toContain('this client names no build');
  });

  it.each(['dev', 'unknown'])('refuses the literal %s at the handshake', async (literal) => {
    // The two names an unidentified artifact answers with. Neither is a build,
    // and an artifact that cannot say what it is may not open a session.
    const { status, body } = await post(literal);
    expect(status).toBe(409);
    expect(body.error.code).toBe('ORK_BUILD_MISMATCH');
    expect(body.error.details.client.build).toBe(literal);
  });

  it('lets this daemon own build straight through', async () => {
    const { status, body } = await post(MINE);
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
  });
});

describe('a websocket attach from another build', () => {
  it('is answered with the mismatch frame instead of hello, then closed', async () => {
    // A refused *upgrade* reaches a browser as an ordinary drop with no status
    // code to read, so the page would retry forever with nothing to show. The
    // refusal is a frame for that reason.
    const frame = await firstFrame(THEIRS);
    expect(frame.type).toBe('mismatch');
    const mismatch = frame as Extract<ServerEvent, { type: 'mismatch' }>;
    expect(mismatch.code).toBe('ORK_BUILD_MISMATCH');
    expect(mismatch.details.daemon.build).toBe(MINE);
    expect(mismatch.details.client.build).toBe(THEIRS);
    expect(mismatch.message).toContain('ork daemon stop');
  });

  it('lets its own build attach, and names itself on the acknowledgement', async () => {
    // There is no `hello` to compare against: the socket is silent until a
    // client names a session, so what an accepted attach looks like is the
    // acknowledgement of that session — carrying the build, which is what the
    // page draws beside its own.
    const { body } = await post(MINE);
    expect(body.ok).toBe(true);
    const session = (body.result as { session: string }).session;
    const frame = await firstFrame(MINE, { type: 'session.attach', session });
    expect(frame.type).toBe('session.attached');
    const attached = frame as Extract<ServerEvent, { type: 'session.attached' }>;
    expect(attached.build).toBe(MINE);
    expect(attached.session).toBe(session);
  });

  it('refuses an attach that names no build', async () => {
    expect((await firstFrame(null)).type).toBe('mismatch');
  });
});

describe('what stays available across a mismatch', () => {
  it('answers health, which is how the mismatch is diagnosed', async () => {
    // Decision 4: the read-only health control and graceful stop remain
    // available across build mismatches. A refusal nobody can diagnose is
    // worse than the drift it refuses.
    const res = await new Promise<HealthInfo>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: daemon.socketPath,
          path: '/health',
          method: 'GET',
          headers: { [BUILD_HEADER]: THEIRS },
        },
        (r) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString()) as HealthInfo));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(res.ok).toBe(true);
    expect(res.build).toBe(MINE);
    expect(res.manifest.id).toBe(MINE);
    // The installation, which is what the recovery instructions name.
    expect(res.script).toBe(process.argv[1]);
  });

  it('answers a CORS preflight, which carries no build and never could', async () => {
    const { port } = daemon.uiEndpoint!;
    const preflight = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:1421' },
    });
    expect(preflight.status).toBe(204);
    // And the page's build header has to be allowed through it, or every
    // cross-origin RPC from the webview fails the preflight instead.
    expect(preflight.headers.get('access-control-allow-headers')).toContain(BUILD_HEADER);
  });
});

describe('the daemon names its own build from its artifact', () => {
  it('reports the manifest it resolved, not an environment variable', async () => {
    const before = daemon.build.id;
    const saved = process.env.ORK_BUILD;
    try {
      process.env.ORK_BUILD = 'forged-by-the-environment';
      const { body } = await post(before);
      expect(body.ok).toBe(true);
      const forged = await post('forged-by-the-environment');
      expect(forged.body.error.code).toBe('ORK_BUILD_MISMATCH');
      expect(daemon.build.id).toBe(before);
    } finally {
      if (saved === undefined) delete process.env.ORK_BUILD;
      else process.env.ORK_BUILD = saved;
    }
  });
});
