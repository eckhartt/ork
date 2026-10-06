import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bodyVersion, localStatePath, readDaemonRetirement, serviceHostPath } from '@ork/core';
import { deviceStateRoot, openClientPersistence, openDraftStore } from '@ork/core/client-persistence';
import {
  CONVERSION_BOUNDARIES,
  FENCE_BOUNDARIES,
  captureLegacyDraft,
  fenceManifestBytes,
  listLegacyDrafts,
  readConversionRecord,
  readHandoverRecord,
} from '@ork/core/handover';
import { readSourceRefs } from '@ork/core/history-import';
import { readAssociation, type GraphAssociation } from '@ork/core/remote';
import type { KillChildConfig } from './cutoverKillChild.js';

/**
 * Real SIGKILLs at every durable boundary of the laptop handover's fence and
 * device-state conversion (ticket `01M44WRXYP`; review of `d5bdfae`, M1 and
 * L1). Each case kills a real process at one boundary, then:
 *
 * - shows what the real old build (`main` a7ed88c, `ORK_OLD_ARTIFACTS`) and
 *   the compatible CLI do in the interrupted state: from the moment the
 *   worktree manifest is the fence, both refuse, and **no state ever has a
 *   fenced branch under a format-3 worktree** (the reviewer's M1 window);
 * - reruns the step to completion and checks source integrity (refs,
 *   worktree bytes, recovery refs, `fsck`, the capture bundle) or, for the
 *   conversion, the same plan digest, the original database untouched, every
 *   flushed text kept, and the retirement only at the end.
 *
 * Disposable homes, repositories and a local bare "GitHub" only. Processes
 * are stopped by their own commands or by exact PID.
 */

const HOST = serviceHostPath();
const GIT = process.env.ORK_MANAGED_TEST_GIT ?? null;
const CLI = process.env.ORK_CLI_UNDER_TEST ?? join(import.meta.dirname, '..', '..', 'cli', 'dist', 'main.js');
const OLD = process.env.ORK_OLD_ARTIFACTS ?? null;
const EVIDENCE = process.env.ORK_CUTOVER_EVIDENCE ?? null;
const READY = process.platform === 'linux' && HOST !== null && GIT !== null && existsSync(CLI) && OLD !== null && existsSync(join(OLD, 'cli', 'ork.mjs'));

const SERVICE = `svc-${'a1'.repeat(16)}`;
const GRAPH = '01M49GRAPHZZZZZZZZZZZZZZZ1'.replace(/[ILOU]/g, 'Z');
const HANDOVER = '01M49HZZZZZZZZZZZZZZZZZZZ1';

let box = '';
let n = 0;
const children = new Set<ChildProcess>();
const daemonPids = new Set<number>();
const transcript: Array<Record<string, unknown>> = [];

beforeAll(() => {
  if (READY) box = realpathSync(mkdtempSync(join(tmpdir(), 'ork-cutover-kills-')));
});

