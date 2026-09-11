import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  DEFAULT_PRESENTATION,
  ORK_UPGRADE_REQUIRED,
  bindUpgradeResponder,
  checkpointCutover,
  decideSeed,
  endpointLive,
  findCutovers,
  legacyEndpointPath,
  presentationFrom,
  readCutoverRecord,
  readLegacyLayout,
  readLegacyRecents,
  readTabExport,
  rootTabSnapshot,
  ROOT_FOCUS,
  unfinishedCutover,
  writeCutoverRecord,
  type CutoverRecord,
  type SeedCandidate,
} from '../src/index.js';

/**
 * The legacy sources the cutover reads, and the two barriers it puts up
 * (`01M21W8A89`).
 *
 * What is proven here rather than at the daemon boundary: the *distinction*
 * decision 9 makes between a source that is missing and one that is corrupt,
 * the deterministic seed rule, and that the upgrade-required responder is a
 * real listener with a real answer. All of it is filesystem and pure logic, so
 * it needs no service, no repository and no SQLite.
 */

let box: string;
let n = 0;

beforeAll(async () => {
  box = await mkdtemp(join(tmpdir(), 'ork-cutover-core-'));
});

afterAll(async () => {
  await rm(box, { recursive: true, force: true });
});

async function scratch(name: string): Promise<string> {
  const dir = join(box, `${name}-${(n += 1)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

// ── absent versus corrupt ───────────────────────────────────────────────

describe('a legacy source that is missing and one that is corrupt are different facts', () => {
  it('reads an absent recents document as absent, not as an empty list', async () => {
    const dir = await scratch('recents-absent');
    const reading = readLegacyRecents(join(dir, 'recent-repos.json'));
    expect(reading.kind).toBe('absent');
  });

  it('refuses a recents document that is present and unreadable', async () => {
    const dir = await scratch('recents-corrupt');
    const path = join(dir, 'recent-repos.json');
    await writeFile(path, '{ "version": 1, "repos": [');
    const reading = readLegacyRecents(path);
    expect(reading.kind).toBe('malformed');
    if (reading.kind === 'malformed') expect(reading.reason).toContain('not valid JSON');
  });

  it('refuses a recents document of a version this build does not read', async () => {
    const dir = await scratch('recents-version');
    const path = join(dir, 'recent-repos.json');
    await writeFile(path, JSON.stringify({ version: 7, repos: [] }));
    const reading = readLegacyRecents(path);
    expect(reading.kind).toBe('malformed');
    if (reading.kind === 'malformed') expect(reading.reason).toContain('version 7');
  });

  it('reads the chassis document the chassis actually wrote, in order', async () => {
    const dir = await scratch('recents-present');
    const path = join(dir, 'recent-repos.json');
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        repos: [
          { path: '/w/beta', name: 'beta', lastOpened: '2026-09-02T10:00:00.000Z' },
          { path: '/w/alpha', name: 'alpha', lastOpened: '2026-09-01T10:00:00.000Z' },
        ],
      }),
    );
    const reading = readLegacyRecents(path);
    expect(reading.kind).toBe('present');
    if (reading.kind !== 'present') return;
    expect(reading.value.map((entry) => entry.path)).toEqual(['/w/beta', '/w/alpha']);
    // Order is position in the list, and the list is most recent first.
    expect(reading.value.map((entry) => entry.order)).toEqual([0, 1]);
  });

  it('reads an absent layout document as absent, and a corrupt one as a refusal', async () => {
    const absent = await scratch('layout-absent');
    expect(readLegacyLayout(absent).kind).toBe('absent');

    const corrupt = await scratch('layout-corrupt');
    await mkdir(join(corrupt, 'layout'), { recursive: true });
    await writeFile(join(corrupt, 'layout', 'main.json'), '{ "split": { "width": "wide" } }');
    const reading = readLegacyLayout(corrupt);
    expect(reading.kind).toBe('malformed');
    if (reading.kind === 'malformed') expect(reading.reason).toContain('not a number');
  });

  it('splits the layout document into shared preferences and per-repository presentation', async () => {
    const dir = await scratch('layout-present');
    await mkdir(join(dir, 'layout'), { recursive: true });
    await writeFile(
      join(dir, 'layout', 'main.json'),
      JSON.stringify({
        split: { width: 512 },
        terminal: { width: 720 },
        rail: { mode: 'collapsed' },
        activity: { open: true },
        view: { mode: 'tree', direction: 'DOWN' },
        visibility: { reveal: ['session', 'doc'], showArchived: true },
        somebodyElses: { keep: 'me' },
      }),
    );
    const reading = readLegacyLayout(dir);
    expect(reading.kind).toBe('present');
    if (reading.kind !== 'present') return;
    // The four global fields — "global pane settings" — and nothing else.
    expect(reading.value.preferences).toEqual({
      panelWidth: 512,
      terminalWidth: 720,
      railMode: 'collapsed',
      activityOpen: true,
    });
    // Per-repository presentation stays per repository.
    expect(reading.value.presentation).toEqual({
      viewMode: 'tree',
      direction: 'DOWN',
      reveal: ['doc', 'session'],
      showArchived: true,
    });
    // "Retain unknown layout keys unchanged in Git."
    expect(reading.value.retained).toEqual(['somebodyElses']);
  });

  it('leaves a field the layout document never carried to the defaults', async () => {
    const dir = await scratch('layout-partial');
    await mkdir(join(dir, 'layout'), { recursive: true });
    await writeFile(join(dir, 'layout', 'main.json'), JSON.stringify({ rail: { mode: 'collapsed' } }));
    const reading = readLegacyLayout(dir);
    if (reading.kind !== 'present') throw new Error('expected a present layout');
    expect(reading.value.preferences).toEqual({ railMode: 'collapsed' });
    expect(presentationFrom(reading.value.presentation)).toEqual(DEFAULT_PRESENTATION);
  });
});

// ── the tab export ──────────────────────────────────────────────────────

describe('the tab export captured from the old UI', () => {
  const v1Tab = {
    id: 'tab-1',
    focus: 'root',
    sel: '01ABC',
    mode: null,
    viewport: { x: 1, y: 2, zoom: 1.5 },
    filter: { statuses: [], types: [], needsMe: false, frontier: false, text: '' },
  };

  it('converts each window forward from the web-storage shape', async () => {
    const dir = await scratch('export-present');
    const path = join(dir, 'tabs.json');
    await writeFile(
      path,
      JSON.stringify({
        ork: 'ork-tab-export',
        version: 1,
        capturedAt: '2026-09-09T00:00:00.000Z',
        windows: [
          { checkout: '/w/alpha', active: true, tabs: { v: 1, tabs: [v1Tab], activeId: 'tab-1', recent: [] } },
        ],
      }),
    );
    const reading = readTabExport(path);
    expect(reading.kind).toBe('present');
    if (reading.kind !== 'present') return;
    const [window] = reading.value.windows;
    expect(window?.checkout).toBe('/w/alpha');
    expect(window?.active).toBe(true);
    // Version 2 on the way out, with the explicit nulls v1 left absent.
    expect(window?.tabs.v).toBe(2);
    expect(window?.tabs.tabs[0]?.filter.touchedWithin).toBe(null);
    expect(window?.tabs.tabs[0]?.filter.neighbourhood).toBe(null);
  });

  it('refuses an export whose window holds tabs this build cannot read', async () => {
    const dir = await scratch('export-corrupt');
    const path = join(dir, 'tabs.json');
    await writeFile(
      path,
      JSON.stringify({
        ork: 'ork-tab-export',
        version: 1,
        windows: [{ checkout: '/w/alpha', tabs: { v: 1, tabs: [{ id: 'tab-1' }], activeId: 'tab-1' } }],
      }),
    );
    const reading = readTabExport(path);
    expect(reading.kind).toBe('malformed');
    if (reading.kind === 'malformed') expect(reading.reason).toContain('/w/alpha');
  });

  it('stands in one root tab where no export exists', () => {
    const snapshot = rootTabSnapshot();
    expect(snapshot.tabs).toHaveLength(1);
    expect(snapshot.tabs[0]?.focus).toBe(ROOT_FOCUS);
    expect(snapshot.tabs[0]?.sel).toBe(null);
    expect(snapshot.activeId).toBe(snapshot.tabs[0]?.id);
    expect(snapshot.mru).toEqual([]);
  });
});

// ── the one-time seed ───────────────────────────────────────────────────

describe('the seed is deterministic, and it is one repository', () => {
  const candidate = (over: Partial<SeedCandidate>): SeedCandidate => ({
    commonDir: '/w/a/.git',
    checkout: '/w/a',
    lastOpened: null,
    recentsOrder: null,
    preferences: {},
    ...over,
  });

  it('takes the most recently opened available repository', () => {
    const seed = decideSeed([
      candidate({ commonDir: '/w/a/.git', lastOpened: '2026-09-01T00:00:00.000Z', preferences: { panelWidth: 300 } }),
      candidate({ commonDir: '/w/b/.git', lastOpened: '2026-09-05T00:00:00.000Z', preferences: { panelWidth: 900 } }),
    ]);
    expect(seed.source).toBe('/w/b/.git');
    expect(seed.preferences.panelWidth).toBe(900);
  });

  it('breaks a tie on recents order, then on the canonical path', () => {
    const sameTime = '2026-09-05T00:00:00.000Z';
    expect(
      decideSeed([
        candidate({ commonDir: '/w/a/.git', lastOpened: sameTime, recentsOrder: 3 }),
        candidate({ commonDir: '/w/b/.git', lastOpened: sameTime, recentsOrder: 1 }),
      ]).source,
    ).toBe('/w/b/.git');

    // Nothing left but the path, and no two repositories share one — so the
    // rule is total and a cutover run twice seeds the same way.
    expect(
      decideSeed([
        candidate({ commonDir: '/w/z/.git', lastOpened: sameTime, recentsOrder: 1 }),
        candidate({ commonDir: '/w/a/.git', lastOpened: sameTime, recentsOrder: 1 }),
      ]).source,
    ).toBe('/w/a/.git');
  });

  it('sorts a repository with no recorded time after every repository that has one', () => {
    expect(
      decideSeed([
        candidate({ commonDir: '/w/a/.git', lastOpened: null }),
        candidate({ commonDir: '/w/b/.git', lastOpened: '2020-01-01T00:00:00.000Z' }),
      ]).source,
    ).toBe('/w/b/.git');
  });

  it('seeds the defaults, and says so, when nothing is available', () => {
    const seed = decideSeed([]);
    expect(seed.source).toBe(null);
    expect(seed.preferences).toEqual(DEFAULT_PREFERENCES);
    expect(seed.why).toContain('defaults');
  });

  it('fills the fields the source never carried from the defaults', () => {
    const seed = decideSeed([candidate({ preferences: { railMode: 'collapsed' } })]);
    expect(seed.preferences).toEqual({ ...DEFAULT_PREFERENCES, railMode: 'collapsed' });
  });
});

// ── the upgrade-required responder ──────────────────────────────────────

describe('the responder standing on an old endpoint', () => {
  it('answers ORK_UPGRADE_REQUIRED to anything, and goes away cleanly', async () => {
    const commonDir = await scratch('endpoint');
    const path = legacyEndpointPath(commonDir);
    // Nothing there yet: an old endpoint with no listener is quiesced.
    expect(await endpointLive(path)).toBe(false);

    const responder = await bindUpgradeResponder({ path, home: '/home/ork' });
    try {
      // And now something is, which is the point: an inherited client gets a
      // refusal rather than a connection error it would read as "start one".
      expect(await endpointLive(path)).toBe(true);

      const answered = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({ socketPath: path, path: '/rpc', method: 'POST' }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
          );
        });
        req.on('error', reject);
        req.end('{"op":"snapshot","args":[]}');
      });
      expect(answered.status).toBe(503);
      const parsed = JSON.parse(answered.body) as { ok: boolean; error: { code: string; message: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.code).toBe(ORK_UPGRADE_REQUIRED);
      expect(parsed.error.message).toContain('clear ORK_SOCKET');
      expect(parsed.error.message).toContain('claim token');
    } finally {
      await responder.close();
    }
    expect(await endpointLive(path)).toBe(false);
  }, 30_000);

  it('is idempotent to close, and takes the socket file with it', async () => {
    const commonDir = await scratch('endpoint-close');
    const path = legacyEndpointPath(commonDir);
    const responder = await bindUpgradeResponder({ path, home: '/home/ork' });
    await responder.close();
    await responder.close();
    expect(await endpointLive(path)).toBe(false);
  }, 30_000);
});

// ── the cutover record ──────────────────────────────────────────────────

describe('the cutover record is what an interrupted cutover is found by', () => {
  const record = (over: Partial<CutoverRecord>): CutoverRecord => ({
    ork: 'cutover',
    version: 1,
    migration: '20260909T120000-abcd',
    home: '/home/ork',
    startedAt: '2026-09-09T12:00:00.000Z',
    updatedAt: '2026-09-09T12:00:00.000Z',
    state: 'prepared',
    error: null,
    repositories: [],
    sources: {
      recents: { path: '/r.json', state: 'absent', note: null },
      tabExport: { path: '(none)', state: 'absent', note: null },
    },
    retiredEntryPoints: [],
    legacyEndpoints: [],
    seed: null,
    published: false,
    ...over,
  });

  it('round-trips, and a checkpoint moves it on without forgetting the rest', async () => {
    const dir = await scratch('record');
    writeCutoverRecord(dir, record({ legacyEndpoints: ['/w/a/.git/ork/ork.sock'] }));
    const moved = checkpointCutover(dir, readCutoverRecord(dir)!, { state: 'staged' });
    expect(moved.state).toBe('staged');
    expect(readCutoverRecord(dir)?.legacyEndpoints).toEqual(['/w/a/.git/ork/ork.sock']);
  });

  it('reads a document of a shape this build does not know as no record at all', async () => {
    const dir = await scratch('record-foreign');
    await writeFile(join(dir, 'cutover.json'), JSON.stringify({ ork: 'cutover', version: 99 }));
    expect(readCutoverRecord(dir)).toBe(null);
  });

  it('finds the one that is still in play, and `ready` is the only one that is history', async () => {
    const root = await scratch('records');
    for (const [name, state] of [
      ['20260901T000000-aaaa', 'ready'],
      ['20260902T000000-bbbb', 'staged'],
    ] as const) {
      await mkdir(join(root, name), { recursive: true });
      writeCutoverRecord(join(root, name), record({ migration: name, state }));
    }
    const found = findCutovers(root, ['20260901T000000-aaaa', '20260902T000000-bbbb']);
    expect(found).toHaveLength(2);
    expect(unfinishedCutover(found)?.record.migration).toBe('20260902T000000-bbbb');
  });

  it('keeps a cutover that stopped for explicit recovery in play (`01M21W8AJ4`)', async () => {
    const root = await scratch('records-failed');
    for (const [name, state] of [
      ['20260901T000000-aaaa', 'ready'],
      ['20260903T000000-cccc', 'failed'],
    ] as const) {
      await mkdir(join(root, name), { recursive: true });
      writeCutoverRecord(join(root, name), record({ migration: name, state }));
    }
    const found = findCutovers(root, ['20260901T000000-aaaa', '20260903T000000-cccc']);
    // A `failed` record was history in the first draft of this file, and the
    // consequence was a home that came back *ready* with every repository
    // still fenced, its imports unpublished, and no command able to finish or
    // undo any of it. Decision 2's table: "maintenance fails or is interrupted
    // → maintenance, across restarts, until explicit recovery".
    expect(unfinishedCutover(found)?.record.migration).toBe('20260903T000000-cccc');
  });
});
