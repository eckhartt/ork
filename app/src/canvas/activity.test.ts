import { describe, expect, it } from 'vitest';
import type { ActivityCommit } from '@ork/core/types';
import {
  COALESCE_WINDOW_MS,
  ENTRY_WINDOW,
  dayLabel,
  deriveEntries,
  groupByDay,
  keywordColor,
  parseSubject,
  relativeTime,
  verbColor,
  type NodeEntry,
  type SystemEntry,
} from './activity.js';
import { readActivityOpen, writeActivityOpen } from './activityPrefs.js';
import { TEST_CONFIG, graph, node } from './fixture.js';

/** A commit at an offset (ms) from a fixed base, newest-first lists built by hand. */
const BASE = new Date(2026, 7, 14, 12, 0, 0).getTime(); // local noon, TZ-safe day math
const commit = (subject: string, atMs: number, hash = `h${atMs}`): ActivityCommit => ({
  hash,
  timestamp: new Date(atMs).toISOString(),
  subject,
});

// ── the subject grammar, shape for shape as store.ts writes it ───────────

describe('parseSubject', () => {
  it('parses every node verb the store writes', () => {
    expect(parseSubject('node: create 01KZZWDFHTKDKVC2BSGZ5RPW3C filter-bar-left-rail')).toEqual({
      kind: 'node',
      verb: 'create',
      id: '01KZZWDFHTKDKVC2BSGZ5RPW3C',
      slug: 'filter-bar-left-rail',
    });
    expect(parseSubject('node: status 01KZZH05M92DGYQDKQT0M7S26H → done')).toEqual({
      kind: 'node',
      verb: 'status',
      id: '01KZZH05M92DGYQDKQT0M7S26H',
      status: 'done',
    });
    expect(parseSubject('node: body 01KZZH05M92DGYQDKQT0M7S26H')).toEqual({
      kind: 'node',
      verb: 'body',
      id: '01KZZH05M92DGYQDKQT0M7S26H',
    });
    expect(parseSubject('node: meta 01KZZWDFHTKDKVC2BSGZ5RPW3C')).toEqual({
      kind: 'node',
      verb: 'meta',
      id: '01KZZWDFHTKDKVC2BSGZ5RPW3C',
    });
    expect(parseSubject('node: retitle 01KZZJEQ0TPA1YP0PEJC2HKC6W')).toEqual({
      kind: 'node',
      verb: 'retitle',
      id: '01KZZJEQ0TPA1YP0PEJC2HKC6W',
    });
    expect(parseSubject('node: bind 01KZZH05M92DGYQDKQT0M7S26H (pr,branch)')).toEqual({
      kind: 'node',
      verb: 'bind',
      id: '01KZZH05M92DGYQDKQT0M7S26H',
      fields: ['pr', 'branch'],
    });
    expect(parseSubject('node: edge 01KZZW49KX6MQ71XEEE62JS2DE -blocks→ 01KZZW4JJVGFDFFHTB281CS6PV')).toEqual({
      kind: 'node',
      verb: 'edge',
      id: '01KZZW49KX6MQ71XEEE62JS2DE',
      edgeType: 'blocks',
      target: '01KZZW4JJVGFDFFHTB281CS6PV',
    });
    expect(parseSubject('node: unedge 01KZZHBS0SZ8AG2A2TVTBMM330 -supersedes→ 01KZZH05M92DGYQDKQT0M7S26H')).toEqual({
      kind: 'node',
      verb: 'unedge',
      id: '01KZZHBS0SZ8AG2A2TVTBMM330',
      edgeType: 'supersedes',
      target: '01KZZH05M92DGYQDKQT0M7S26H',
    });
    expect(parseSubject('node: reparent 01KZZ71H0000000000000000 → root')).toEqual({
      kind: 'node',
      verb: 'reparent',
      id: '01KZZ71H0000000000000000',
      dest: 'root',
    });
    expect(parseSubject('node: reparent 01KZZ71H0000000000000000 → 01KZZW49KX6MQ71XEEE62JS2DE')).toEqual({
      kind: 'node',
      verb: 'reparent',
      id: '01KZZ71H0000000000000000',
      dest: '01KZZW49KX6MQ71XEEE62JS2DE',
    });
    expect(parseSubject('node: retype 01KZZW49KX6MQ71XEEE62JS2DE → doc')).toEqual({
      kind: 'node',
      verb: 'retype',
      id: '01KZZW49KX6MQ71XEEE62JS2DE',
      type: 'doc',
    });
  });

  it('parses retype with the translated-status suffix store.ts appends', () => {
    // store.ts: `node: retype <id> → <type> (status <from> → <to>)` when the
    // status had to be translated into the target's vocabulary.
    expect(parseSubject('node: retype 01KZZW49KX6MQ71XEEE62JS2DE → doc (status done → filed)')).toEqual({
      kind: 'node',
      verb: 'retype',
      id: '01KZZW49KX6MQ71XEEE62JS2DE',
      type: 'doc',
    });
  });

  it('parses archive and restore as store.ts actually writes them', () => {
    // Verified in store.ts setArchived: `node: <archive|restore> <id> (status <name>)`
    // — the status the node KEPT, on both directions.
    expect(parseSubject('node: archive 01KZZ5T30000000000000000 (status dropped)')).toEqual({
      kind: 'node',
      verb: 'archive',
      id: '01KZZ5T30000000000000000',
    });
    expect(parseSubject('node: restore 01KZZ5T30000000000000000 (status ruled)')).toEqual({
      kind: 'node',
      verb: 'restore',
      id: '01KZZ5T30000000000000000',
    });
  });

  it('recognises layout, config, migrate and ork init subjects', () => {
    expect(parseSubject('layout: main')).toEqual({ kind: 'layout' });
    expect(parseSubject('config: session hiddenByDefault — implements ruling 01KZZJENQ0')).toEqual({
      kind: 'system',
      keyword: 'config',
      text: 'session hiddenByDefault — implements ruling 01KZZJENQ0',
    });
    expect(parseSubject('migrate: two-layer taxonomy, archived as a flag (format 1 → 2)')).toEqual({
      kind: 'system',
      keyword: 'migrate',
      text: 'two-layer taxonomy, archived as a flag (format 1 → 2)',
    });
    expect(parseSubject('ork init: seed orchestrator branch (format 1)')).toEqual({
      kind: 'system',
      keyword: 'migrate',
      text: 'seed orchestrator branch (format 1)',
    });
  });

  it('answers unknown for a subject outside the grammar', () => {
    expect(parseSubject('merge branch feedback')).toEqual({ kind: 'unknown' });
    expect(parseSubject('node: explode 01KZZ')).toEqual({ kind: 'unknown' });
  });
});

