import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrkStore, artifactBuild, homeOf, homeSocketPath } from '@ork/core';
import { parseHostReport, refusalOf, renderService, type ServiceReport } from '../src/service.js';

/**
 * `ork daemon start` / `ork daemon status`, and the `ORK_SOCKET` override.
 *
 * The election itself is proved with real processes in the daemon package
 * (`election.test.ts`); what is proved here is the CLI's half — that it reads
 * the host's one line, that it reports a refusal by a code an agent can branch
 * on, and that an explicit `ORK_SOCKET` naming another home's service is
 * refused by name rather than obeyed.
 */

const execFileP = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), '../dist/main.js');

let box: string;
let repo: string;
const servers: http.Server[] = [];

/**
 * A daemon, as far as `/health` can tell — and no further. `home` is the field
 * under test: it is what an override is checked against.
 */
async function fakeDaemon(name: string, home: string): Promise<string> {
  const socket = join(box, `${name}.sock`);
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          branch: 'ork/data',
          build: artifactBuild().id,
          manifest: artifactBuild(),
          script: 'fake',
          ops: [],
          home,
          state: 'ready',
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { branch: 'ork/data' } }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return socket;
}

/** Run the built CLI, capturing what an agent would parse. */
async function ork(args: string[], env: Record<string, string> = {}) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [CLI, ...args], {
      cwd: repo,
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'orkcs')));
  repo = join(box, 'r');
  await mkdir(repo);
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  await OrkStore.init(repo);
}, 60000);

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

describe('an explicit ORK_SOCKET', () => {
  it('is used when it names the service for the home this command selected', async () => {
    const home = join(box, 'mine');
    await mkdir(home, { recursive: true });
    const socket = await fakeDaemon('mine', await realpath(home));
    const result = await ork(['info', '--json'], { ORK_HOME: home, ORK_SOCKET: socket });
    expect(result.code, result.stdout + result.stderr).toBe(0);
  }, 30000);

  it('is refused as ORK_SOCKET_OVERRIDE_STALE when it serves another home', async () => {
    // The failure this exists for: a worker session exported ORK_SOCKET, the
    // home moved (or the session was started against a different ORK_HOME),
    // and the override still answers — for somebody else's state. Obeying it
    // would send this home's writes to another's; ignoring it silently would
    // send them to a second service. Neither is acceptable, so it is refused
    // by name (specification `01M21RJYQP`, decision 2).
    const theirs = join(box, 'theirs');
    await mkdir(theirs, { recursive: true });
    const socket = await fakeDaemon('theirs', await realpath(theirs));

    const mine = join(box, 'mine2');
    await mkdir(mine, { recursive: true });
    const result = await ork(['info', '--json'], { ORK_HOME: mine, ORK_SOCKET: socket });

    expect(result.code).toBe(1);
    const error = JSON.parse(result.stdout).error;
    expect(error.code).toBe('ORK_SOCKET_OVERRIDE_STALE');
    expect(error.message).toContain(socket);
    expect(error.message).toContain(await realpath(mine));
    expect(error.message).toContain('unset ORK_SOCKET');
  }, 30000);

  it('is refused, not silently ignored, when nothing answers on it', async () => {
    const result = await ork(['info', '--json'], {
      ORK_HOME: join(box, 'mine3'),
      ORK_SOCKET: join(box, 'nothing-here.sock'),
    });
    expect(result.code).toBe(1);
    const error = JSON.parse(result.stdout).error;
    expect(error.code).toBe('ORK_SOCKET_OVERRIDE_STALE');
    // Never a DirectClient fallback: a worker session must not become a
    // second writer because its override went stale.
    expect(error.message).toContain('no daemon answered');
  }, 30000);
});

describe('reading the host\'s line', () => {
  const line = {
    ork: 'service-host',
    elected: true,
    state: 'ready',
    home: '/h',
    socket: '/h/daemon.sock',
    pid: 42,
    startedAt: '2026-09-09T00:00:00.000Z',
    build: 'b',
    repo: '/r',
    log: '/h/daemon.log',
  };

  it('reads the report a host prints', () => {
    expect(parseHostReport(JSON.stringify(line))).toMatchObject({
      elected: true,
      state: 'ready',
      home: '/h',
      socket: '/h/daemon.sock',
      pid: 42,
    });
  });

  it('refuses a line that is not a host report, rather than half-reading it', () => {
    expect(parseHostReport('')).toBeNull();
    expect(parseHostReport('nonsense')).toBeNull();
    // The daemon's own hello, which travels on the same kind of pipe.
    expect(parseHostReport(JSON.stringify({ ork: 'daemon', pid: 1 }))).toBeNull();
  });

  it('carries the host\'s error through instead of inventing one', () => {
    const report = parseHostReport(
      JSON.stringify({ ...line, state: 'starting', error: { code: 'ORK_SERVICE_STARTING', message: 'slow' } }),
    );
    expect(report?.error).toEqual({ code: 'ORK_SERVICE_STARTING', message: 'slow' });
  });
});

