import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML } from '../src/defaults.js';
import { parseRecency } from '../src/git.js';
import { Graph } from '../src/graph.js';
import { activityKeyOf, toSnapshot } from '../src/snapshot.js';
import type { NodeFrontmatter, OrkNode } from '../src/types.js';

const config = parseConfig(DEFAULT_CONFIG_YML);

const TICKET = '01AAAAAAAAAAAAAAAAAAAAAAAA';
const SESSION = '01BBBBBBBBBBBBBBBBBBBBBBBB';
const GROUP = '01CCCCCCCCCCCCCCCCCCCCCCCC';
const OTHER = '01DDDDDDDDDDDDDDDDDDDDDDDD';

function mk(fm: Partial<NodeFrontmatter> & { id: string }, file?: string): OrkNode {
  return {
    fm: { type: 'feature', title: fm.id, status: 'todo', ...fm } as NodeFrontmatter,
    body: '',
    file: file ?? `nodes/${fm.id}-slug.md`,
  };
}

/** The `git log --name-only --format=%aI` stream, as git actually prints it. */
function log(commits: { at: string; files: string[] }[]): string {
  return commits.map(({ at, files }) => `${at}\n\n${files.join('\n')}`).join('\n');
}

const lastActivityOf = (snapshot: ReturnType<typeof toSnapshot>, id: string): string | null =>
  snapshot.nodes.find((n) => n.fm.id === id)!.derived.lastActivity;

describe('activityKeyOf', () => {
  it('keys a node file by the ULID its name starts with', () => {
    expect(activityKeyOf(`nodes/${TICKET}-some-slug.md`)).toBe(TICKET);
  });

  it('gives the same key to every name one node has ever had', () => {
    expect(activityKeyOf(`nodes/${TICKET}-old-title.md`)).toBe(
      activityKeyOf(`nodes/${TICKET}-a-completely-different-title.md`),
    );
  });

  it('falls back to the path for a hand-named file with no ULID', () => {
    expect(activityKeyOf('nodes/hand-written.md')).toBe('nodes/hand-written.md');
  });
});

describe('parseRecency', () => {
  it('reads one pass into newest-commit-per-node', () => {
    const map = parseRecency(
      log([
        { at: '2026-08-20T10:00:00+10:00', files: [`nodes/${TICKET}-slug.md`] },
        {
          at: '2026-08-19T10:00:00+10:00',
          files: [`nodes/${TICKET}-slug.md`, `nodes/${OTHER}-slug.md`],
        },
      ]),
    );
    expect(map.get(TICKET)).toBe('2026-08-20T10:00:00+10:00');
    expect(map.get(OTHER)).toBe('2026-08-19T10:00:00+10:00');
  });

  it('carries a node across a rename, because the ULID is the key', () => {
    const map = parseRecency(
      log([
        { at: '2026-08-20T10:00:00+10:00', files: [`nodes/${TICKET}-the-new-name.md`] },
        { at: '2026-08-01T10:00:00+10:00', files: [`nodes/${TICKET}-the-old-name.md`] },
      ]),
    );
    expect(map.size).toBe(1);
    expect(map.get(TICKET)).toBe('2026-08-20T10:00:00+10:00');
  });

  it('keeps the newest author date even when the log is not in that order', () => {
    // A rebase rewrites commit dates and preserves author ones, so `git log`
    // order and author order can disagree.
    const map = parseRecency(
      log([
        { at: '2026-08-01T10:00:00+10:00', files: [`nodes/${TICKET}-slug.md`] },
        { at: '2026-08-20T10:00:00+10:00', files: [`nodes/${TICKET}-slug.md`] },
      ]),
    );
    expect(map.get(TICKET)).toBe('2026-08-20T10:00:00+10:00');
  });

  it('compares instants, not text, across timezone offsets', () => {
    // 2026-08-20T01:00:00+10:00 is 2026-08-19T15:00Z — EARLIER than
    // 2026-08-19T20:00:00Z, though it sorts later as a string.
    const map = parseRecency(
      log([
        { at: '2026-08-20T01:00:00+10:00', files: [`nodes/${TICKET}-slug.md`] },
        { at: '2026-08-19T20:00:00+00:00', files: [`nodes/${TICKET}-slug.md`] },
      ]),
    );
    expect(map.get(TICKET)).toBe('2026-08-19T20:00:00+00:00');
  });

  it('ignores everything on the branch that is not a node', () => {
    const map = parseRecency(
      log([{ at: '2026-08-20T10:00:00+10:00', files: ['layout/main.json', 'config.yml'] }]),
    );
    expect([...map.keys()]).toEqual([]);
  });

  it('is empty for an empty log', () => {
    expect(parseRecency('')).toEqual(new Map());
  });

  it('drops paths that arrive before any commit date', () => {
    expect(parseRecency(`nodes/${TICKET}-slug.md`)).toEqual(new Map());
  });
});