// ── the pipeline ─────────────────────────────────────────────────────────

const H05 = '01KZZH05M92DGYQDKQT0M7S26H';
const JEQ = '01KZZJEQ0TPA1YP0PEJC2HKC6W';

describe('deriveEntries', () => {
  it('drops every layout: commit', () => {
    const entries = deriveEntries(
      [
        commit('layout: main', BASE + 5000),
        commit('layout: main', BASE + 4000),
        commit(`node: body ${H05}`, BASE),
        commit('layout: other-canvas', BASE - 1000),
      ],
      graph(node(H05)),
    );
    expect(entries).toHaveLength(1);
    expect((entries[0] as NodeEntry).lead.text).toBe('body edited');
  });

  it('resolves the CURRENT title from the snapshot, never the subject slug', () => {
    // The retitle trap the spec names: f6d7c9e retitled 01KZZJEQ0T and every
    // earlier subject still carries the old slug.
    const entries = deriveEntries(
      [commit(`node: create ${JEQ} camera-behaviour-original-slug`, BASE)],
      graph(node(JEQ, { type: 'decision', title: 'camera behaviour on click-through' })),
    );
    expect((entries[0] as NodeEntry).title).toBe('camera behaviour on click-through');
    expect((entries[0] as NodeEntry).type).toBe('decision');
  });

  it('falls back to the slug for a created node the snapshot no longer holds', () => {
    const entries = deriveEntries([commit(`node: create ${JEQ} some-slug`, BASE)], graph());
    expect((entries[0] as NodeEntry).title).toBe('some-slug');
    expect((entries[0] as NodeEntry).type).toBeUndefined();
  });

  it('reduces the spec’s real 11-commit run to 3 entries', () => {
    const snapshot = graph(
      node(H05, {
        type: 'feature',
        title: 'editor pane rework: rendered markdown first, edit on toggle, legible meta',
        status: 'done',
      }),
      node(JEQ, { type: 'decision', title: 'camera behaviour on click-through' }),
    );
    // Chronological: config (3h ago), retitle (2h), layout, then the burst on
    // 01KZZH05M9 (1h ago: bind → body → meta → status → session create),
    // three layout commits newest.
    const hour = 3_600_000;
    const burst = BASE - hour;
    const log = [
      commit('layout: main', BASE - 10_000),
      commit('layout: main', BASE - 11_000),
      commit('layout: main', BASE - 12_000),
      commit('node: create 01KZZWMB000000000000000000 session-editor-pane-rework', burst + 4000, '0a7c9e3'),
      commit(`node: status ${H05} → done`, burst + 3000, 'fef25b1'),
      commit(`node: meta ${H05}`, burst + 2000, 'c20b5d4'),
      commit(`node: body ${H05}`, burst + 1000, '9f1e83a'),
      commit(`node: bind ${H05} (pr,branch)`, burst, '4dd0697'),
      commit('layout: main', burst - 1000),
      commit(`node: retitle ${JEQ}`, BASE - 2 * hour, 'f6d7c9e'),
      commit('config: session hiddenByDefault', BASE - 3 * hour, 'a1902bd'),
    ];
    const entries = deriveEntries(log, snapshot);
    expect(entries).toHaveLength(3);

    const closeOut = entries[0] as NodeEntry;
    expect(closeOut.kind).toBe('node');
    // The status change leads; the rest list in the feed's newest-first order
    // with the folded session create pinned last.
    expect(closeOut.lead.text).toBe('status → done');
    expect(closeOut.secondary.map((s) => s.text)).toEqual([
      'meta changed',
      'body edited',
      'bound pr, branch',
      'session record written',
    ]);
    expect(closeOut.title).toBe(
      'editor pane rework: rendered markdown first, edit on toggle, legible meta',
    );
    expect(closeOut.shortId).toBe('01kzzh05');
    // Entry time is the newest commit in the burst — the session create.
    expect(closeOut.timestamp).toBe(burst + 4000);
    expect(closeOut.hashes).toEqual(['0a7c9e3', 'fef25b1', 'c20b5d4', '9f1e83a', '4dd0697']);

    const retitled = entries[1] as NodeEntry;
    expect(retitled.lead.text).toBe('retitled');
    expect(retitled.title).toBe('camera behaviour on click-through');

    const config = entries[2] as SystemEntry;
    expect(config.kind).toBe('system');
    expect(config.keyword).toBe('config');
    expect(config.text).toBe('session hiddenByDefault');
  });

  it('coalesces across a dropped layout: commit', () => {
    const entries = deriveEntries(
      [
        commit(`node: status ${H05} → done`, BASE + 5000),
        commit('layout: main', BASE + 3000),
        commit(`node: body ${H05}`, BASE),
      ],
      graph(node(H05, { status: 'done' })),
    );
    expect(entries).toHaveLength(1);
    expect((entries[0] as NodeEntry).lead.text).toBe('status → done');
  });

  it('keeps same-node commits apart beyond the window, together within it', () => {
    const apart = deriveEntries(
      [
        commit(`node: body ${H05}`, BASE + COALESCE_WINDOW_MS + 1000),
        commit(`node: body ${H05}`, BASE),
      ],
      graph(node(H05)),
    );
    expect(apart).toHaveLength(2);

    const together = deriveEntries(
      [
        commit(`node: body ${H05}`, BASE + COALESCE_WINDOW_MS - 1000),
        commit(`node: body ${H05}`, BASE),
      ],
      graph(node(H05)),
    );
    expect(together).toHaveLength(1);
  });

  it('only coalesces CONSECUTIVE commits — an interleaved node breaks the run', () => {
    const other = '01KZZW4JJVGFDFFHTB281CS6PV';
    const entries = deriveEntries(
      [
        commit(`node: meta ${H05}`, BASE + 2000),
        commit(`node: create ${other} split-the-node-pane`, BASE + 1000),
        commit(`node: create ${H05} original-slug`, BASE),
      ],
      graph(node(H05), node(other)),
    );
    expect(entries).toHaveLength(3);
    expect((entries[0] as NodeEntry).lead.text).toBe('meta changed');
    expect((entries[1] as NodeEntry).lead.text).toBe('created');
    expect((entries[2] as NodeEntry).lead.text).toBe('created');
  });

  it('never coalesces system entries, and they break a run', () => {
    const entries = deriveEntries(
      [
        commit(`node: meta ${H05}`, BASE + 2000),
        commit('config: something changed', BASE + 1000),
        commit(`node: body ${H05}`, BASE),
      ],
      graph(node(H05)),
    );
    expect(entries).toHaveLength(3);
    expect(entries[1]!.kind).toBe('system');
  });

  it('leads with create over the routine verbs when no status change is present', () => {
    const entries = deriveEntries(
      [
        commit(`node: meta ${H05}`, BASE + 1000),
        commit(`node: create ${H05} slug`, BASE),
      ],
      graph(node(H05)),
    );
    expect(entries).toHaveLength(1);
    expect((entries[0] as NodeEntry).lead.text).toBe('created');
    expect((entries[0] as NodeEntry).secondary.map((s) => s.text)).toEqual(['meta changed']);
  });

  it('folds a following session-node create only when a burst precedes it', () => {
    // Standing alone, a session create is its own created entry.
    const alone = deriveEntries(
      [commit('node: create 01KZZYAX00000000000000000 session-close-out', BASE)],
      graph(node('01KZZYAX00000000000000000', { type: 'session', title: 'session: close-out' })),
    );
    expect(alone).toHaveLength(1);
    expect((alone[0] as NodeEntry).lead.text).toBe('created');

    // Beyond the window it also stands alone.
    const late = deriveEntries(
      [
        commit('node: create 01KZZYAX00000000000000000 session-close-out', BASE + COALESCE_WINDOW_MS + 1000),
        commit(`node: status ${H05} → done`, BASE),
      ],
      graph(node(H05, { status: 'done' })),
    );
    expect(late).toHaveLength(2);
  });

  it('an ordinary (non-session) create never folds into another node’s burst', () => {
    const other = '01KZZW4JJVGFDFFHTB281CS6PV';
    const entries = deriveEntries(
      [
        commit(`node: create ${other} plain-feature`, BASE + 1000),
        commit(`node: status ${H05} → done`, BASE),
      ],
      graph(node(H05, { status: 'done' }), node(other)),
    );
    expect(entries).toHaveLength(2);
  });

  it('names an edge’s target on a secondary fragment, resolved to its current title', () => {
    const target = '01KZZW4JJVGFDFFHTB281CS6PV';
    const entries = deriveEntries(
      [commit(`node: edge ${H05} -blocks→ ${target}`, BASE)],
      graph(node(H05), node(target, { title: 'camera decision' })),
    );
    const entry = entries[0] as NodeEntry;
    expect(entry.lead.text).toBe('blocks edge added');
    expect(entry.secondary).toEqual([{ marker: '→', text: 'blocks camera decision 01kzzw4j' }]);
  });

  it('names a reparent destination — root stays the word root', () => {
    const entries = deriveEntries(
      [commit(`node: reparent ${H05} → root`, BASE)],
      graph(node(H05)),
    );
    expect((entries[0] as NodeEntry).secondary).toEqual([{ marker: '→', text: 'root' }]);
  });

  it('marks archived nodes so the row can dim — they stay in the feed', () => {
    const entries = deriveEntries(
      [commit(`node: archive ${H05} (status dropped)`, BASE)],
      graph(node(H05, { archived: true, status: 'dropped' })),
    );
    const entry = entries[0] as NodeEntry;
    expect(entry.archived).toBe(true);
    expect(entry.lead.text).toBe('archived');
  });

  it('bounds the window at 50 commits AFTER exclusions', () => {
    const log: ActivityCommit[] = [];
    // 30 layout commits newest, then 70 well-spaced creates on distinct nodes.
    for (let i = 0; i < 30; i++) log.push(commit('layout: main', BASE + 1_000_000 + i));
    for (let i = 0; i < 70; i++) {
      log.push(commit(`node: create 01KZZC${String(i).padStart(20, '0')} n${i}`, BASE - i * 2 * COALESCE_WINDOW_MS));
    }
    const entries = deriveEntries(log, graph());
    expect(entries).toHaveLength(ENTRY_WINDOW);
    // The window took the NEWEST 50 non-layout commits.
    expect((entries[0] as NodeEntry).title).toBe('n0');
    expect((entries[ENTRY_WINDOW - 1] as NodeEntry).title).toBe(`n${ENTRY_WINDOW - 1}`);
  });

  it('draws nothing for an unknown subject but keeps the feed alive around it', () => {
    const entries = deriveEntries(
      [
        commit(`node: body ${H05}`, BASE + 1000),
        commit('some manual commit', BASE + 500),
        commit(`node: body ${H05}`, BASE),
      ],
      graph(node(H05)),
    );
    // The unknown commit surfaces nothing and conservatively breaks the run.
    expect(entries).toHaveLength(2);
  });
});

