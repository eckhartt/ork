import { execFile } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  DEFAULT_PRESENTATION,
  ORK_HANDLE_INVALID,
  ORK_STATE_REFERENCE,
  ORK_VIEW_UNSUPPORTED,
  OrkStore,
  SNAPSHOT_VERSION,
  artifactBuild,
  homeLockPath,
  homeSocketPath,
  type ApplicationState,
  type RepoOpenResult,
  type RepositoryView,
  type RpcResponse,
  type SessionOpenResult,
  type TabSnapshot,
} from '@ork/core';
import { OrkDaemon } from '../src/server.js';

/**
 * The arrangement, at the daemon client boundary (`01M21W86W9`).
 *
 * Everything here goes over a real socket into a real service with real
 * SQLite behind it, because that is where the contract is: the two global
 * operations reject a handle, the two view operations require one, and what a
 * restart brings back is what a restart brings back.
 *
 * The restart is the point of several of these. A round trip through
 * `daemon.stop()` and a fresh election on the same home is the only way to
 * tell durable state from a map somebody left in memory, and it is what
 * testing gate 7 asks for in as many words.
 *
 * Isolated Ork homes under a temp directory, disposable repositories, always.
 * Nothing here touches `~/.ork`.
 */

const execFileP = promisify(execFile);
const BUILD = artifactBuild().id;

let box: string;
let n = 0;
const daemons: OrkDaemon[] = [];
const held = new Map<string, number>();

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
    req.on('timeout', () => {
      req.destroy(new Error('rpc timeout'));
    });
    req.end(payload);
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

/** An elected daemon on a home. The same home twice is a restart. */
async function elect(home: string): Promise<OrkDaemon> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  let fd = held.get(home);
  if (fd === undefined) {
    fd = openSync(homeLockPath(home), 'a', 0o600);
    held.set(home, fd);
  }
  const daemon = await OrkDaemon.start({ ui: false, home, homeLockFd: fd });
  daemons.push(daemon);
  return daemon;
}

function homeNamed(name: string): string {
  return join(box, `${name}-${(n += 1)}`);
}

async function session(socketPath: string): Promise<string> {
  const opened = ok(await rpc(socketPath, { op: 'session.open', args: [] })) as SessionOpenResult;
  return opened.session;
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

/** Every commit on the data branch, so a presentation edit can be shown to add none. */
async function commits(repo: string): Promise<string[]> {
  const branches = await execFileP('git', ['branch', '--format=%(refname:short)'], { cwd: repo });
  const names = branches.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (const branch of names) {
    const log = await execFileP('git', ['log', '--format=%H', branch], { cwd: repo });
    out.push(...log.stdout.split('\n').filter(Boolean));
  }
  return out.sort();
}

/** A minimal valid snapshot: one tab, at `focus`. */
function snapshotAt(focus: string, id = 'tab-1'): TabSnapshot {
  return {
    v: SNAPSHOT_VERSION,
    tabs: [
      {
        id,
        focus,
        sel: null,
        mode: null,
        viewport: null,
        filter: {
          statuses: [],
          types: [],
          needsMe: false,
          frontier: false,
          touchedWithin: null,
          text: '',
          neighbourhood: null,
        },
      },
    ],
    activeId: id,
    mru: [],
  };
}

/** A session with one repository open on it, and its handle. */
async function opened(
  socket: string,
  repo: string,
): Promise<{ session: string; handle: string; registration: string }> {
  const id = await session(socket);
  const result = ok(
    await rpc(socket, { op: 'repo.open', args: [{ checkout: repo }], session: id }),
  ) as RepoOpenResult;
  return { session: id, handle: result.handle, registration: result.registration.id };
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-arrangement-')));
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
}, 120_000);

afterAll(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const fd of held.values()) closeSync(fd);
  held.clear();
  await rm(box, { recursive: true, force: true });
});

