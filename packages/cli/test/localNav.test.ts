import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { ORK_NO_UI, ORK_UNKNOWN_DELIVERY, OrkError } from '@ork/core';
import { flockSymbol } from '@ork/core/supervised';
import { LOCAL_NAV_PROTOCOL, NAV_DIR, NAV_LOCK, sendLocalNavigation, windowHolds } from '../src/localNav.js';

/**
 * The CLI's half of local zoom (ticket `01M44WRW8H`): owner-only IPC to this
 * home's window, with no daemon.
 *
 * The window here is `Window`, a stand-in that does exactly what
 * `app/src-tauri/src/local_nav.rs` does with the files — private directories,
 * an exclusive `flock` held for its life, a rename to take, an answer renamed
 * into place. The real Rust module is exercised against this same client by
 * the last block, when `ORK_NAV_WINDOW_UNDER_TEST` names the harness's
 * `nav-window` binary (it cannot be built in this suite).
 */

const LOCK_EX = 2;
const LOCK_NB = 4;
const SERVICE = 'svc_0123456789abcdef';
const GRAPH = '01M44WRW8H2J0K13FKP91F56ZB';
const NODE = '01M44WRXYPBQMJ77QHXC35JV03';
const QUICK = { deadlineMs: 300 };

const homes: string[] = [];
const children = new Set<ChildProcess>();

afterAll(() => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function freshHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'ork-local-nav-'));
  chmodSync(home, 0o700);
  homes.push(home);
  return home;
}

/** The chassis's half, as `local_nav.rs` does it. */
class Window {
  private fd: number | null = null;
  readonly seen: Array<Record<string, unknown>> = [];

  constructor(readonly home: string) {}

  claim(): this {
    const dir = join(this.home, NAV_DIR);
    for (const sub of ['', 'requests', 'taken', 'answers']) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
    this.fd = openSync(join(this.home, NAV_LOCK), 'a', 0o600);
    expect(flockSymbol()(this.fd, LOCK_EX | LOCK_NB)).toBe(0);
    return this;
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }

  /** Take every waiting request, the way the window does: rename, read, remove. */
  take(): Array<Record<string, unknown>> {
    const dir = join(this.home, NAV_DIR);
    const taken: Array<Record<string, unknown>> = [];
    for (const name of readdirSync(join(dir, 'requests')).sort()) {
      if (name.startsWith('.') || !name.endsWith('.json')) continue;
      const to = join(dir, 'taken', name);
      try {
        renameSync(join(dir, 'requests', name), to);
      } catch {
        continue;
      }
      const request = JSON.parse(readFileSync(to, 'utf8')) as Record<string, unknown>;
      rmSync(to);
      this.seen.push(request);
      taken.push(request);
    }
    return taken;
  }

  answer(navigation: string, outcome: string, reason: string | null = null): void {
    const dir = join(this.home, NAV_DIR, 'answers');
    writeFileSync(join(dir, `.${navigation}.tmp`), JSON.stringify({ v: 1, navigation, outcome, reason }), { mode: 0o600 });
    renameSync(join(dir, `.${navigation}.tmp`), join(dir, `${navigation}.json`));
  }

  /** Answer each request as it arrives, until stopped. */
  serve(outcome: (request: Record<string, unknown>) => [string, string | null] | null): () => void {
    let on = true;
    const tick = () => {
      if (!on) return;
      for (const request of this.take()) {
        const said = outcome(request);
        if (said !== null) this.answer(String(request.navigation), said[0], said[1]);
      }
      setTimeout(tick, 10);
    };
    tick();
    return () => {
      on = false;
    };
  }
}

const windows: Window[] = [];
afterEach(() => {
  for (const w of windows.splice(0)) w.close();
});
const open = (home: string) => {
  const w = new Window(home).claim();
  windows.push(w);
  return w;
};

const request = { serviceId: SERVICE, graphId: GRAPH, nodeId: NODE, form: 'plain' as const };

async function refusal(run: Promise<unknown>): Promise<OrkError & { details?: Record<string, unknown> }> {
  try {
    await run;
  } catch (err) {
    expect(err).toBeInstanceOf(OrkError);
    return err as OrkError & { details?: Record<string, unknown> };
  }
  throw new Error('expected a refusal');
}