// ── presentation helpers ─────────────────────────────────────────────────

describe('relativeTime', () => {
  it('reads minutes, hours, days — and now under a minute', () => {
    expect(relativeTime(BASE - 30_000, BASE)).toBe('now');
    expect(relativeTime(BASE - 4 * 60_000, BASE)).toBe('4m');
    expect(relativeTime(BASE - 22 * 60_000, BASE)).toBe('22m');
    expect(relativeTime(BASE - 90 * 60_000, BASE)).toBe('1h');
    expect(relativeTime(BASE - 19 * 3_600_000, BASE)).toBe('19h');
    expect(relativeTime(BASE - 2 * 86_400_000, BASE)).toBe('2d');
  });
});

describe('day grouping', () => {
  it('labels today, yesterday, then date-and-month', () => {
    expect(dayLabel(BASE, BASE)).toBe('today');
    expect(dayLabel(BASE - 86_400_000, BASE)).toBe('yesterday');
    expect(dayLabel(new Date(2026, 7, 12, 9, 0, 0).getTime(), BASE)).toBe('12 aug');
  });

  it('groups consecutive entries under one divider, newest day first', () => {
    const yesterday = BASE - 86_400_000;
    const entries = deriveEntries(
      [
        commit(`node: body ${H05}`, BASE),
        commit(`node: meta ${JEQ}`, yesterday + 1000),
        commit(`node: body ${JEQ}`, yesterday - COALESCE_WINDOW_MS * 2),
      ],
      graph(node(H05), node(JEQ)),
    );
    const groups = groupByDay(entries, BASE);
    expect(groups.map((g) => g.label)).toEqual(['today', 'yesterday']);
    expect(groups[0]!.entries).toHaveLength(1);
    expect(groups[1]!.entries).toHaveLength(2);
  });
});