describe('the application state is global, and says so', () => {
  it('reads the specification’s defaults on a fresh home, without writing a row', async () => {
    const daemon = await elect(homeNamed('fresh'));
    const socket = homeSocketPath(daemon.home);
    const id = await session(socket);

    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.open).toEqual([]);
    expect(state.selected).toBeNull();
    expect(state.preferences).toEqual(DEFAULT_PREFERENCES);
    // Left for the cutover (`01M21W8A89`) to set, and set by nothing here.
    expect(state.globalSeedCompleted).toBe(false);
  }, 60_000);

  it('rejects a repository handle instead of reading it as a selection', async () => {
    const daemon = await elect(homeNamed('reject-handle'));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('rejecting');
    const { session: id, handle } = await opened(socket, repo);

    for (const op of ['state.read', 'state.patch']) {
      const answer = refusal(await rpc(socket, { op, args: [{}], session: id, handle }));
      expect(answer.code, op).toBe(ORK_HANDLE_INVALID);
      expect(answer.message).toMatch(/global operation/);
    }
    // And the same request without the handle is served.
    ok(await rpc(socket, { op: 'state.read', args: [], session: id }));
  }, 60_000);

  it('refuses a field that is not a global preference', async () => {
    const daemon = await elect(homeNamed('bad-field'));
    const socket = homeSocketPath(daemon.home);
    const id = await session(socket);

    expect(
      refusal(
        await rpc(socket, {
          op: 'state.patch',
          args: [{ preferences: { terminalWidth: 700, fontSize: 12 } }],
          session: id,
        }),
      ).message,
    ).toMatch(/'fontSize' is not a global preference/);
    // Nothing was written: the whole patch is one transaction.
    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.preferences).toEqual(DEFAULT_PREFERENCES);
  }, 60_000);
});

describe('preferences are patched field by field', () => {
  it('does not let two edits to different fields clobber each other', async () => {
    const daemon = await elect(homeNamed('patch-fields'));
    const socket = homeSocketPath(daemon.home);
    const id = await session(socket);

    // Two windows, each holding a stale copy of the whole object: the first
    // sets the terminal width, the second sets the panel width *without ever
    // having read* the first's value. A whole-object write would put the
    // terminal width back to 600.
    await rpc(socket, { op: 'state.patch', args: [{ preferences: { terminalWidth: 720 } }], session: id });
    await rpc(socket, { op: 'state.patch', args: [{ preferences: { panelWidth: 500 } }], session: id });

    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.preferences).toEqual({
      terminalWidth: 720,
      panelWidth: 500,
      railMode: 'auto',
      activityOpen: false,
      terminalShell: 'plain',
    });
  }, 60_000);

  it('takes the later accepted value for the same field', async () => {
    const daemon = await elect(homeNamed('later-wins'));
    const socket = homeSocketPath(daemon.home);
    const id = await session(socket);

    // Concurrent, and answered in the order the driver's mutex accepted them:
    // whichever landed second is what the row holds, and the *replies* say
    // which that was — acknowledgement follows commit, so the last reply's
    // value is the stored one.
    const answers = await Promise.all([
      rpc(socket, { op: 'state.patch', args: [{ preferences: { railMode: 'collapsed' } }], session: id }),
      rpc(socket, { op: 'state.patch', args: [{ preferences: { railMode: 'auto' } }], session: id }),
    ]);
    const last = (ok(answers[answers.length - 1]!) as ApplicationState).preferences.railMode;
    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.preferences.railMode).toBe(last);
  }, 60_000);
});

