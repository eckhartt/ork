import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ORK_BODY_CONFLICT,
  ORK_PRECONDITION_REQUIRED,
  OrkStore,
  artifactBuild,
  bodyVersion,
  homeLockPath,
  homeSocketPath,
  type BodyConflictDetails,
  type NodeSnapshot,
  type RepoOpenResult,
  type RpcResponse,
  type SessionOpenResult,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';

/**
 * Conditional body saves (`01M21W85DD`), through the shared daemon.
 *
 * Release gate 6: "Race body replacements from one base, edit metadata between
 * read/save". Two independent logical sessions holding two independent handles
 * on one repository, because that is the arrangement the guarantee is about:
 * one repository context, one write queue, two clients. Calling the store
 * twice in one process would prove the queue and nothing about the service in
 * front of it.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held: number[] = [];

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

const ok = (response: RpcResponse): unknown => {
  expect(response.ok, JSON.stringify(response)).toBe(true);
  return (response as { ok: true; result: unknown }).result;
};

const refusal = (
  response: RpcResponse,
): { code: string; message: string; details?: unknown } => {
  expect(response.ok, JSON.stringify(response)).toBe(false);
  return (response as { ok: false; error: { code: string; message: string; details?: unknown } })
    .error;
};

async function elect(home: string): Promise<OrkDaemon> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lockFd = openSync(homeLockPath(home), 'a', 0o600);
  held.push(lockFd);
  const daemon = await OrkDaemon.start({ ui: false, home, homeLockFd: lockFd });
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

interface Client {
  session: string;
  handle: string;
  send(op: string, args: unknown[]): Promise<RpcResponse>;
}

async function connect(socket: string, checkout: string): Promise<Client> {
  const opened = ok(await rpc(socket, { op: 'session.open', args: [] })) as SessionOpenResult;
  const repo = ok(
    await rpc(socket, { op: 'repo.open', args: [{ checkout }], session: opened.session }),
  ) as RepoOpenResult;
  return {
    session: opened.session,
    handle: repo.handle,
    send: (op, args) => rpc(socket, { op, args, session: opened.session, handle: repo.handle }),
  };
}

/** An elected service, a repository on it, and two clients of that repository. */
async function twoClients(name: string): Promise<[Client, Client]> {
  const daemon = await elect(join(box, `home-${name}-${(n += 1)}`));
  const socket = homeSocketPath(daemon.home);
  const repo = await makeRepo(name);
  const first = await connect(socket, repo);
  const second = await connect(socket, repo);
  expect(first.session).not.toBe(second.session);
  expect(first.handle).not.toBe(second.handle);
  return [first, second];
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-bodyver-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.splice(0)) closeSync(fd);
  await rm(box, { recursive: true, force: true });
});

describe('two clients replacing one body from the same base', () => {
  it('produces exactly one winner and one ORK_BODY_CONFLICT carrying the current body', async () => {
    const [first, second] = await twoClients('race');
    const made = ok(
      await first.send('create', [{ type: 'doc', title: 'contested', body: 'the original' }]),
    ) as NodeSnapshot;
    const base = made.bodyVersion;
    expect(base).toBe(bodyVersion('the original'));

    // Both in flight before either can have been answered.
    const [a, b] = await Promise.all([
      first.send('setBody', [made.fm.id, "warboss's edit", base]),
      second.send('setBody', [made.fm.id, "nob's edit", base]),
    ]);
    const winners = [a, b].filter((r) => r.ok);
    const losers = [a, b].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    const won = (winners[0] as { ok: true; result: NodeSnapshot }).result;
    expect(["warboss's edit", "nob's edit"]).toContain(won.body);
    expect(won.bodyVersion).toBe(bodyVersion(won.body));

    // The loser is handed the winner's text, not merely told it lost.
    const lost = refusal(losers[0]!);
    expect(lost.code).toBe(ORK_BODY_CONFLICT);
    const details = lost.details as BodyConflictDetails;
    expect(details.body).toBe(won.body);
    expect(details.bodyVersion).toBe(won.bodyVersion);
    expect(details.expected).toBe(base);

    // And the graph agrees with the winner, whichever it was.
    const read = ok(await second.send('resolve', [made.fm.id])) as NodeSnapshot;
    expect(read.body).toBe(won.body);
    expect(read.bodyVersion).toBe(won.bodyVersion);
  }, 120_000);

  it('lets the loser recover: read what landed, redo the edit, save against it', async () => {
    const [first, second] = await twoClients('recover');
    const made = ok(
      await first.send('create', [{ type: 'doc', title: 'notes', body: 'the original' }]),
    ) as NodeSnapshot;

    ok(await first.send('setBody', [made.fm.id, 'theirs', made.bodyVersion]));
    const lost = refusal(await second.send('setBody', [made.fm.id, 'mine', made.bodyVersion]));
    const details = lost.details as BodyConflictDetails;

    const merged = ok(
      await second.send('setBody', [made.fm.id, `${details.body}\n\nmine`, details.bodyVersion]),
    ) as NodeSnapshot;
    expect(merged.body).toBe('theirs\n\nmine');
  }, 120_000);
});