describe('what a caller branches on', () => {
  const base: ServiceReport = {
    ...(parseHostReport(
      JSON.stringify({
        ork: 'service-host',
        elected: false,
        state: 'ready',
        home: '/h',
        socket: '/h/daemon.sock',
        pid: 7,
        build: 'b',
        repo: '/r',
        log: '/h/daemon.log',
      }),
    ) as NonNullable<ReturnType<typeof parseHostReport>>),
    serving: 'b',
    answering: true,
    health: null,
  };

  it('is nothing at all when the service is ready', () => {
    expect(refusalOf(base)).toBeNull();
  });

  it('is ORK_SERVICE_STARTING, carrying the observed state, when it is not', () => {
    // The specification's name for "not ready within the startup wait". It
    // reports the state rather than guessing, and it never means the owner was
    // disturbed.
    const refusal = refusalOf({ ...base, state: 'starting' });
    expect(refusal?.code).toBe('ORK_SERVICE_STARTING');
    expect(refusal?.message).toContain('starting');
    expect(refusalOf({ ...base, state: 'unresponsive' })?.message).toContain('unresponsive');
  });

  it('is the host\'s own error where it raised one', () => {
    const refusal = refusalOf({ ...base, error: { code: 'ORK_SERVICE_HOST', message: 'no bun' } });
    expect(refusal).toEqual({ code: 'ORK_SERVICE_HOST', message: 'no bun' });
  });

  it('reads as prose naming the home, the endpoint and the owner', () => {
    const text = renderService(base);
    expect(text).toContain('home    /h');
    expect(text).toContain('state   ready');
    expect(text).toContain('socket  /h/daemon.sock');
    expect(text).toContain('pid     7');
    expect(text).toContain('repo    /r');
    // A socket that does not answer is worth saying out loud, since the state
    // came from a file and the endpoint is what a client actually needs.
    expect(renderService({ ...base, answering: false })).toContain('did not answer /health');
    // Except on a stopped home, where the socket file its last owner bound is
    // simply still lying there: the lock, not the file, is the ownership proof.
    expect(renderService({ ...base, answering: false, state: 'stopped' })).not.toContain(
      'did not answer /health',
    );
    expect(renderService({ ...base, elected: true })).toContain('started by this command');
  });
});

describe('ork daemon status', () => {
  it('reports a home with no service without starting one', async () => {
    const home = join(box, 'quiet');
    const result = await ork(['daemon', 'status', '--json'], { ORK_HOME: home });
    // A checkout with no host built has no host to run, and says so by code
    // rather than by searching PATH for one.
    const payload = JSON.parse(result.stdout);
    if (payload.error?.code === 'ORK_SERVICE_HOST') {
      expect(payload.error.message).toContain('service host');
      return;
    }
    expect(payload.state).toBe('stopped');
    expect(payload.home).toBe(homeOf({ ORK_HOME: home }));
    expect(existsSync(homeSocketPath(payload.home))).toBe(false);
  }, 30000);
});

describe('what `ork daemon status` prints', () => {
  const health = {
    ok: true as const,
    control: 1,
    epoch: 'e1',
    build: 'b1',
    state: 'ready' as const,
    pid: 7,
    startedAt: '2026-09-09T00:00:00.000Z',
    startTime: '1788933214.494460',
    home: '/h',
    installation: '/versions/b1/daemon/main.mjs',
    graphFormat: 2,
    localStateSchema: [],
    localStateMigration: null,
    stop: null,
    pending: { operations: 2, commits: 1 },
    socket: '/h/daemon.sock',
    repo: '/r',
  };

  const observed = parseHostReport(
    JSON.stringify({
      ork: 'service-host',
      elected: false,
      state: 'ready',
      home: '/h',
      socket: '/h/daemon.sock',
      pid: 7,
      startedAt: '2026-09-09T00:00:00.000Z',
      build: 'b1',
      epoch: 'e1',
      repo: '/r',
      log: '/h/daemon.log',
    }),
  )!;

  const shown = (over: Record<string, unknown> = {}): string =>
    renderService({ ...observed, serving: 'b1', answering: true, health: { ...health, ...over } } as never);

  it('names every control-v1 health field, because that is what the command is for', () => {
    const text = shown();
    // Decision 4's list. A field printed nowhere is a field an operator has to
    // go and read a JSON file for, which is the situation this command exists
    // to end.
    expect(text).toContain('control v1');
    expect(text).toContain('epoch   e1');
    expect(text).toContain('build   b1');
    expect(text).toContain('state   ready');
    expect(text).toContain('pid     7');
    expect(text).toContain('2026-09-09T00:00:00.000Z');
    expect(text).toContain('kernel 1788933214.494460');
    expect(text).toContain('home    /h');
    expect(text).toContain('install /versions/b1/daemon/main.mjs');
    expect(text).toContain('graph 2');
    expect(text).toContain('no local-state schema');
    expect(text).toContain('pending 2 operation(s), 1 commit(s)');
    expect(text).toContain('socket  /h/daemon.sock');
    expect(text).toContain('repo    /r');
    expect(text).toContain('stop    never');
  });

  it('leads the marker with its sequence, which is the number a window remembers', () => {
    const text = shown({
      stop: { sequence: 4, kind: 'force', at: 'then', reason: 'a reason', by: 'me' },
    });
    expect(text).toContain('stop    #4 force at then by me — a reason');
  });

  it('names the ledger steps once local state has any', () => {
    expect(shown({ localStateSchema: ['001-initial', '002-tethers'] })).toContain(
      'schema  001-initial, 002-tethers',
    );
  });
});