describe('open and selected move together, and their references are checked', () => {
  it('refuses a dangling open-list entry and leaves the state alone', async () => {
    const daemon = await elect(homeNamed('dangling'));
    const socket = homeSocketPath(daemon.home);
    const id = await session(socket);

    const answer = refusal(
      await rpc(socket, {
        op: 'state.patch',
        args: [{ open: [{ kind: 'registration', id: 'nothing-here' }] }],
        session: id,
      }),
    );
    expect(answer.code).toBe(ORK_STATE_REFERENCE);
    expect(answer.message).toMatch(/no record of/);

    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.open).toEqual([]);
  }, 60_000);

  it('refuses a legacy-recent entry this home has no record of', async () => {
    const daemon = await elect(homeNamed('dangling-recent'));
    const socket = homeSocketPath(daemon.home);
    const id = await session(socket);

    expect(
      refusal(
        await rpc(socket, {
          op: 'state.patch',
          args: [{ open: [{ kind: 'legacy-recent', id: 'ghost' }] }],
          session: id,
        }),
      ).code,
    ).toBe(ORK_STATE_REFERENCE);
  }, 60_000);

  it('refuses a selected entry that is not in the open list', async () => {
    const daemon = await elect(homeNamed('selected-outside'));
    const socket = homeSocketPath(daemon.home);
    const one = await makeRepo('sel-one');
    const two = await makeRepo('sel-two');
    const first = await opened(socket, one);
    const second = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: two }], session: first.session }),
    ) as RepoOpenResult;

    const answer = refusal(
      await rpc(socket, {
        op: 'state.patch',
        args: [
          {
            open: [{ kind: 'registration', id: first.registration }],
            selected: { kind: 'registration', id: second.registration.id },
          },
        ],
        session: first.session,
      }),
    );
    expect(answer.code).toBe(ORK_STATE_REFERENCE);
    expect(answer.message).toMatch(/not in the open list/);
  }, 60_000);

  it('refuses an open list that drops the stored selection without naming a successor', async () => {
    const daemon = await elect(homeNamed('orphan-selection'));
    const socket = homeSocketPath(daemon.home);
    const one = await makeRepo('orphan-one');
    const { session: id, registration } = await opened(socket, one);

    ok(
      await rpc(socket, {
        op: 'state.patch',
        args: [
          {
            open: [{ kind: 'registration', id: registration }],
            selected: { kind: 'registration', id: registration },
          },
        ],
        session: id,
      }),
    );
    // The close that forgot to say what to select next.
    expect(
      refusal(await rpc(socket, { op: 'state.patch', args: [{ open: [] }], session: id })).code,
    ).toBe(ORK_STATE_REFERENCE);
    // Both halves are still there: the patch was one transaction.
    const state = ok(await rpc(socket, { op: 'state.read', args: [], session: id })) as ApplicationState;
    expect(state.open.map((e) => e.id)).toEqual([registration]);
    expect(state.selected).toEqual({ kind: 'registration', id: registration });
  }, 60_000);

  it('refuses the same entry twice', async () => {
    const daemon = await elect(homeNamed('duplicate'));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('dup');
    const { session: id, registration } = await opened(socket, repo);

    expect(
      refusal(
        await rpc(socket, {
          op: 'state.patch',
          args: [
            {
              open: [
                { kind: 'registration', id: registration },
                { kind: 'registration', id: registration },
              ],
            },
          ],
          session: id,
        }),
      ).message,
    ).toMatch(/twice/);
  }, 60_000);
});

describe('a repository view belongs to the handle that names it', () => {
  it('requires a handle, and takes the registration from it', async () => {
    const daemon = await elect(homeNamed('view-handle'));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('view-one');
    const { session: id, handle } = await opened(socket, repo);

    // No handle at all: the same refusal a graph op gets.
    expect(refusal(await rpc(socket, { op: 'view.read', args: [], session: id })).code).toBe(
      ORK_HANDLE_INVALID,
    );
    // A handle that is not this session's.
    expect(
      refusal(await rpc(socket, { op: 'view.read', args: [], session: id, handle: 'invented' })).code,
    ).toBe(ORK_HANDLE_INVALID);

    const view = ok(await rpc(socket, { op: 'view.read', args: [], session: id, handle })) as RepositoryView;
    expect(view.tabs).toBeNull();
    expect(view.presentation).toEqual(DEFAULT_PRESENTATION);
    expect(view.refusal).toBeNull();
  }, 60_000);

  it('keeps two repositories’ tabs apart even where their node ids agree', async () => {
    const daemon = await elect(homeNamed('two-views'));
    const socket = homeSocketPath(daemon.home);
    const one = await makeRepo('view-a');
    const two = await makeRepo('view-b');
    const first = await opened(socket, one);
    const second = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: two }], session: first.session }),
    ) as RepoOpenResult;

    // ROOT is the same string in every graph — that is exactly the aliasing
    // hazard the registration key exists to close.
    await rpc(socket, {
      op: 'view.write',
      args: [{ tabs: snapshotAt('ROOT', 'a-1') }],
      session: first.session,
      handle: first.handle,
    });
    await rpc(socket, {
      op: 'view.write',
      args: [{ tabs: snapshotAt('ROOT', 'b-1') }],
      session: first.session,
      handle: second.handle,
    });

    const a = ok(
      await rpc(socket, { op: 'view.read', args: [], session: first.session, handle: first.handle }),
    ) as RepositoryView;
    const b = ok(
      await rpc(socket, { op: 'view.read', args: [], session: first.session, handle: second.handle }),
    ) as RepositoryView;
    expect(a.tabs!.tabs[0]!.id).toBe('a-1');
    expect(b.tabs!.tabs[0]!.id).toBe('b-1');
    expect(a.registration).not.toBe(b.registration);
  }, 60_000);

  it('patches presentation field by field and refuses a field that is not one', async () => {
    const daemon = await elect(homeNamed('presentation'));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('present');
    const { session: id, handle } = await opened(socket, repo);

    await rpc(socket, { op: 'view.write', args: [{ presentation: { viewMode: 'tree' } }], session: id, handle });
    const after = ok(
      await rpc(socket, { op: 'view.write', args: [{ presentation: { direction: 'DOWN' } }], session: id, handle }),
    ) as RepositoryView;
    expect(after.presentation).toEqual({
      viewMode: 'tree',
      direction: 'DOWN',
      reveal: [],
      showArchived: false,
    });

    expect(
      refusal(
        await rpc(socket, { op: 'view.write', args: [{ presentation: { zoom: 2 } }], session: id, handle }),
      ).message,
    ).toMatch(/not a graph presentation field/);
  }, 60_000);

  it('produces no commit on the data branch', async () => {
    const daemon = await elect(homeNamed('no-commits'));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('quiet');
    const { session: id, handle } = await opened(socket, repo);
    const before = await commits(repo);

    await rpc(socket, {
      op: 'view.write',
      args: [{ presentation: { viewMode: 'tree', showArchived: true }, tabs: snapshotAt('ROOT') }],
      session: id,
      handle,
    });
    await rpc(socket, { op: 'state.patch', args: [{ preferences: { panelWidth: 480 } }], session: id });

    // "Presentation changes produce no Git commits" (decision 7). The whole
    // arrangement now lives in SQLite, so the graph's history records work.
    expect(await commits(repo)).toEqual(before);
  }, 60_000);
});