describe('metadata edited between a read and a save', () => {
  it('does not conflict the save', async () => {
    const [editor, other] = await twoClients('meta');
    const made = ok(
      await editor.send('create', [{ type: 'feature', title: 'a ticket', body: 'the plan' }]),
    ) as NodeSnapshot;
    const base = made.bodyVersion;

    // Everything but the body, from the other client, while the editor holds
    // its draft: a claim, a status, a title, a metadata write.
    ok(await other.send('claim', [made.fm.id, 'warboss']));
    ok(await other.send('setStatus', [made.fm.id, 'active']));
    ok(await other.send('setTitle', [made.fm.id, 'a renamed ticket']));
    ok(await other.send('setMeta', [made.fm.id, { reviewed: true }]));

    const saved = ok(
      await editor.send('setBody', [made.fm.id, 'the plan, revised', base]),
    ) as NodeSnapshot;
    expect(saved.body).toBe('the plan, revised');
    expect(saved.fm.title).toBe('a renamed ticket');
    expect(saved.fm.meta?.reviewed).toBe(true);
  }, 120_000);
});

describe('a replacement that names no version', () => {
  it('is refused with ORK_PRECONDITION_REQUIRED and writes nothing', async () => {
    const [client] = await twoClients('missing');
    const made = ok(
      await client.send('create', [{ type: 'doc', title: 'notes', body: 'untouched' }]),
    ) as NodeSnapshot;

    // Two args on the wire: a client that named no precondition at all.
    const refused = refusal(await client.send('setBody', [made.fm.id, 'over the top']));
    expect(refused.code).toBe(ORK_PRECONDITION_REQUIRED);
    expect(refused.message).toContain('--expect-body-version');

    const read = ok(await client.send('resolve', [made.fm.id])) as NodeSnapshot;
    expect(read.body).toBe('untouched');
    expect(read.bodyVersion).toBe(made.bodyVersion);
  }, 120_000);
});

describe('what a snapshot carries', () => {
  it('gives every node its bodyVersion, matching the resolve of the same node', async () => {
    const [client] = await twoClients('snapshot');
    const made = ok(
      await client.send('create', [{ type: 'doc', title: 'seen', body: 'a body\r\nwith CRLF\n\n' }]),
    ) as NodeSnapshot;

    const snapshot = ok(await client.send('snapshot', [])) as { nodes: NodeSnapshot[] };
    const inGraph = snapshot.nodes.find((node) => node.fm.id === made.fm.id)!;
    expect(inGraph.body).toBe('a body\nwith CRLF');
    expect(inGraph.bodyVersion).toBe(bodyVersion('a body\nwith CRLF'));
    expect(inGraph.bodyVersion).toBe(made.bodyVersion);

    // And it is a version a save can be made against.
    ok(await client.send('setBody', [made.fm.id, 'replaced', inGraph.bodyVersion]));
  }, 120_000);
});
