import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  DirectClient,
  OrkStore,
  hiddenByDefaultTypes,
  type GraphSnapshot,
  type NodeSnapshot,
} from '@ork/core';
import * as remote from '@ork/core/remote';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkFilters,
  listQueryFromFlags,
  runList,
  searchQueryFromFlags,
  type Filters,
  type Output,
} from '../src/listing.js';
import { parseSince, searchNodes, touchedSince } from '../src/query.js';
import { nodeLine } from '../src/ui.js';

/**
 * `ork ls` now answers through the RemoteContract query adapter. This suite
 * proves the migration changed nothing a user or a script can see.
 *
 * In process, deliberately. The CLI process suite (`cli.test.ts`) needs an
 * elected service, which needs the native host, which this Linux host does
 * not have — those cases fail at baseline with `ORK_SERVICE_HOST`. So the
 * production listing body is extracted (`runList`, which the `ls` command
 * calls with the process streams) and driven here over a `DirectClient` on a
 * disposable real Git graph: the same `OrkClient` surface the daemon serves.
 *
 * The oracle is the listing exactly as it was at `7c60d9e` — `visible`,
 * `hiddenFromListing`, `walkTree`, `nodeJson` and the action body, copied
 * verbatim below — and every case compares the bytes on stdout and stderr.
 *
 * One deliberate change since, by owner ruling G1 on graph reads
 * (`01M44WR3DT`): the hidden count's comparison walk anchors on a named root
 * that fails the explicit filters, as the shown walk always did. The oracle
 * carries that ruling as one opt-in switch (`reanchor`), so the verbatim
 * 7c60d9e listing stays here, the adapter is compared byte for byte against
 * the ruled listing, and a separate case proves the ruling changes exactly
 * the hidden count of exactly those listings and nothing else.
 */

const execFileP = promisify(execFile);
const git = (cwd: string, ...args: string[]) =>
  execFileP('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });

// ── the oracle: the listing as of 7c60d9e, verbatim ──────────────────

function legacyNodeJson(node: NodeSnapshot, withBody = false): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: node.fm.id,
    type: node.fm.type,
    title: node.fm.title,
    status: node.fm.status,
    category: node.derived.category ?? null,
    archived: node.derived.archived,
    parent: node.fm.parent ?? null,
    edges: node.fm.edges ?? [],
    bindings: node.fm.bindings ?? {},
    meta: node.fm.meta ?? {},
    file: node.file,
    blocked: node.derived.blocked,
    superseded: node.derived.superseded,
    lastActivity: node.derived.lastActivity,
  };
  if (node.derived.blocked) out.blockers = node.derived.blockers;
  if (node.derived.superseded) out.supersededBy = node.derived.supersededBy;
  if (withBody) {
    out.body = node.body;
    out.bodyVersion = node.bodyVersion;
  }
  return out;
}

interface TreeEntry {
  node: NodeSnapshot;
  depth: number;
}

