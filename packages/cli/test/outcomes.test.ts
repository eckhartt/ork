import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORK_SESSION_INVALID, ORK_UNKNOWN_OUTCOME, homeLockPath } from '@ork/core';

/**
 * The three outcome classes, at the process boundary (`01M21W837V`).
 *
 * "RPC responses distinguish rejected-before-admission, completed, and
 * outcome-unknown ... The CLI exits with status 3 and ORK_UNKNOWN_OUTCOME and
 * directs inspection of state/history" (specification `01M21RJYQP`, decision
 * 4). What has to be provable is not that the CLI can print a code, but that
 * the *statuses* differ: a rejection that definitely happened before anything
 * was admitted exits 1, and a mutation that may have committed exits 3.
 *
 * Both are proven against a real spawned service with real repositories,
 * through two declared seams on the daemon: `ORK_DROP_REPLY_AFTER`, which
 * completes an operation and then drops the connection without answering, and
 * `ORK_SESSION_EXPIRY_MS`, which shortens the sixty-second window so a real
 * CLI can meet a real expired session inside a test.
 */

const execFileP = promisify(execFile);
const CLI = join(import.meta.dirname, '..', 'dist', 'main.js');
const DAEMON = join(import.meta.dirname, '..', '..', 'daemon', 'dist', 'main.js');

let box: string;
let n = 0;
const services: { child: ChildProcess; fd: number }[] = [];

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Run the built CLI against one home, and report its exit status verbatim. */
function ork(home: string, cwd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd,
        env: {
          ...process.env,
          ORK_HOME: home,
          ORK_ATC_EVENTS_SOCKET: join(box, 'no-atc.sock'),
        },
      },
      (err, stdout, stderr) => {
        resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 });
      },
    );
    child.stdin?.end();
  });
}