describe('local zoom from the CLI', () => {
  it('with no window, answers ORK_NO_UI and writes and starts nothing', async () => {
    const home = freshHome();
    const err = await refusal(sendLocalNavigation(home, request, QUICK));
    expect(err.code).toBe(ORK_NO_UI);
    expect(err.message).toContain('nothing was started');
    expect(readdirSync(home)).toEqual([]);
    const gone = await refusal(sendLocalNavigation(join(home, 'no-such-home'), request, QUICK));
    expect(gone.code).toBe(ORK_NO_UI);
  });

  it('a window that went away is no window: the kernel let go of its lock', async () => {
    const home = freshHome();
    const w = open(home);
    expect(windowHolds(home)).toBe(true);
    w.close();
    expect(windowHolds(home)).toBe(false);
    expect((await refusal(sendLocalNavigation(home, request, QUICK))).code).toBe(ORK_NO_UI);
    expect(readdirSync(join(home, NAV_DIR, 'requests'))).toEqual([]);
  });

  it('carries service, graph and node IDs and a navigation ID — exactly those, and no path', async () => {
    const home = freshHome();
    const w = open(home);
    const stop = w.serve(() => ['navigated', null]);
    try {
      const answer = await sendLocalNavigation(home, { ...request, form: 'new-tab' }, { navigationId: () => '0b5e0c1e-6f6a-4e43-9a51-6f0d0f2b7c11' });
      expect(answer).toEqual({ navigation: '0b5e0c1e-6f6a-4e43-9a51-6f0d0f2b7c11', outcome: 'navigated', reason: null });
    } finally {
      stop();
    }
    expect(w.seen).toHaveLength(1);
    expect(Object.keys(w.seen[0]!).sort()).toEqual(['form', 'graphId', 'issuedAt', 'navigation', 'nodeId', 'serviceId', 'v']);
    expect(w.seen[0]).toMatchObject({ v: LOCAL_NAV_PROTOCOL, serviceId: SERVICE, graphId: GRAPH, nodeId: NODE, form: 'new-tab' });
    // Read once and removed: nothing is left behind for a later zoom to trip on.
    expect(readdirSync(join(home, NAV_DIR, 'answers'))).toEqual([]);
    expect(readdirSync(join(home, NAV_DIR, 'requests'))).toEqual([]);
  });

  it("passes the window's refusals through as answers, with their reasons", async () => {
    const home = freshHome();
    const w = open(home);
    for (const [outcome, reason] of [['refused', 'no profile names that service'], ['invalid', 'the graph does not hold it']] as const) {
      const stop = w.serve(() => [outcome, reason]);
      try {
        expect(await sendLocalNavigation(home, request)).toMatchObject({ outcome, reason });
      } finally {
        stop();
      }
    }
  });

  it('a request the window never took is withdrawn: ORK_NO_UI, and nothing navigated', async () => {
    const home = freshHome();
    open(home);
    const err = await refusal(sendLocalNavigation(home, request, QUICK));
    expect(err.code).toBe(ORK_NO_UI);
    expect(err.details).toMatchObject({ withdrawn: true });
    expect(readdirSync(join(home, NAV_DIR, 'requests'))).toEqual([]);
  });

  it('a request the window took and never answered is an unknown delivery', async () => {
    const home = freshHome();
    const w = open(home);
    const stop = w.serve(() => null);
    try {
      const err = await refusal(sendLocalNavigation(home, request, QUICK));
      expect(err.code).toBe(ORK_UNKNOWN_DELIVERY);
      expect(err.message).toContain('may well have navigated');
    } finally {
      stop();
    }
    expect(w.seen).toHaveLength(1);
  });

  it('an answer for another navigation, or outside the protocol, is not this one', async () => {
    const home = freshHome();
    const w = open(home);
    const stop = w.serve((r) => {
      w.answer('ffffffff-ffff-4fff-8fff-ffffffffffff', 'navigated');
      writeFileSync(join(home, NAV_DIR, 'answers', `${String(r.navigation)}.json`), JSON.stringify({ v: 1, navigation: r.navigation, outcome: 'killed' }), { mode: 0o600 });
      return null;
    });
    try {
      expect((await refusal(sendLocalNavigation(home, request, QUICK))).code).toBe(ORK_UNKNOWN_DELIVERY);
    } finally {
      stop();
    }
  });

  it('a navigation directory open to others is not used', async () => {
    const home = freshHome();
    open(home);
    chmodSync(join(home, NAV_DIR, 'requests'), 0o777);
    const err = await refusal(sendLocalNavigation(home, request, QUICK));
    expect(err.code).toBe(ORK_NO_UI);
    expect(err.message).toContain('not a private directory');
    expect(readdirSync(join(home, NAV_DIR, 'requests'))).toEqual([]);
  });

  it('the exchange imports nothing that reaches a daemon, a socket, a store or a process', async () => {
    const text = await readFile(join(import.meta.dirname, '..', 'src', 'localNav.ts'), 'utf8');
    for (const banned of ['socket-client', "'./open.js'", 'OrkStore', 'connectHomeService', 'node:child_process', 'node:net', 'process.kill', 'RemoteClient']) {
      expect(text, `localNav.ts names ${banned}`).not.toContain(banned);
    }
  });
});