function legacyWalkTree(snapshot: GraphSnapshot, rootId: string | null, maxDepth = Infinity): TreeEntry[] {
  const byParent = new Map<string | null, NodeSnapshot[]>();
  const ids = new Set(snapshot.nodes.map((n) => n.fm.id));
  for (const node of snapshot.nodes) {
    const parent = node.fm.parent && ids.has(node.fm.parent) ? node.fm.parent : null;
    const list = byParent.get(parent) ?? [];
    list.push(node);
    byParent.set(parent, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.fm.id.localeCompare(b.fm.id));
  const entries: TreeEntry[] = [];
  const walk = (parent: string | null, depth: number) => {
    if (depth > maxDepth) return;
    for (const node of byParent.get(parent) ?? []) {
      entries.push({ node, depth });
      walk(node.fm.id, depth + 1);
    }
  };
  walk(rootId, 0);
  return entries;
}

function legacyRenderTree(snapshot: GraphSnapshot, rootId: string | null, indent: number, maxDepth = Infinity): string[] {
  return legacyWalkTree(snapshot, rootId, maxDepth).map(
    (entry) => `${'  '.repeat(indent + entry.depth)}${nodeLine(entry.node)}`,
  );
}

function legacyVisible(nodes: NodeSnapshot[], opts: Filters, hiddenTypes: ReadonlySet<string> = new Set()): NodeSnapshot[] {
  const wantsArchived = !!opts.all || !!opts.archived;
  const wantsHidden = !!opts.all || !!opts.hidden || !!opts.type;
  const since = opts.since === undefined ? null : parseSince(opts.since);
  return nodes.filter(
    (node) =>
      (wantsArchived || !node.derived.archived) &&
      (!opts.archived || node.derived.archived) &&
      (wantsHidden || !hiddenTypes.has(node.fm.type)) &&
      (!opts.type || node.fm.type === opts.type) &&
      (!opts.status || node.fm.status === opts.status) &&
      (!opts.category || node.derived.category === opts.category) &&
      (since === null || touchedSince(node, since)),
  );
}

function legacyHiddenFromListing(
  snapshot: GraphSnapshot,
  shown: Set<string>,
  rootId: string | null,
  maxDepth: number,
  opts: Filters,
  hiddenTypes: ReadonlySet<string>,
  reanchor = false,
): { count: number; reasons: Map<string, number> } {
  const open = { ...snapshot, nodes: legacyVisible(snapshot.nodes, { ...opts, all: true }, hiddenTypes) };
  // G1 (owner ruling): the only change to the 7c60d9e listing. Off, this is it verbatim.
  const root = snapshot.nodes.find((node) => node.fm.id === rootId);
  if (reanchor && root && !open.nodes.includes(root)) open.nodes.push(root);
  const reasons = new Map<string, number>();
  let count = 0;
  for (const entry of legacyWalkTree(open, rootId, maxDepth)) {
    if (shown.has(entry.node.fm.id)) continue;
    count += 1;
    const reason = entry.node.derived.archived ? 'archived' : entry.node.fm.type;
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return { count, reasons };
}

async function legacyLs(
  client: DirectClient,
  ref: string | undefined,
  opts: Record<string, unknown>,
  json: boolean,
  out: Output,
  reanchor = false,
): Promise<void> {
  const [info, snapshot] = await Promise.all([client.info(), client.snapshot()]);
  const hiddenTypes = new Set(hiddenByDefaultTypes(info.config));
  let rootId: string | null = null;
  if (ref) rootId = (await client.resolve(ref)).fm.id;
  const everyone = snapshot.nodes;
  const root = everyone.find((node) => node.fm.id === rootId);
  snapshot.nodes = legacyVisible(everyone, opts as Filters, hiddenTypes);
  if (root && !snapshot.nodes.includes(root)) snapshot.nodes.push(root);
  const maxDepth = opts.tree ? Infinity : 0;
  const listed = legacyWalkTree(snapshot, rootId, maxDepth);
  const hidden = legacyHiddenFromListing(
    { ...snapshot, nodes: everyone },
    new Set(listed.map((entry) => entry.node.fm.id)),
    rootId,
    maxDepth,
    opts as Filters,
    hiddenTypes,
    reanchor,
  );
  if (json) {
    out.stdout(
      JSON.stringify({ nodes: listed.map((entry) => legacyNodeJson(entry.node)), hidden: hidden.count, problems: snapshot.problems }, null, 2) +
        '\n',
    );
    return;
  }
  const lines = legacyRenderTree(snapshot, rootId, 0, maxDepth);
  out.stdout(lines.length ? lines.join('\n') + '\n' : '(empty)\n');
  if (hidden.count > 0) {
    const parts = [...hidden.reasons].map(([reason, n]) => `${n} ${reason}`).join(', ');
    out.stdout(`(${hidden.count} hidden — ${parts}; --all shows everything)\n`);
  }
  for (const problem of snapshot.problems) {
    out.stderr(`warn: ${problem.file}: ${problem.message}\n`);
  }
}

// ── the fixture graph ─────────────────────────────────────────────────

let repo: string;
let client: DirectClient;
const ids: Record<string, string> = {};

function capture(): Output & { text(): { stdout: string; stderr: string } } {
  let stdout = '';
  let stderr = '';
  return {
    stdout: (t) => void (stdout += t),
    stderr: (t) => void (stderr += t),
    text: () => ({ stdout, stderr }),
  };
}

async function run(
  impl: 'adapter' | 'legacy' | 'ruled',
  ref: string | undefined,
  opts: Record<string, unknown>,
): Promise<{ stdout: string; stderr: string } | { error: string; code: unknown }> {
  const out = capture();
  try {
    if (impl === 'adapter') await runList(client, ref, opts as Filters, !!opts.json, out);
    else await legacyLs(client, ref, opts, !!opts.json, out, impl === 'ruled');
  } catch (err) {
    return { error: (err as Error).message, code: (err as { code?: unknown }).code };
  }
  return out.text();
}

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ork-listing-'));
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'commit', '--allow-empty', '-m', 'init');
  await OrkStore.init(repo);
  const store = await OrkStore.open(repo);
  const make = async (key: string, input: Parameters<OrkStore['createNode']>[0]) => {
    ids[key] = (await store.createNode(input)).fm.id;
  };
  await make('map', { type: 'group', title: 'The map', status: 'active' });
  await make('alpha', { type: 'feature', title: 'Alpha needle', parent: ids.map, body: 'alpha body' });
  await make('beta', { type: 'feature', title: 'Beta', parent: ids.map });
  await store.archive(ids.beta!);
  await make('closeA', { type: 'session', title: 'Close-out', parent: ids.alpha, body: 'a needle in a session' });
  await make('closeOld', { type: 'session', title: 'Old close-out', parent: ids.map });
  await store.archive(ids.closeOld!);
  await make('mid', { type: 'doc', title: 'Middle doc', parent: ids.map, status: 'draft' });
  await make('grand', { type: 'feature', title: 'Grandchild', parent: ids.mid, status: 'active' });
  await make('decide', { type: 'decision', title: 'Decide', edges: [{ type: 'blocks', to: ids.alpha! }] });
  await make('lone', { type: 'feature', title: 'Lone', status: 'done' });
  await store.acquireClaim(ids.lone!, 'someone');
  await make('archivedRoot', { type: 'group', title: 'Shelved map' });
  await store.archive(ids.archivedRoot!);
  await make('shelvedChild', { type: 'feature', title: 'Shelved child', parent: ids.archivedRoot });
  // A node with a status its type does not declare (validation fails, so it
  // loads as a problem) and a file that does not parse at all.
  const odd = '01K9ZZZZZZZZZZZZZZZZZZZZZ1';
  ids.odd = odd;
  await writeFile(
    join(store.dataDir, 'nodes', `${odd}-odd.md`),
    `---\nid: ${odd}\ntype: feature\ntitle: Odd status\nstatus: someday\nparent: ${ids.map}\n---\nodd\n`,
  );
  await writeFile(join(store.dataDir, 'nodes', 'broken.md'), '---\nthis: [is not\n---\n');
  await git(store.dataDir, 'add', '-A');
  await git(store.dataDir, 'commit', '-m', 'hand edits');
  client = await DirectClient.open(repo);
});