afterAll(() => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  for (const pid of daemonPids) {
    try {
      if (box !== '' && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(box)) process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  if (EVIDENCE !== null && transcript.length > 0) {
    mkdirSync(EVIDENCE, { recursive: true });
    writeFileSync(join(EVIDENCE, `interruptions-${Date.now()}.json`), `${JSON.stringify(transcript, null, 2)}\n`);
  }
  if (box) rmSync(box, { recursive: true, force: true });
});

type Run = { code: number; out: string; json: any };

function run(file: string, args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [file, ...args], { cwd: box, env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      children.delete(child);
      let json: unknown = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = null;
      }
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}`, json });
    });
    children.add(child);
    child.stdin!.end('');
  });
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(GIT!, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'f', GIT_AUTHOR_EMAIL: 'f@ork.invalid', GIT_COMMITTER_NAME: 'f', GIT_COMMITTER_EMAIL: 'f@ork.invalid' },
  }).trim();

function rpc(socketPath: string, build: string, body: Record<string, unknown>): Promise<any> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/rpc', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-ork-build': build } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function health(socketPath: string): Promise<{ build: string; pid: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/health', method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
    });
    req.on('error', reject);
    req.end();
  });
}

const sha = (path: string): string | null => (existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null);

interface Laptop {
  dir: string;
  home: string;
  plans: string;
  scratch: string;
  common: string;
  worktree: string;
  capture: string;
  sourceHead: string;
  sourceManifest: string;
  root: string;
  env: Record<string, string>;
  old: (args: string[]) => Promise<Run>;
  ork: (args: string[]) => Promise<Run>;
}

/** A laptop made and stopped by the real old build, its device state stored by its own daemon, captured by the compatible CLI. */
async function laptop(): Promise<Laptop> {
  const dir = join(box, `l${(n += 1)}`);
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(bin);
  writeFileSync(join(bin, 'secret-tool'), '#!/bin/sh\n[ "$1" = lookup ] && printf ork1.fixture.key && exit 0\nexit 1\n');
  chmodSync(join(bin, 'secret-tool'), 0o755);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('ORK_')) env[k] = v;
  Object.assign(env, { ORK_HOME: home, ORK_GIT: GIT!, PATH: `${bin}:${dirname(GIT!)}:/usr/bin:/bin`, ATC_SESSION_ID: '' });
  const old = (args: string[]) => run(join(OLD!, 'cli', 'ork.mjs'), args, env);
  const ork = (args: string[]) => run(CLI, args, env);
  const plans = join(dir, 'plans');
  const scratch = join(dir, 'scratch');
  const github = join(dir, 'github.git');
  for (const repo of [plans, scratch]) {
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'README.md'), 'source\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'source');
  }
  git(dir, 'init', '-q', '--bare', github);
  git(plans, 'remote', 'add', 'origin', github);
  const ok = async (p: Promise<Run>, what: string) => {
    const r = await p;
    expect(r.code, `${what}: ${r.out}`).toBe(0);
    return r;
  };
  await ok(old(['--repo', plans, 'init']), 'old init');
  const root = (await ok(old(['--repo', plans, 'create', 'feature', 'Root plan', '--json']), 'old create')).json.id as string;
  git(plans, 'push', '-q', 'origin', 'orchestrator');
  git(plans, 'fetch', '-q', 'origin');
  await ok(old(['--repo', plans, 'create', 'feature', 'Local only']), 'old create local');
  await ok(old(['--repo', scratch, 'init']), 'old init scratch');
  // Device state, through the old daemon's own RPC.
  const sock = join(home, 'daemon.sock');
  const { build, pid } = await health(sock);
  daemonPids.add(pid);
  const session = (await rpc(sock, build, { op: 'session.open', args: [] })).result.session;
  const a = (await rpc(sock, build, { op: 'repo.open', args: [{ checkout: plans }], session })).result;
  const b = (await rpc(sock, build, { op: 'repo.open', args: [{ checkout: scratch }], session })).result;
  expect((await rpc(sock, build, { op: 'state.patch', args: [{ open: [{ kind: 'registration', id: a.registration.id }, { kind: 'registration', id: b.registration.id }], selected: { kind: 'registration', id: a.registration.id }, preferences: { panelWidth: 480 } }], session })).ok).toBe(true);
  expect((await rpc(sock, build, { op: 'view.write', args: [{ presentation: { viewMode: 'tree' } }], session, handle: a.handle })).ok).toBe(true);
  await ok(old(['daemon', 'stop']), 'old daemon stop');
  const capture = join(dir, 'capture');
  const captured = await ok(ork(['handover', 'capture', '--checkout', plans, '--out', capture, '--json']), 'capture');
  const common = join(realpathSync(plans), '.git');
  const worktree = join(common, 'ork', 'worktree');
  return {
    dir,
    home,
    plans: realpathSync(plans),
    scratch: realpathSync(scratch),
    common,
    worktree,
    capture,
    sourceHead: captured.json.source.head,
    sourceManifest: readFileSync(join(worktree, 'manifest.json'), 'utf8'),
    root,
    env,
    old,
    ork,
  };
}

function child(l: Laptop, config: Omit<KillChildConfig, 'home' | 'checkout' | 'capture' | 'authority' | 'handoverId' | 'git'>): Promise<string> {
  const full: KillChildConfig = { home: l.home, checkout: l.plans, capture: l.capture, authority: { serviceId: SERVICE, graphId: GRAPH }, handoverId: HANDOVER, git: GIT!, ...config };
  const file = join(l.dir, `child-${(n += 1)}.json`);
  writeFileSync(file, JSON.stringify(full));
  return new Promise((done) => {
    const proc = spawn(process.execPath, [join(import.meta.dirname, 'cutoverKillChild.ts'), file], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...l.env, ORK_MANAGED_TEST_GIT: GIT! } });
    children.add(proc);
    let out = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (out += d));
    proc.on('close', (code, signal) => {
      children.delete(proc);
      done(`${out}${signal === null ? `EXIT ${code}` : `SIGNAL ${signal}`}`);
    });
  });
}

const head = (l: Laptop): string | null => readSourceRefs(l.common).get('refs/heads/orchestrator') ?? null;
const worktreeManifest = (l: Laptop): string => readFileSync(join(l.worktree, 'manifest.json'), 'utf8');

/** Stop whatever daemon an attempt elected in this home, through its own build, and prove it gone. */
async function stopElected(l: Laptop, by: 'old' | 'ork'): Promise<void> {
  let pid: number | null = null;
  try {
    pid = (JSON.parse(readFileSync(join(l.home, 'service.json'), 'utf8')) as { pid?: number; state?: string }).pid ?? null;
  } catch {
    pid = null;
  }
  if (pid !== null) daemonPids.add(pid);
  await (by === 'old' ? l.old(['daemon', 'stop']) : l.ork(['daemon', 'stop']));
  if (pid !== null) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      if (Date.now() > deadline) throw new Error(`daemon ${pid} did not stop`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** The real old build and the compatible CLI both try to use the interrupted checkout; neither may write. */
async function writersRefuse(l: Laptop): Promise<{ old: string; compatible: string }> {
  const before = { head: head(l), manifest: worktreeManifest(l) };
  const oldTry = await l.old(['--repo', l.plans, 'create', 'feature', 'Written by the old build mid-handover']);
  await stopElected(l, 'old');
  const compatible = await l.ork(['--repo', l.plans, 'ls', '--json']);
  await stopElected(l, 'ork');
  expect(oldTry.code, oldTry.out).not.toBe(0);
  expect(oldTry.out).toMatch(/format|ORK_GRAPH_FORMAT_UNSUPPORTED/);
  expect(compatible.code, compatible.out).not.toBe(0);
  expect(compatible.out).toMatch(/ORK_SERVER_AUTHORITY_REQUIRED|ORK_DAEMON_RETIRED|ORK_UNAVAILABLE/);
  expect({ head: head(l), manifest: worktreeManifest(l) }).toEqual(before);
  const said = (r: Run) => (/ORK_[A-Z_]+/.exec(r.out)?.[0] ?? r.out.trim().split('\n').pop() ?? '').slice(0, 120);
  return { old: said(oldTry), compatible: said(compatible) };
}

describe.skipIf(!READY)('a real SIGKILL at every fence boundary', () => {
  for (const point of FENCE_BOUNDARIES) {
    it(`killed ${point}: never a fenced branch under a format-3 worktree; writers refuse once the worktree is fenced; a rerun completes intact`, async () => {
      const l = await laptop();
      const fence = fenceManifestBytes({ serviceId: SERVICE, graphId: GRAPH });
      const killed = await child(l, { mode: 'fence', point });
      expect(killed).toContain(`KILL ${point}`);
      expect(killed).toContain('SIGNAL SIGKILL');

      const record = readHandoverRecord(l.home, HANDOVER);
      const state = { head: head(l), worktree: worktreeManifest(l) === fence ? 'fence' : worktreeManifest(l) === l.sourceManifest ? 'source' : 'other' };
      // The M1 invariant: the branch never moves before the worktree refuses.
      expect(state.worktree).not.toBe('other');
      if (state.head !== l.sourceHead) expect(state.worktree).toBe('fence');
      const early = point === 'after-intent' || point === 'after-objects' || point === 'after-recovery-refs';
      expect(state).toEqual({ head: early || point === 'after-worktree' ? l.sourceHead : record!.fence!.fencedHead, worktree: early ? 'source' : 'fence' });
      // No fence record is ever carried to the server from an interrupted fence: activation cannot happen.
      expect(existsSync(join(l.home, 'handover', HANDOVER, 'fence.json'))).toBe(false);
      expect(record!.phase).toBe('fencing');

      let refusals: { old: string; compatible: string } | null = null;
      if (!early) refusals = await writersRefuse(l);

      const done = await child(l, { mode: 'fence', point: null });
      expect(done, done).toContain('DONE');
      const fencedHead = JSON.parse(/DONE (.*)/.exec(done)![1]!).fencedHead as string;
      if (point !== 'after-intent') expect(fencedHead).toBe(record!.fence!.fencedHead);
      // Source integrity after completion.
      expect(head(l)).toBe(fencedHead);
      expect(worktreeManifest(l)).toBe(fence);
      const refs = readSourceRefs(l.common);
      expect(refs.get(`refs/ork-handover/${HANDOVER}/source`)).toBe(l.sourceHead);
      expect(refs.get(`refs/ork-handover/${HANDOVER}/fenced`)).toBe(fencedHead);
      expect(git(l.plans, 'rev-parse', `${fencedHead}^`)).toBe(l.sourceHead);
      expect(git(l.plans, 'diff-tree', '--no-commit-id', '--name-only', '-r', l.sourceHead, fencedHead)).toBe('manifest.json');
      expect(git(l.plans, 'fsck', '--no-dangling', '--connectivity-only')).toBe('');
      expect(existsSync(join(l.common, 'refs', 'heads', 'orchestrator.lock'))).toBe(false);
      for (const fan of readdirSync(join(l.common, 'objects')).filter((f) => /^[0-9a-f]{2}$/.test(f))) {
        expect(readdirSync(join(l.common, 'objects', fan)).filter((f) => f.startsWith('tmp_ork_handover'))).toEqual([]);
      }
      const manifest = JSON.parse(readFileSync(join(l.capture, 'manifest.json'), 'utf8'));
      expect(sha(join(l.capture, 'history.bundle'))).toBe(manifest.bundle.sha256);
      expect(readHandoverRecord(l.home, HANDOVER)!.phase).toBe('fenced');
      const after = await writersRefuse(l);
      transcript.push({ step: 'fence-kill', point, interrupted: state, refusalsWhileInterrupted: refusals, completed: { fencedHead, refusalsAfter: after } });
    }, 180_000);
  }
});

describe.skipIf(!READY)('a real SIGKILL at every conversion boundary', () => {
  for (const point of CONVERSION_BOUNDARIES) {
    it(`killed ${point}: no writer, nothing lost, original database untouched; the rerun is the same conversion and retires the daemon only at the end`, async () => {
      const l = await laptop();
      // Fenced by the real CLI; routed explicitly (fixture records: a profile whose service is unreachable).
      const fenced = await l.ork(['handover', 'fence', '--checkout', l.plans, '--capture', l.capture, '--service-id', SERVICE, '--graph-id', GRAPH, '--import-id', HANDOVER, '--json']);
      expect(fenced.code, fenced.out).toBe(0);
      expect((await l.ork(['remote', 'profile', 'add', 'htpc', '--origin', 'https://127.0.0.1:9', '--service-id', SERVICE, '--credential', 'fixture'])).code).toBe(0);
      const store = openClientPersistence(deviceStateRoot(l.home));
      const association: GraphAssociation = { v: 1, profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH, checkout: l.plans, verifiedAt: new Date().toISOString() };
      expect(store.casRecord('remote-association', l.plans, 0, association, readAssociation as never).ok).toBe(true);
      // A buffer the old window flushed (fixture record through the same durable interface).
      const typed = 'Flushed from the old window before it closed.  ';
      captureLegacyDraft(store, { checkout: l.plans, registration: 'r', nodeId: l.root, text: typed, base: { body: '', bodyVersion: bodyVersion('') }, recoveries: [{ text: 'an older copy', reason: 'conflict', code: 'ORK_BODY_CONFLICT' }], status: 'error', capturedAt: new Date().toISOString(), captureId: 'c1' });
      const db = { main: sha(localStatePath(l.home)), wal: sha(`${localStatePath(l.home)}-wal`) };

      const killed = await child(l, { mode: 'convert', point, associations: [association] });
      expect(killed).toContain(`KILL ${point}`);
      expect(killed).toContain('SIGNAL SIGKILL');
      const interrupted = readConversionRecord(store, HANDOVER);
      expect(interrupted).not.toBeNull();
      expect(interrupted!.status).toBe(point === 'before-retirement' ? 'converted' : 'converting');
      // Not retired yet; the database untouched; every flushed text still on the device.
      expect(readDaemonRetirement(l.home)).toBeNull();
      expect({ main: sha(localStatePath(l.home)), wal: sha(`${localStatePath(l.home)}-wal`) }).toEqual(db);
      expect(listLegacyDrafts(store).drafts.map((d) => d.draft.text)).toEqual([typed]);
      // No second writer: the branch and worktree are the fence (refused by every build: the fence cases above);
      // the routed compatible CLI elects nothing.
      expect(head(l)).not.toBe(l.sourceHead);
      expect(worktreeManifest(l)).toBe(fenceManifestBytes({ serviceId: SERVICE, graphId: GRAPH }));
      const routed = await l.ork(['--repo', l.plans, 'ls', '--json']);
      expect(routed.code).not.toBe(0);
      expect(routed.out).toContain('ORK_UNAVAILABLE');
      expect(existsSync(join(l.home, 'daemon.sock'))).toBe(false);

      const done = await child(l, { mode: 'convert', point: null, associations: [association] });
      expect(done, done).toContain('DONE');
      const report = JSON.parse(/DONE (.*)/.exec(done)![1]!);
      expect(report.digest).toBe(interrupted!.digest);
      expect(readConversionRecord(store, HANDOVER)).toMatchObject({ status: 'converted', digest: interrupted!.digest });
      expect(readDaemonRetirement(l.home)).toMatchObject({ handoverId: HANDOVER, conversionDigest: interrupted!.digest });
      expect({ main: sha(localStatePath(l.home)), wal: sha(`${localStatePath(l.home)}-wal`) }).toEqual(db);
      const state = store.readState();
      expect(state.ok && state.state).toMatchObject({ open: [{ serviceId: SERVICE, graphId: GRAPH }], selected: { serviceId: SERVICE, graphId: GRAPH }, preferences: { panelWidth: 480 } });
      const draft = openDraftStore(store).read({ serviceId: SERVICE, graphId: GRAPH, nodeId: l.root });
      expect(draft.state).toBe('ok');
      const rec = (draft as { record: { pending: { text: string } | null; recoveries: Array<{ text: string }> } }).record;
      expect(rec.pending?.text).toBe(typed);
      expect(rec.recoveries.map((r) => r.text)).toContain('an older copy');
      expect(listLegacyDrafts(store).drafts.map((d) => d.draft.text)).toEqual([typed]);
      // Converged: a further rerun changes nothing; and only now is the daemon retired for every compatible entrypoint.
      const again = await child(l, { mode: 'convert', point: null, associations: [association] });
      expect(JSON.parse(/DONE (.*)/.exec(again)![1]!)).toMatchObject({ digest: interrupted!.digest, state: { written: false }, drafts: { converted: 0, existing: 1 } });
      const scratch = await l.ork(['--repo', l.scratch, 'ls', '--json']);
      expect(scratch.out).toContain('ORK_DAEMON_RETIRED');
      transcript.push({ step: 'convert-kill', point, interruptedStatus: interrupted!.status, digest: interrupted!.digest, routed: 'ORK_UNAVAILABLE', rerun: report.drafts });
    }, 180_000);
  }

  it('an older build run mid-conversion is refused on the graph, changes its own database, and the rerun then refuses a changed state — nothing lost, nothing retired', async () => {
    const l = await laptop();
    expect((await l.ork(['handover', 'fence', '--checkout', l.plans, '--capture', l.capture, '--service-id', SERVICE, '--graph-id', GRAPH, '--import-id', HANDOVER])).code).toBe(0);
    const store = openClientPersistence(deviceStateRoot(l.home));
    const association: GraphAssociation = { v: 1, profileId: 'htpc', serviceId: SERVICE, graphId: GRAPH, checkout: l.plans, verifiedAt: new Date().toISOString() };
    store.casRecord('remote-association', l.plans, 0, association, readAssociation as never);
    const typed = 'Flushed text that must survive.';
    captureLegacyDraft(store, { checkout: l.plans, registration: 'r', nodeId: l.root, text: typed, base: { body: '', bodyVersion: bodyVersion('') }, recoveries: [], status: 'error', capturedAt: new Date().toISOString(), captureId: 'c1' });
    const killed = await child(l, { mode: 'convert', point: 'after-state', associations: [association] });
    expect(killed).toContain('KILL after-state');
    const planned = readConversionRecord(store, HANDOVER)!;
    const before = { head: head(l), manifest: worktreeManifest(l) };
    const oldTry = await l.old(['--repo', l.plans, 'create', 'feature', 'Written by an older build mid-conversion']);
    await stopElected(l, 'old');
    expect(oldTry.code, oldTry.out).not.toBe(0);
    expect({ head: head(l), manifest: worktreeManifest(l) }).toEqual(before);
    const rerun = await child(l, { mode: 'convert', point: null, associations: [association] });
    expect(rerun).toContain('REFUSED ORK_HANDOVER_CONVERTED');
    expect(readConversionRecord(store, HANDOVER)).toMatchObject({ status: 'converting', digest: planned.digest });
    expect(readDaemonRetirement(l.home)).toBeNull();
    expect(listLegacyDrafts(store).drafts.map((d) => d.draft.text)).toEqual([typed]);
    transcript.push({ step: 'old-build-mid-conversion', oldBuildRefusedGraph: true, rerun: 'ORK_HANDOVER_CONVERTED', retired: false, flushedTextKept: true });
  }, 180_000);
});