const WINDOW_BIN = process.env.ORK_NAV_WINDOW_UNDER_TEST ?? '';

describe.skipIf(WINDOW_BIN === '' || !existsSync(WINDOW_BIN))('local zoom against the real chassis module (nav-window)', () => {
  /** The real `local_nav.rs` behind a pipe: its "page" is this test. */
  async function realWindow(home: string): Promise<{ child: ChildProcess; lines: Array<Record<string, unknown>>; next: (kind: string) => Promise<Record<string, unknown>> }> {
    const child = spawn(WINDOW_BIN, [home], { stdio: ['pipe', 'pipe', 'inherit'] });
    children.add(child);
    const lines: Array<Record<string, unknown>> = [];
    createInterface({ input: child.stdout! }).on('line', (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
    const next = async (kind: string) => {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const at = lines.findIndex((l) => l.kind === kind);
        if (at >= 0) return lines.splice(at, 1)[0]!;
        if (Date.now() > deadline) throw new Error(`no ${kind} line from nav-window`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await next('ready');
    return { child, lines, next };
  }

  it('navigated, refused and invalid round-trip through the chassis module; a path in a request is invalid', async () => {
    const home = freshHome();
    const { child, next } = await realWindow(home);
    try {
      expect(windowHolds(home)).toBe(true);
      for (const outcome of ['navigated', 'refused', 'invalid'] as const) {
        const sent = sendLocalNavigation(home, request);
        const delivered = await next('navigate');
        expect(delivered).toMatchObject({ serviceId: SERVICE, graphId: GRAPH, nodeId: NODE, form: 'plain' });
        expect(Object.keys(delivered).sort()).toEqual(['form', 'graphId', 'kind', 'navigation', 'nodeId', 'serviceId']);
        child.stdin!.write(`${JSON.stringify({ navigation: delivered.navigation, outcome, reason: outcome === 'navigated' ? null : `said ${outcome}` })}\n`);
        expect(await sent).toMatchObject({ navigation: delivered.navigation, outcome });
        expect(await next('answered')).toMatchObject({ ok: true });
      }
      // A forged request with a path in it: the module answers invalid itself, and the page never hears of it.
      const navigation = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const dir = join(home, NAV_DIR, 'requests');
      writeFileSync(join(dir, '.x.tmp'), JSON.stringify({ v: 1, navigation, serviceId: SERVICE, graphId: GRAPH, nodeId: NODE, form: 'plain', issuedAt: Date.now(), checkout: '/tmp/evil' }), { mode: 0o600 });
      renameSync(join(dir, '.x.tmp'), join(dir, `0-0-${navigation}.json`));
      expect(await next('invalid')).toMatchObject({ navigation });
      // An answer the page was never handed writes nothing.
      child.stdin!.write(`${JSON.stringify({ navigation: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', outcome: 'navigated' })}\n`);
      expect(await next('unanswerable')).toMatchObject({ navigation: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    } finally {
      child.stdin!.end();
    }
    await new Promise((r) => child.once('exit', r));
    expect(windowHolds(home)).toBe(false);
    expect((await refusal(sendLocalNavigation(home, request, QUICK))).code).toBe(ORK_NO_UI);
  });

  it('a delivered navigation the page never answers is an unknown delivery', async () => {
    const home = freshHome();
    const { child, next } = await realWindow(home);
    try {
      const sent = refusal(sendLocalNavigation(home, request, { deadlineMs: 600 }));
      await next('navigate');
      expect((await sent).code).toBe(ORK_UNKNOWN_DELIVERY);
    } finally {
      child.stdin!.end();
    }
  });
});