afterAll(async () => {
  await client?.close();
  await rm(repo, { recursive: true, force: true });
});

// ── the comparison ────────────────────────────────────────────────────

const FLAG_SETS: Array<Record<string, unknown>> = [
  {},
  { tree: true },
  { all: true },
  { archived: true },
  { hidden: true },
  { all: true, archived: true },
  { tree: true, all: true },
  { tree: true, hidden: true },
  { tree: true, archived: true },
  { type: 'session' },
  { type: 'session', tree: true },
  { type: 'feature' },
  { type: 'feature', tree: true },
  { type: 'feature', archived: true },
  { type: '' },
  { type: '  ' },
  { type: ' ', tree: true, all: true },
  { status: '  ' },
  { status: '\t', archived: true },
  { status: 'todo' },
  { status: 'someday' },
  { status: 'closed', hidden: true, tree: true },
  { status: '' },
  { category: 'todo' },
  { category: 'todo', tree: true },
  { category: 'active', all: true },
  { category: 'done', type: 'session', tree: true },
  { category: '' },
  { since: '1d' },
  { since: '1d', tree: true, all: true },
  { since: '2000-01-01' },
  { since: '2999-12-31' },
  { since: '99999999999d' },
];

describe('ork ls through the adapter is byte-identical to the 7c60d9e listing, as ruled', () => {
  const refs = (): Array<string | undefined> => [
    undefined,
    ids.map!.slice(0, 10).toLowerCase(),
    ids.map!,
    ids.alpha!,
    ids.archivedRoot!,
    ids.mid!,
  ];

  it('over every flag set, root, and both output modes', async () => {
    let compared = 0;
    for (const ref of refs()) {
      for (const flags of FLAG_SETS) {
        for (const json of [false, true]) {
          const opts = { ...flags, json };
          const label = `ls ${ref ?? ''} ${JSON.stringify(opts)}`;
          const [now, then] = [await run('adapter', ref, opts), await run('ruled', ref, opts)];
          expect(now, label).toEqual(then);
          compared += 1;
        }
      }
    }
    expect(compared).toBe(6 * FLAG_SETS.length * 2);
  });

  it('the G1 ruling changes only the hidden count, only under a named root that fails the explicit filters', async () => {
    const snapshot = await client.snapshot();
    const config = (await client.info()).config;
    const hiddenTypes = new Set(hiddenByDefaultTypes(config));
    let changed = 0;
    for (const ref of refs()) {
      for (const flags of FLAG_SETS) {
        for (const json of [false, true]) {
          const opts = { ...flags, json };
          const label = `ls ${ref ?? ''} ${JSON.stringify(opts)}`;
          const [ruled, legacy] = [await run('ruled', ref, opts), await run('legacy', ref, opts)];
          if (JSON.stringify(ruled) === JSON.stringify(legacy)) continue;
          changed += 1;
          // A named root, excluded by the explicit filters with both default gates open.
          expect(ref, label).toBeDefined();
          const rootId = (await client.resolve(ref!)).fm.id;
          const root = snapshot.nodes.find((node) => node.fm.id === rootId)!;
          expect(legacyVisible([root], { ...(flags as Filters), all: true }, hiddenTypes), label).toEqual([]);
          const [r, l] = [ruled as { stdout: string; stderr: string }, legacy as { stdout: string; stderr: string }];
          expect(r.stderr, label).toBe(l.stderr);
          if (json) {
            const [rd, ld] = [JSON.parse(r.stdout), JSON.parse(l.stdout)];
            expect({ ...rd, hidden: 0 }, label).toEqual({ ...ld, hidden: 0 });
            expect(rd.hidden, label).toBeGreaterThan(ld.hidden);
          } else {
            const strip = (t: string) => t.replace(/^\(\d+ hidden — .*; --all shows everything\)\n/m, '');
            expect(strip(r.stdout), label).toBe(strip(l.stdout));
          }
        }
      }
    }
    // Not vacuous: the fixture holds listings the ruling corrects (`ls <map> --category todo`, `--archived`).
    expect(changed).toBeGreaterThan(0);
  });

  it('the fixture exercises what the comparison claims to cover', async () => {
    // Guard against a comparison that passes because nothing happens: the
    // default listing hides something, warns about the broken file, and the
    // map's listing anchors on a root that fails --category todo.
    const plain = (await run('adapter', ids.map, {})) as { stdout: string; stderr: string };
    expect(plain.stdout).toMatch(/\(\d+ hidden — .*archived.*; --all shows everything\)/);
    expect(plain.stderr).toMatch(/^warn: nodes\/broken\.md: /m);
    const typed = (await run('adapter', ids.map, { category: 'todo', json: true })) as { stdout: string };
    const doc = JSON.parse(typed.stdout);
    expect(Object.keys(doc)).toEqual(['nodes', 'hidden', 'problems']);
    expect(doc.nodes.map((n: { id: string }) => n.id)).toEqual([ids.alpha]);
    expect(doc.problems.length).toBeGreaterThan(0);
    const hiddenTypes = (await run('adapter', ids.map, { tree: true, json: true })) as { stdout: string };
    expect(JSON.parse(hiddenTypes.stdout).hidden).toBeGreaterThan(0);
    // The undeclared-status file fails validation on load: it is a reported
    // problem, never silently dropped, in both output modes.
    expect(doc.problems.map((p: { file: string }) => p.file)).toEqual(
      expect.arrayContaining([`nodes/${ids.odd}-odd.md`, 'nodes/broken.md']),
    );
  });

  it('refuses an unknown ref exactly as before', async () => {
    const now = await run('adapter', 'zzzz-no-such-node', {});
    expect(now).toEqual(await run('legacy', 'zzzz-no-such-node', {}));
    expect(now).toMatchObject({ code: 'ORK_NOT_FOUND' });
  });
});