describe('toSnapshot lastActivity', () => {
  const graph = () =>
    Graph.fromNodes(
      [
        mk({ id: GROUP, type: 'group', status: 'active' }),
        mk({ id: TICKET, parent: GROUP, status: 'done' }),
        mk({ id: SESSION, type: 'session', status: 'closed', parent: TICKET }),
        mk({ id: OTHER, parent: GROUP }),
      ],
      [],
      config,
    );

  it('is null when no recency map was built', () => {
    const snap = toSnapshot(graph());
    expect(snap.nodes.map((n) => n.derived.lastActivity)).toEqual([null, null, null, null]);
  });

  it("reads each node's own newest commit through the ULID key", () => {
    const snap = toSnapshot(
      graph(),
      new Map([[OTHER, '2026-08-19T10:00:00+10:00']]),
    );
    expect(lastActivityOf(snap, OTHER)).toBe('2026-08-19T10:00:00+10:00');
    expect(lastActivityOf(snap, TICKET)).toBeNull();
  });

  it('finds a node whose file was renamed since it was written', () => {
    const renamed = Graph.fromNodes(
      [mk({ id: TICKET }, `nodes/${TICKET}-the-name-it-has-today.md`)],
      [],
      config,
    );
    // The map was keyed off a commit that named the file something else.
    const snap = toSnapshot(renamed, new Map([[TICKET, '2026-08-01T10:00:00+10:00']]));
    expect(lastActivityOf(snap, TICKET)).toBe('2026-08-01T10:00:00+10:00');
  });

  it('rolls a session close-out up onto its parent ticket', () => {
    const snap = toSnapshot(
      graph(),
      new Map([
        [TICKET, '2026-08-01T10:00:00+10:00'],
        [SESSION, '2026-08-20T10:00:00+10:00'],
      ]),
    );
    expect(lastActivityOf(snap, TICKET)).toBe('2026-08-20T10:00:00+10:00');
    expect(lastActivityOf(snap, SESSION)).toBe('2026-08-20T10:00:00+10:00');
  });

  it('leaves a parent that is already newer alone', () => {
    const snap = toSnapshot(
      graph(),
      new Map([
        [TICKET, '2026-08-20T10:00:00+10:00'],
        [SESSION, '2026-08-01T10:00:00+10:00'],
      ]),
    );
    expect(lastActivityOf(snap, TICKET)).toBe('2026-08-20T10:00:00+10:00');
  });

  it('does not roll up transitively: the group stays as quiet as its own file', () => {
    const snap = toSnapshot(
      graph(),
      new Map([
        [GROUP, '2026-08-01T10:00:00+10:00'],
        [SESSION, '2026-08-20T10:00:00+10:00'],
      ]),
    );
    expect(lastActivityOf(snap, TICKET)).toBe('2026-08-20T10:00:00+10:00');
    expect(lastActivityOf(snap, GROUP)).toBe('2026-08-01T10:00:00+10:00');
  });

  it("gives a ticket with no file activity its session's date anyway", () => {
    const snap = toSnapshot(graph(), new Map([[SESSION, '2026-08-20T10:00:00+10:00']]));
    expect(lastActivityOf(snap, TICKET)).toBe('2026-08-20T10:00:00+10:00');
  });

  it('rolls up by instant, not by text, across offsets', () => {
    const snap = toSnapshot(
      graph(),
      new Map([
        [TICKET, '2026-08-19T20:00:00+00:00'],
        [SESSION, '2026-08-20T01:00:00+10:00'],
      ]),
    );
    expect(lastActivityOf(snap, TICKET)).toBe('2026-08-19T20:00:00+00:00');
  });

  it('rolls nothing up on a graph built without a taxonomy', () => {
    const bare = Graph.fromNodes([
      mk({ id: TICKET }),
      mk({ id: SESSION, type: 'session', status: 'closed', parent: TICKET }),
    ]);
    const snap = toSnapshot(bare, new Map([[SESSION, '2026-08-20T10:00:00+10:00']]));
    expect(lastActivityOf(snap, TICKET)).toBeNull();
  });

  it('ignores an unparsable date rather than reporting it', () => {
    const snap = toSnapshot(graph(), new Map([[TICKET, 'not a date']]));
    expect(lastActivityOf(snap, TICKET)).toBeNull();
  });

  it('drops a session whose parent left the graph', () => {
    const orphan = Graph.fromNodes(
      [mk({ id: SESSION, type: 'session', status: 'closed', parent: TICKET })],
      [],
      config,
    );
    const snap = toSnapshot(orphan, new Map([[SESSION, '2026-08-20T10:00:00+10:00']]));
    expect(lastActivityOf(snap, SESSION)).toBe('2026-08-20T10:00:00+10:00');
    expect(snap.nodes).toHaveLength(1);
  });
});