/** An elected service on a home of its own, with whatever seams it needs set. */
async function service(
  name: string,
  env: Record<string, string> = {},
  ui = false,
): Promise<string> {
  const home = join(box, `${name}-${(n += 1)}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const fd = openSync(homeLockPath(home), 'a', 0o600);
  const args = [DAEMON, '--home', home, '--home-lock-fd', '3', ...(ui ? [] : ['--no-ui'])];
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe', fd],
    env: {
      ...process.env,
      ORK_HOME: home,
      ORK_ATC_EVENTS_SOCKET: join(box, 'no-atc.sock'),
      ...env,
    },
  });
  services.push({ child, fd });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the service never announced itself')), 60_000);
    let out = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (!out.includes('\n')) return;
      clearTimeout(timer);
      const doc = JSON.parse(out.split('\n')[0]!) as { error?: { message: string } };
      if (doc.error) reject(new Error(doc.error.message));
      else resolve();
    });
    child.stderr!.on('data', () => {});
    child.on('error', reject);
  });
  return home;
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
  return repo;
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-outcomes-')));
}, 120_000);

afterAll(async () => {
  for (const { child, fd } of services.splice(0)) {
    child.kill('SIGKILL');
    closeSync(fd);
  }
  await rm(box, { recursive: true, force: true });
});

describe('a mutation whose reply is lost', () => {
  it('exits 3 with ORK_UNKNOWN_OUTCOME, and sends nothing a second time', async () => {
    const home = await service('lost-reply', { ORK_DROP_REPLY_AFTER: 'create' });
    const repo = await makeRepo('lost-reply');
    expect((await ork(home, repo, ['init', '--json'])).code).toBe(0);

    const lost = await ork(home, repo, ['create', 'feature', 'Committed but unheard', '--json']);
    // Neither 0 nor 1: this did not complete as far as the caller knows, and
    // it was not refused either.
    expect(lost.code, lost.stdout + lost.stderr).toBe(3);
    const error = JSON.parse(lost.stdout).error as { code: string; message: string; op: string };
    expect(error.code).toBe(ORK_UNKNOWN_OUTCOME);
    expect(error.op).toBe('create');
    // It says what to do, and what it will not do.
    expect(error.message).toContain('the outcome is unknown');
    expect(error.message).toMatch(/inspect/);
    expect(error.message).toMatch(/nothing is retried automatically/);

    // The commit landed — the reply was lost after it, not instead of it —
    // and there is exactly one of it. Nothing was replayed.
    const listed = JSON.parse((await ork(home, repo, ['ls', '--json'])).stdout) as {
      nodes: { title: string }[];
    };
    const matching = listed.nodes.filter((node) => node.title === 'Committed but unheard');
    expect(matching).toHaveLength(1);
  }, 120_000);

  it('does not turn a read into an unknown outcome', async () => {
    // A read whose reply is lost left nothing behind: asking again is free
    // and answers the same question, so it fails like any other failure.
    const home = await service('lost-read', { ORK_DROP_REPLY_AFTER: 'snapshot' });
    const repo = await makeRepo('lost-read');
    expect((await ork(home, repo, ['init', '--json'])).code).toBe(0);
    const lost = await ork(home, repo, ['ls', '--json']);
    expect(lost.code).toBe(1);
    expect(JSON.parse(lost.stdout).error.code).not.toBe(ORK_UNKNOWN_OUTCOME);
  }, 120_000);
});

describe('a rejection before admission', () => {
  it('exits 1 on a definitive ORK_SESSION_INVALID, not 3', async () => {
    // A service whose sessions expire the instant they are opened: every
    // request after `session.open` meets a session that is definitively gone,
    // before anything is admitted. Nothing happened, and the status has to say
    // so — a 3 here would tell a script that a write might have landed.
    const home = await service('expired', { ORK_SESSION_EXPIRY_MS: '0', ORK_SESSION_SWEEP_MS: '0' });
    const repo = await makeRepo('expired');
    const refused = await ork(home, repo, ['create', 'feature', 'Never admitted', '--json']);
    expect(refused.code, refused.stdout + refused.stderr).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe(ORK_SESSION_INVALID);
  }, 120_000);

  it('exits 0 when the same command completes normally', async () => {
    const home = await service('completed');
    const repo = await makeRepo('completed');
    expect((await ork(home, repo, ['init', '--json'])).code).toBe(0);
    const made = await ork(home, repo, ['create', 'feature', 'Completed', '--json']);
    expect(made.code, made.stdout + made.stderr).toBe(0);
    expect(JSON.parse(made.stdout).title).toBe('Completed');
  }, 120_000);
});

describe('ork ui-credentials', () => {
  it('prints one JSON line naming the loopback endpoint, and exits', async () => {
    // The exchange the chassis uses. The shape is the supervised daemon's
    // hello — `ui` is the same `{port, token}` object it already parses — so
    // the two ways it can learn an endpoint produce one shape.
    const home = await service('credentials', {}, true);
    const repo = await makeRepo('credentials');
    const result = await ork(home, repo, ['ui-credentials']);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const lines = result.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    const doc = JSON.parse(lines[0]!) as {
      ork: string;
      ui: { port: number; token: string };
      home: string;
      socket: string;
    };
    expect(doc.ork).toBe('ui-credentials');
    expect(doc.ui.port).toBeGreaterThan(0);
    expect(doc.ui.token).toMatch(/^[0-9a-f]{48}$/);
    expect(doc.home).toBe(home);
    // A credential, and it crossed the private socket to get here: nothing
    // else the CLI printed names it, and it works.
    const health = await fetch(`http://127.0.0.1:${doc.ui.port}/health`, {
      headers: { authorization: `Bearer ${doc.ui.token}` },
    });
    expect(health.status).toBe(200);
    expect((await health.json()).home).toBe(home);
    expect(result.stderr).not.toContain(doc.ui.token);
  }, 120_000);

  it('says which flag is responsible when the service opened no listener', async () => {
    const home = await service('credentials-none', {});
    const repo = await makeRepo('credentials-none');
    const result = await ork(home, repo, ['ui-credentials']);
    expect(result.code).toBe(1);
    const doc = JSON.parse(result.stdout.trim()) as { ork: string; error?: { code: string } };
    expect(doc.ork).toBe('ui-credentials');
    expect(doc.error?.code).toBe('ORK_NO_UI_LISTENER');
  }, 120_000);
});