describe('the ls command demonstrably goes through the adapter', () => {
  it('runList prints exactly the adapter’s list result for the mapped query', async () => {
    // The adapter computed independently, from the same snapshot, config and
    // root, with the query the flags map to: runList's JSON is its listJson.
    for (const flags of [{ tree: true }, { all: true, archived: true }, { type: 'session', tree: true }]) {
      const out = capture();
      await runList(client, ids.map, flags, true, out);
      const [info, snapshot] = await Promise.all([client.info(), client.snapshot()]);
      const expected = remote.listJson(remote.evaluateList(snapshot, info.config, listQueryFromFlags(flags), ids.map!));
      expect(JSON.parse(out.text().stdout), JSON.stringify(flags)).toEqual(JSON.parse(JSON.stringify(expected)));
    }
  });

  it('the command source routes ls to runList and keeps no listing logic of its own', async () => {
    const cli = await readFile(join(import.meta.dirname, '..', 'src', 'cli.ts'), 'utf8');
    const ls = cli.slice(cli.indexOf(".command('ls [ref]')"), cli.indexOf(".command('show <ref>')"));
    expect(ls).toContain('runList(client, ref,');
    for (const gone of ['visible(', 'walkTree(', 'hiddenFromListing', 'hiddenByDefaultTypes']) {
      expect(cli, `cli.ts still has ${gone}`).not.toContain(gone);
    }
    const listing = await readFile(join(import.meta.dirname, '..', 'src', 'listing.ts'), 'utf8');
    expect(listing).toMatch(/from '@ork\/core\/remote'/);
    expect(listing).toContain('evaluateList(snapshot, info.config, query, rootId)');
  });
});