describe('verb colours', () => {
  it('derives a status target’s colour from its category in the live config', () => {
    // A feature's 'done' and a doc's 'filed' are the same category — and must
    // be the same colour, from the category token, never from the name.
    expect(verbColor({ kind: 'status', text: 'status → done', status: 'done' }, 'feature', TEST_CONFIG)).toBe(
      'var(--color-status-done)',
    );
    expect(verbColor({ kind: 'status', text: 'status → filed', status: 'filed' }, 'doc', TEST_CONFIG)).toBe(
      'var(--color-status-done)',
    );
    expect(verbColor({ kind: 'status', text: 'status → deciding', status: 'deciding' }, 'decision', TEST_CONFIG)).toBe(
      'var(--color-status-active)',
    );
  });

  it('answers the no-answer ink for a status no type declares', () => {
    expect(verbColor({ kind: 'status', text: 'status → bogus', status: 'bogus' }, 'feature', TEST_CONFIG)).toBe(
      'var(--color-ink-600)',
    );
    expect(verbColor({ kind: 'status', text: 'status → done', status: 'done' }, undefined, TEST_CONFIG)).toBe(
      'var(--color-ink-600)',
    );
  });

  it('colours created, archived and the neutral verbs per the vocabulary', () => {
    expect(verbColor({ kind: 'create', text: 'created' }, 'feature', TEST_CONFIG)).toBe(
      'var(--color-status-active)',
    );
    expect(verbColor({ kind: 'archive', text: 'archived' }, 'feature', TEST_CONFIG)).toBe(
      'var(--color-status-dropped)',
    );
    expect(verbColor({ kind: 'meta', text: 'meta changed' }, 'feature', TEST_CONFIG)).toBe(
      'var(--color-ink-400)',
    );
    expect(verbColor({ kind: 'restore', text: 'restored' }, 'feature', TEST_CONFIG)).toBe(
      'var(--color-ink-400)',
    );
  });

  it('gives CONFIG the real needs-me token and MIGRATE danger', () => {
    // The spec's literal for --color-needs-me was wrong (it repeated
    // research's number); the token is what is used, so the app follows the
    // stylesheet, not the spec's oklch.
    expect(keywordColor('config')).toBe('var(--color-needs-me)');
    expect(keywordColor('migrate')).toBe('var(--color-danger)');
  });
});

// ── drawer persistence ───────────────────────────────────────────────────

describe('activity drawer persistence', () => {
  it('defaults closed on every unreadable shape', () => {
    expect(readActivityOpen(null)).toBe(false);
    expect(readActivityOpen(undefined)).toBe(false);
    expect(readActivityOpen('nope')).toBe(false);
    expect(readActivityOpen({ activity: 'open' })).toBe(false);
    expect(readActivityOpen({ activity: { open: 'yes' } })).toBe(false);
    expect(readActivityOpen({})).toBe(false);
  });

  it('round-trips and carries the rest of the layout file untouched', () => {
    const stored = { view: { mode: 'tree' }, somebodyElses: 1 };
    const written = writeActivityOpen(stored, true);
    expect(readActivityOpen(written)).toBe(true);
    expect(written.view).toEqual({ mode: 'tree' });
    expect(written.somebodyElses).toBe(1);
    expect(readActivityOpen(writeActivityOpen(written, false))).toBe(false);
  });
});