describe('an unknown tab-snapshot shape is refused, and preserved', () => {
  it('refuses a snapshot from a later build and writes nothing', async () => {
    const daemon = await elect(homeNamed('future-shape'));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('future');
    const { session: id, handle } = await opened(socket, repo);

    const good = snapshotAt('ROOT', 'known');
    ok(await rpc(socket, { op: 'view.write', args: [{ tabs: good }], session: id, handle }));

    const answer = refusal(
      await rpc(socket, {
        op: 'view.write',
        args: [{ tabs: { ...good, v: SNAPSHOT_VERSION + 7 } }],
        session: id,
        handle,
      }),
    );
    expect(answer.code).toBe(ORK_VIEW_UNSUPPORTED);
    expect(answer.message).toMatch(/nothing was written/);

    const view = ok(await rpc(socket, { op: 'view.read', args: [], session: id, handle })) as RepositoryView;
    expect(view.tabs!.tabs[0]!.id).toBe('known');
  }, 60_000);

  it('refuses a stored snapshot it cannot read, and moves it aside rather than over', async () => {
    const home = homeNamed('quarantine');
    const daemon = await elect(home);
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('quarantined');
    const { session: id, handle, registration } = await opened(socket, repo);
    ok(await rpc(socket, { op: 'view.write', args: [{ tabs: snapshotAt('ROOT') }], session: id, handle }));

    // A row a later build wrote, put there the only way a test can: through
    // the service's own local state, which is the writer.
    const alien = JSON.stringify({ v: 99, tabs: 'whatever a later build stores' });
    await daemon.localState!.guard('a later build’s snapshot', (db) =>
      db
        .updateTable('repository_views')
        .set({ tab_snapshot: alien })
        .where('registration_id', '=', registration)
        .execute(),
    );

    // Read: refused, and never handed back as tabs.
    const read = ok(await rpc(socket, { op: 'view.read', args: [], session: id, handle })) as RepositoryView;
    expect(read.tabs).toBeNull();
    expect(read.refusal).toMatch(/version 99/);

    // Write: the unreadable document moves into quarantine rather than being
    // overwritten. "Preserved for diagnosis and refused rather than silently
    // erased" is a column, and this is the column.
    ok(await rpc(socket, { op: 'view.write', args: [{ tabs: snapshotAt('ROOT', 'new') }], session: id, handle }));
    const row = await daemon.localState!.guard('the quarantined document', (db) =>
      db
        .selectFrom('repository_views')
        .select(['tab_snapshot', 'tab_snapshot_quarantine'])
        .where('registration_id', '=', registration)
        .executeTakeFirst(),
    );
    expect(row!.tab_snapshot_quarantine).toBe(alien);
    expect(JSON.parse(row!.tab_snapshot!).tabs[0].id).toBe('new');
  }, 60_000);
});