describe('flag mapping onto the contract query input', () => {
  it('defaults, --all, --archived precedence, --hidden and explicit --type', () => {
    expect(listQueryFromFlags({})).toEqual({ recursive: false, archived: 'exclude', hiddenTypes: 'default', claimed: 'any' });
    expect(listQueryFromFlags({ all: true })).toMatchObject({ archived: 'include', hiddenTypes: 'include' });
    expect(listQueryFromFlags({ all: true, archived: true })).toMatchObject({ archived: 'only', hiddenTypes: 'include' });
    expect(listQueryFromFlags({ archived: true })).toMatchObject({ archived: 'only', hiddenTypes: 'default' });
    expect(listQueryFromFlags({ hidden: true })).toMatchObject({ archived: 'exclude', hiddenTypes: 'include' });
    expect(listQueryFromFlags({ type: 'session' })).toMatchObject({ types: ['session'], hiddenTypes: 'default' });
    expect(listQueryFromFlags({ tree: true }).recursive).toBe(true);
    expect(listQueryFromFlags({ type: '', status: '', category: '' })).not.toHaveProperty('types');
  });

  it('--since YYYY-MM-DD is local midnight, carried as the UTC instant it names', () => {
    expect(listQueryFromFlags({ since: '2026-08-01' }).since).toBe(new Date(2026, 7, 1).toISOString());
    const now = Date.parse('2026-10-05T12:00:00Z');
    expect(listQueryFromFlags({ since: '7d' }, now).since).toBe('2026-09-28T12:00:00.000Z');
    // Past the first representable date: clamped, which keeps every node.
    expect(listQueryFromFlags({ since: '99999999999d' }, now).since).toBe(new Date(-8.64e15).toISOString());
  });

  it('usage errors stay the CLI’s own, raised before any client work', () => {
    expect(() => checkFilters({ status: 'archived' })).toThrow(/'archived' is not a status/);
    expect(() => checkFilters({ category: 'todoo' })).toThrow(/--category expects one of/);
    expect(() => checkFilters({ since: 'yesterday' })).toThrow(/--since expects/);
  });

  it('search keeps full hidden-type visibility and its archived flags, matching the 7c60d9e filter', async () => {
    const snapshot = await client.snapshot();
    const cases: Array<[string, Filters]> = [
      ['needle', {}],
      ['needle', { all: true }],
      ['close-out', {}],
      ['close-out', { archived: true }],
      ['close-out', { all: true, type: 'session' }],
      ['needle', { type: 'feature' }],
      ['odd', { status: 'someday' }],
      ['e', { category: 'done', since: '1d' }],
      ['needle', { type: '  ' }],
      ['needle', { status: '  ', all: true }],
      ['close-out', { type: ' ', archived: true }],
    ];
    for (const [query, opts] of cases) {
      const now = remote.evaluateSearch(snapshot, searchQueryFromFlags(query, opts));
      const then = searchNodes({ ...snapshot, nodes: legacyVisible(snapshot.nodes, opts) }, query);
      expect(now, `${query} ${JSON.stringify(opts)}`).toEqual(then);
    }
    // The session body is found without --hidden: search has no hidden gate.
    const hits = remote.evaluateSearch(snapshot, searchQueryFromFlags('needle', {}));
    expect(hits.map((hit) => hit.node.fm.id)).toContain(ids.closeA);
  });
});