describe('the arrangement survives a real daemon restart', () => {
  it('brings back the open list, the selection, the preferences, the tabs and the presentation', async () => {
    const home = homeNamed('restart');
    const one = await makeRepo('restart-a');
    const two = await makeRepo('restart-b');

    const first = await elect(home);
    const socket = homeSocketPath(first.home);
    const a = await opened(socket, one);
    const b = ok(
      await rpc(socket, { op: 'repo.open', args: [{ checkout: two }], session: a.session }),
    ) as RepoOpenResult;

    ok(
      await rpc(socket, {
        op: 'state.patch',
        args: [
          {
            open: [
              { kind: 'registration', id: a.registration },
              { kind: 'registration', id: b.registration.id },
            ],
            selected: { kind: 'registration', id: b.registration.id },
            preferences: { terminalWidth: 815, panelWidth: 505, railMode: 'collapsed', activityOpen: true },
          },
        ],
        session: a.session,
      }),
    );

    const tabs: TabSnapshot = {
      v: SNAPSHOT_VERSION,
      tabs: [
        { ...snapshotAt('ROOT', 'first').tabs[0]!, viewport: { x: 12, y: -30, zoom: 1.5 } },
        {
          ...snapshotAt('ROOT', 'second').tabs[0]!,
          sel: 'ROOT',
          mode: 'subtree',
          filter: {
            statuses: ['todo'],
            types: ['feature'],
            needsMe: true,
            frontier: false,
            touchedWithin: 7,
            text: 'arrangement',
            neighbourhood: { anchor: 'ROOT', hops: 2 },
          },
        },
      ],
      activeId: 'second',
      mru: ['first'],
    };
    ok(await rpc(socket, { op: 'view.write', args: [{ tabs }], session: a.session, handle: a.handle }));
    ok(
      await rpc(socket, {
        op: 'view.write',
        args: [{ presentation: { viewMode: 'tree', direction: 'DOWN', reveal: ['doc'], showArchived: true } }],
        session: a.session,
        handle: b.handle,
      }),
    );

    await first.stop();
    daemons.splice(daemons.indexOf(first), 1);

    // A new service, a new epoch, a new session: nothing in memory survives.
    const second = await elect(home);
    const socket2 = homeSocketPath(second.home);
    const id2 = await session(socket2);

    const state = ok(await rpc(socket2, { op: 'state.read', args: [], session: id2 })) as ApplicationState;
    expect(state.open.map((e) => e.id)).toEqual([a.registration, b.registration.id]);
    // Resolved: the checkout each entry has to be reopened with rides along,
    // because an entry is an ID and `repo.open` takes a path.
    expect(state.open.map((e) => e.checkout)).toEqual([one, two]);
    expect(state.open.every((e) => e.availability === 'available')).toBe(true);
    expect(state.selected).toEqual({ kind: 'registration', id: b.registration.id });
    expect(state.preferences).toEqual({
      terminalWidth: 815,
      panelWidth: 505,
      railMode: 'collapsed',
      activityOpen: true,
      terminalShell: 'plain',
    });

    const again = await opened(socket2, one);
    expect(again.registration, 'one repository, one registration').toBe(a.registration);
    const view = ok(
      await rpc(socket2, { op: 'view.read', args: [], session: again.session, handle: again.handle }),
    ) as RepositoryView;
    expect(view.tabs).toEqual(tabs);

    const other = ok(
      await rpc(socket2, { op: 'repo.open', args: [{ checkout: two }], session: again.session }),
    ) as RepoOpenResult;
    const otherView = ok(
      await rpc(socket2, { op: 'view.read', args: [], session: again.session, handle: other.handle }),
    ) as RepositoryView;
    expect(otherView.presentation).toEqual({
      viewMode: 'tree',
      direction: 'DOWN',
      reveal: ['doc'],
      showArchived: true,
    });
  }, 120_000);

  it('keeps a closed repository’s view row for a later reopen', async () => {
    const daemon = await elect(homeNamed('close-keeps'));
    const socket = homeSocketPath(daemon.home);
    const repo = await makeRepo('closing-view');
    const { session: id, handle } = await opened(socket, repo);
    ok(await rpc(socket, { op: 'view.write', args: [{ tabs: snapshotAt('ROOT', 'kept') }], session: id, handle }));

    ok(await rpc(socket, { op: 'repo.close', args: [handle], session: id }));

    const again = await opened(socket, repo);
    const view = ok(
      await rpc(socket, { op: 'view.read', args: [], session: again.session, handle: again.handle }),
    ) as RepositoryView;
    expect(view.tabs!.tabs[0]!.id).toBe('kept');
  }, 60_000);
});
