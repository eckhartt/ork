import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bodyVersion } from '../src/body.js';
import { DirectClient } from '../src/client.js';
import { MANIFEST_FORMAT, MIN_MANIFEST_FORMAT } from '../src/defaults.js';
import { git, gitOk, parseNodeHistory } from '../src/git.js';
import { newUlid } from '../src/ids.js';
import { CLIENT_OPS } from '../src/protocol.js';
import { assertFormatSupported, OrkStore } from '../src/store.js';
import { toSnapshot } from '../src/snapshot.js';
import {
  OrkAppAuthoredError,
  OrkFormatError,
  OrkFrozenError,
  OrkNotInitializedError,
  type OrkError,
} from '../src/types.js';

let repo: string;
let store: OrkStore;
/** Every directory a test made, removed together afterwards. */
let scratch: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

async function makeHostRepo(): Promise<string> {
  const dir = await tempDir('ork-test-');
  await git(dir, 'init', '-b', 'main');
  await git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  return dir;
}

async function makeBareOrigin(): Promise<string> {
  const dir = await tempDir('ork-origin-');
  await git(dir, 'init', '--bare');
  return dir;
}

/** A second checkout of the same origin: the other machine in a sync test. */
async function makePeer(origin: string): Promise<OrkStore> {
  const dir = await tempDir('ork-peer-');
  await git(dir, 'clone', '--quiet', origin, dir);
  return OrkStore.open(dir);
}

beforeEach(async () => {
  repo = await makeHostRepo();
  store = await OrkStore.init(repo);
});

afterEach(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
  scratch = [];
});

describe('OrkStore.init', () => {
  it('creates the orphan branch with seed files, main untouched', async () => {
    const branches = await git(repo, 'branch', '--list');
    expect(branches).toContain('orchestrator');
    // Orphan: no shared history with main.
    const mainFiles = await git(repo, 'ls-tree', '--name-only', 'main');
    expect(mainFiles).not.toContain('manifest.json');
    const dataFiles = await git(repo, 'ls-tree', '--name-only', 'orchestrator');
    expect(dataFiles).toContain('manifest.json');
    expect(dataFiles).toContain('config.yml');
    const parents = await git(repo, 'rev-list', '--parents', '-n1', 'orchestrator');
    expect(parents.split(' ')).toHaveLength(1); // root commit
  });

  it('is idempotent', async () => {
    const again = await OrkStore.init(repo);
    const graph = await again.load();
    expect(graph.nodes.size).toBe(0);
  });

  it('open() without init throws', async () => {
    const bare = await makeHostRepo();
    await expect(OrkStore.open(bare)).rejects.toThrow(OrkNotInitializedError);
    await rm(bare, { recursive: true, force: true });
  });

  it('works on a repository that has no commits yet', async () => {
    // The data branch is an orphan, so it needs nothing from the host's
    // history — including a history. `git init && ork init` is the first
    // thing anyone types.
    const fresh = await tempDir('ork-unborn-');
    await git(fresh, 'init', '-b', 'main');

    const fresher = await OrkStore.init(fresh);
    const node = await fresher.createNode({ type: 'doc', title: 'first' });
    expect((await fresher.load(true)).get(node.fm.id)?.fm.title).toBe('first');
    expect(await git(fresh, 'ls-tree', '--name-only', 'orchestrator')).toContain('config.yml');
    // Nothing was invented on the host branch to make room for ork.
    expect(await gitOk(fresh, 'rev-parse', '--verify', '--quiet', 'refs/heads/main')).toBe(false);
  });
});

/**
 * The format gate. Archived moved out of the status axis, which is a
 * frontmatter change, so a build that has not learned about it must not be
 * allowed to read the data: it would find no `archived` status anywhere and
 * every decision holding a word it has never heard of, and frozen decisions
 * would quietly come unfrozen. That is the failure the bump prevents.
 */
describe('the data format gate', () => {
  it('stamps the current format on a fresh branch', async () => {
    const manifest = JSON.parse(await readFile(join(store.dataDir, 'manifest.json'), 'utf8'));
    expect(manifest.format).toBe(MANIFEST_FORMAT);
    // The cutover's format. A fresh store is format 3 and no lower: "normal
    // new stores accept only format 3 and fresh init creates it through the
    // daemon" (specification `01M21RJYQP`, decision 9).
    expect(MANIFEST_FORMAT).toBe(3);
    expect(store.format).toBe(MANIFEST_FORMAT);
  });

  it('refuses data from the far side of a bump, in either direction', () => {
    // The previous build's bounds were (1, 1). Its check on this build's data:
    expect(() => assertFormatSupported(2, 1, 1)).toThrow(OrkFormatError);
    expect(() => assertFormatSupported(2, 1, 1)).toThrow(
      'data branch format is 2, this build expects 1 — migrate first',
    );
    // And the reverse, which is the build the cutover ships: the floor rises
    // to 3 and format-2 data is refused the same way.
    expect(() => assertFormatSupported(2, 3, 3)).toThrow(
      'data branch format is 2, this build expects 3 — migrate first',
    );
    // Nonsense in the stamp is not a version, it is a broken branch.
    for (const bad of [undefined, null, '3', 2.5, 0]) {
      expect(() => assertFormatSupported(bad), JSON.stringify(bad)).toThrow(OrkFormatError);
    }
  });

  it('refuses an unmigrated branch, and no ordinary write touches the stamp', async () => {
    // The transitional era ended at the cutover: the floor is 3, and format-2
    // data gets the migrate-first refusal from this library gate. (The
    // *service* answers it differently — migrate-required, with a handle — and
    // `format.test.ts` is where that difference lives.)
    expect(MIN_MANIFEST_FORMAT).toBe(3);
    await writeFile(join(store.dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
    await git(store.dataDir, 'add', '-A');
    await git(store.dataDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'back to 2');
    await expect(OrkStore.open(repo)).rejects.toThrow(
      'data branch format is 2, this build expects 3 — migrate first',
    );

    // The stamp is still the migration's alone. On a current-format branch an
    // ordinary edit leaves manifest.json byte-identical.
    await writeFile(join(store.dataDir, 'manifest.json'), JSON.stringify({ format: 3 }) + '\n');
    await git(store.dataDir, 'add', '-A');
    await git(store.dataDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'back to 3');
    const reopened = await OrkStore.open(repo);
    const before = await readFile(join(reopened.dataDir, 'manifest.json'), 'utf8');
    await reopened.createNode({ type: 'doc', title: 'written after the cutover' });
    expect(await readFile(join(reopened.dataDir, 'manifest.json'), 'utf8')).toBe(before);
  });

  it('refuses a branch whose manifest is missing or unreadable', async () => {
    await rm(join(store.dataDir, 'manifest.json'));
    await expect(OrkStore.open(repo)).rejects.toThrow(OrkFormatError);
  });
});

describe('a branch that only shares ork’s name', () => {
  it('is refused without being claimed into the hidden worktree', async () => {
    const host = await makeHostRepo();
    await git(host, 'branch', 'orchestrator');

    await expect(OrkStore.open(host)).rejects.toThrow(/config\.yml missing/);
    // The claim is what does the damage: a worktree checkout the user cannot
    // see, and their own branch refused to them from then on.
    expect(existsSync(join(host, '.git', 'ork', 'worktree'))).toBe(false);
    await git(host, 'switch', '--quiet', 'orchestrator');
    expect(await git(host, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('orchestrator');
  });

  it('is given back when only the checkout could show it was unusable', async () => {
    // config.yml is on the branch, so nothing short of parsing it can tell.
    await writeFile(join(store.dataDir, 'config.yml'), 'edgeTypes: []\ntypes: {}\n');
    await git(store.dataDir, 'add', '-A');
    await git(
      store.dataDir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '--quiet',
      '-m',
      'break the config',
    );
    await git(repo, 'worktree', 'remove', '--force', store.dataDir);

    await expect(OrkStore.open(repo)).rejects.toThrow(/edgeTypes/);
    expect(existsSync(store.dataDir)).toBe(false);
    await git(repo, 'switch', '--quiet', 'orchestrator');
    expect(await git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('orchestrator');
  });
});

describe('node lifecycle', () => {
  it('creates, reads back, and commits one commit per mutation', async () => {
    const before = Number(await git(store.dataDir, 'rev-list', '--count', 'HEAD'));
    const a = await store.createNode({ type: 'group', title: 'Root group', status: 'active' });
    const b = await store.createNode({ type: 'feature', title: 'Payment retry', parent: a.fm.id });
    await store.setStatus(b.fm.id, 'active');
    const after = Number(await git(store.dataDir, 'rev-list', '--count', 'HEAD'));
    expect(after - before).toBe(3);

    const graph = await store.load(true);
    expect(graph.childrenOf(a.fm.id).map((n) => n.fm.id)).toEqual([b.fm.id]);
    expect(graph.get(b.fm.id)?.fm.status).toBe('active');
    expect(b.file).toMatch(/^nodes\/[0-9A-Z]{26}-payment-retry\.md$/);
  });

  it('rejects nodes with missing parents or edge targets', async () => {
    await expect(
      store.createNode({ type: 'doc', title: 'x', parent: '01J9F3ZK8Q2W7XW5B6N7M8P9RS' }),
    ).rejects.toThrow(/does not exist/);
    const a = await store.createNode({ type: 'doc', title: 'a' });
    await expect(
      store.addEdge(a.fm.id, { to: '01J9F3ZK8Q2W7XW5B6N7M8P9RS', type: 'relates' }),
    ).rejects.toThrow(/does not exist/);
  });

  it('serializes concurrent writes through the queue', async () => {
    const before = Number(await git(store.dataDir, 'rev-list', '--count', 'HEAD'));
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => store.createNode({ type: 'doc', title: `doc ${i}` })),
    );
    expect(new Set(results.map((n) => n.fm.id)).size).toBe(8);
    const after = Number(await git(store.dataDir, 'rev-list', '--count', 'HEAD'));
    expect(after - before).toBe(8);
    const graph = await store.load(true);
    expect(graph.nodes.size).toBe(8);
  });

  it('reparent refuses cycles', async () => {
    const a = await store.createNode({ type: 'group', title: 'a' });
    const b = await store.createNode({ type: 'group', title: 'b', parent: a.fm.id });
    await expect(store.setParent(a.fm.id, b.fm.id)).rejects.toThrow(/cycle/);
  });

  it('retype enforces the target contract: pr binding blocks doc→research', async () => {
    const f = await store.createNode({
      type: 'feature',
      title: 'has pr',
      bindings: { pr: 9, branch: 'x' },
    });
    await expect(store.retype(f.fm.id, 'research')).rejects.toThrow(/not valid for type/);
    const d = await store.createNode({ type: 'doc', title: 'graduates' });
    const graduated = await store.retype(d.fm.id, 'feature');
    expect(graduated.fm.type).toBe('feature');
  });

  /**
   * The target's vocabulary is part of its contract, and a node's status is
   * rarely a word the new type speaks — no type but `doc` declares `draft`. If
   * retype simply refused, a doc could never become anything: there is no
   * status the user could set first that `feature` would accept. So the status
   * travels, translated to the same category said the target's way.
   */
  describe('retype translates the status it carries', () => {
    it('keeps the category and takes the target’s word for it', async () => {
      const d = await store.createNode({ type: 'doc', title: 'was a draft' });
      await store.setStatus(d.fm.id, 'draft'); // active category
      expect((await store.retype(d.fm.id, 'feature')).fm.status).toBe('active');

      const f = await store.createNode({ type: 'feature', title: 'was dropped' });
      await store.setStatus(f.fm.id, 'dropped');
      expect((await store.retype(f.fm.id, 'decision')).fm.status).toBe('moot');
    });

    it('keeps a name the target happens to share', async () => {
      const f = await store.createNode({ type: 'feature', title: 'shared word' });
      await store.setStatus(f.fm.id, 'active');
      expect((await store.retype(f.fm.id, 'bug')).fm.status).toBe('active');
    });

    it('falls back to the default when the target cannot say that category', async () => {
      // `session` declares only `closed`, so a todo node retyped into one has
      // nowhere else to land.
      const g = await store.createNode({ type: 'group', title: 'not really a group' });
      expect(g.fm.status).toBe('todo');
      expect((await store.retype(g.fm.id, 'doc')).fm.status).toBe('planned');
    });

    it('says so in the commit subject rather than moving a status silently', async () => {
      const d = await store.createNode({ type: 'doc', title: 'audited' });
      await store.retype(d.fm.id, 'feature');
      expect(await git(store.dataDir, 'log', '-1', '--format=%s')).toBe(
        `node: retype ${d.fm.id} → feature (status planned → todo)`,
      );
    });
  });

  it('is born at its type’s first-listed status, every seeded type', async () => {
    const born: Record<string, string> = {};
    for (const type of ['feature', 'bug', 'spike', 'doc', 'research', 'group', 'decision']) {
      born[type] = (await store.createNode({ type, title: `a ${type}` })).fm.status;
    }
    expect(born).toEqual({
      feature: 'todo',
      bug: 'todo',
      spike: 'todo',
      doc: 'planned',
      research: 'todo',
      group: 'todo',
      // A decision starts as a question, not as a ruling.
      decision: 'proposed',
    });
    // The session record is the interesting one: it declares a single status
    // and is born terminal, because it records something that already happened.
    const parent = await store.createNode({ type: 'feature', title: 'worked on' });
    const record = await store.createNode({
      type: 'session',
      title: 'session: worked on',
      parent: parent.fm.id,
    });
    expect(record.fm.status).toBe('closed');
  });

  it('refuses a status the node’s type does not declare, and lists the legal ones', async () => {
    const doc = await store.createNode({ type: 'doc', title: 'the glossary' });
    const err = await store.setStatus(doc.fm.id, 'done').catch((e: OrkError) => e);
    expect((err as OrkError).message).toContain("for type 'doc'");
    expect((err as OrkError).message).toContain('planned | draft | living | filed | retired');
    // …and the node on disk is untouched by the attempt.
    expect((await store.load(true)).get(doc.fm.id)?.fm.status).toBe('planned');
  });

  it('freezes a decision at both terminal categories, and leaves a living doc editable', async () => {
    const dec = await store.createNode({
      type: 'decision',
      title: 'Use Tauri',
      status: 'deciding',
    });
    await store.setBody(dec.fm.id, 'Locked on spike evidence.', bodyVersion(''));
    await store.setStatus(dec.fm.id, 'ruled');
    await expect(store.setBody(dec.fm.id, 'rewrite history', bodyVersion('Locked on spike evidence.'))).rejects.toThrow(OrkFrozenError);
    await expect(store.setTitle(dec.fm.id, 'nope')).rejects.toThrow(OrkFrozenError);
    await expect(store.setStatus(dec.fm.id, 'deciding')).rejects.toThrow(OrkFrozenError);
    // The refusal names what the node actually is, not what decisions used to
    // be called, and still says what to do instead.
    const err = await store.setBody(dec.fm.id, 'x', bodyVersion('Locked on spike evidence.')).catch((e: OrkError) => e);
    expect((err as OrkError).message).toMatch(/^decision \S+ is ruled and frozen/);
    expect((err as OrkError).message).toMatch(/supersede it with a new decision/);
    await expect(store.retype(dec.fm.id, 'doc')).rejects.toThrow(OrkFrozenError);
    await expect(store.setMeta(dec.fm.id, { ticket: 'build' })).rejects.toThrow(OrkFrozenError);
    // Claims are not an exception to freezing: "validation continues to
    // enforce eligible writable nodes, frozen types and app-authored
    // restrictions" (specification `01M21RJYQP`, decision 5).
    await expect(store.acquireClaim(dec.fm.id, 'someone')).rejects.toThrow(OrkFrozenError);
    await expect(store.forceReleaseClaim(dec.fm.id)).rejects.toThrow(OrkFrozenError);

    // The one legal edit on a frozen node — and it goes both ways. A node that
    // could be archived and never restored would be deletable by housekeeping,
    // in a system whose first rule is that there is no delete.
    const archived = await store.archive(dec.fm.id);
    expect(archived.fm.archived).toBe(true);
    expect(archived.fm.status).toBe('ruled');
    const restored = await store.restore(dec.fm.id);
    expect(restored.fm.archived).toBeUndefined();
    expect(restored.fm.status).toBe('ruled');

    // Dropped is terminal too: a moot question is as settled as a ruled one,
    // and editing a dead question into a live one is the same forgery.
    const moot = await store.createNode({ type: 'decision', title: 'Ship on Tuesday?' });
    await store.setStatus(moot.fm.id, 'moot');
    await expect(store.setBody(moot.fm.id, 'actually', bodyVersion(''))).rejects.toThrow(OrkFrozenError);

    // `living` is a done-category status, but doc is not a freezing type — a
    // current document stays editable forever, which is why the word exists.
    const glossary = await store.createNode({ type: 'doc', title: 'glossary' });
    await store.setStatus(glossary.fm.id, 'living');
    expect(
      (await store.setBody(glossary.fm.id, 'a current definition', bodyVersion(''))).body,
    ).toBe('a current definition');
    expect((await store.setTitle(glossary.fm.id, 'the glossary')).fm.title).toBe('the glossary');
  });

  /**
   * Archiving is visibility housekeeping, not a verdict. The tests below are
   * the fault this rework exists to fix: archiving used to overwrite the status
   * and so destroyed the answer to "what happened to it?" — after which nobody
   * could tell whether a node had finished, died, or been replaced.
   */
  describe('archive and restore', () => {
    it('sets the flag with the status untouched, and clears it again', async () => {
      const feature = await store.createNode({ type: 'feature', title: 'ship the thing' });
      await store.setStatus(feature.fm.id, 'dropped');

      const archived = await store.archive(feature.fm.id);
      expect(archived.fm.archived).toBe(true);
      expect(archived.fm.status).toBe('dropped');

      const restored = await store.restore(feature.fm.id);
      // Absent, not false: one representation of not-archived, not two.
      expect(restored.fm.archived).toBeUndefined();
      expect(restored.fm.status).toBe('dropped');
      expect(await readFile(join(store.dataDir, restored.file), 'utf8')).not.toContain('archived');
    });

    it('round-trips every status a type has, whatever the category', async () => {
      // A dropped feature stays visibly dropped and a done one stays done —
      // the two states archiving used to be unable to tell apart.
      for (const status of ['todo', 'active', 'done', 'dropped']) {
        const node = await store.createNode({ type: 'feature', title: `a ${status} feature` });
        await store.setStatus(node.fm.id, status);
        expect((await store.archive(node.fm.id)).fm.status).toBe(status);
        const back = await store.restore(node.fm.id);
        expect(back.fm.status, status).toBe(status);
        expect(back.fm.archived).toBeUndefined();
      }
    });

    it('records the preserved status in the commit subject', async () => {
      // The migration recovers pre-archive statuses by reading these subjects,
      // so the shape is load-bearing, not decoration.
      const dec = await store.createNode({ type: 'decision', title: 'settled', status: 'ruled' });
      await store.archive(dec.fm.id);
      expect(await git(store.dataDir, 'log', '-1', '--format=%s')).toBe(
        `node: archive ${dec.fm.id} (status ruled)`,
      );
      await store.restore(dec.fm.id);
      expect(await git(store.dataDir, 'log', '-1', '--format=%s')).toBe(
        `node: restore ${dec.fm.id} (status ruled)`,
      );
    });

    it('is the only edit a frozen node accepts, in both directions', async () => {
      const dec = await store.createNode({ type: 'decision', title: 'frozen', status: 'ruled' });
      expect((await store.archive(dec.fm.id)).fm.archived).toBe(true);
      // Still frozen while it is away: archiving is not a way in.
      await expect(store.setBody(dec.fm.id, 'x', bodyVersion(''))).rejects.toThrow(
        OrkFrozenError,
      );
      await expect(store.setTitle(dec.fm.id, 'x')).rejects.toThrow(OrkFrozenError);
      await expect(store.retype(dec.fm.id, 'doc')).rejects.toThrow(OrkFrozenError);
      await expect(store.setStatus(dec.fm.id, 'moot')).rejects.toThrow(OrkFrozenError);
      await expect(store.setMeta(dec.fm.id, { ticket: 'x' })).rejects.toThrow(OrkFrozenError);
      await expect(store.acquireClaim(dec.fm.id, 'x')).rejects.toThrow(OrkFrozenError);
      // And it comes back out. Archiving a frozen node it could never leave
      // would be a delete, and there is no delete.
      expect((await store.restore(dec.fm.id)).fm.archived).toBeUndefined();
    });

    it('keeps an archived node out of play as a blocker', async () => {
      const blocker = await store.createNode({ type: 'feature', title: 'in the way' });
      const blocked = await store.createNode({ type: 'feature', title: 'waiting' });
      await store.addEdge(blocker.fm.id, { to: blocked.fm.id, type: 'blocks' });
      expect((await store.load(true)).isBlocked(blocked.fm.id)).toBe(true);
      await store.archive(blocker.fm.id);
      // Still `todo` — it was never done — but no longer anybody's problem.
      expect((await store.load(true)).get(blocker.fm.id)?.fm.status).toBe('todo');
      expect((await store.load(true)).isBlocked(blocked.fm.id)).toBe(false);
      await store.restore(blocker.fm.id);
      expect((await store.load(true)).isBlocked(blocked.fm.id)).toBe(true);
    });
  });

  it('supersession derives across store loads', async () => {
    const old = await store.createNode({ type: 'decision', title: 'old way', status: 'ruled' });
    const neu = await store.createNode({
      type: 'decision',
      title: 'new way',
      status: 'ruled',
      edges: [{ to: old.fm.id, type: 'supersedes' }],
    });
    const graph = await store.load(true);
    expect(graph.isSuperseded(old.fm.id)).toBe(true);
    expect(graph.supersededBy(old.fm.id)[0]?.fm.id).toBe(neu.fm.id);
  });

  it('resolve() accepts ulid prefixes and slug fragments', async () => {
    const n = await store.createNode({ type: 'doc', title: 'Unique Slug Here' });
    expect((await store.resolve(n.fm.id.slice(0, 10))).fm.id).toBe(n.fm.id);
    expect((await store.resolve('unique-slug')).fm.id).toBe(n.fm.id);
    await expect(store.resolve('zzzznope')).rejects.toThrow(/no node/);
  });

  it('reports a second file claiming a live node id instead of shadowing it', async () => {
    const node = await store.createNode({ type: 'doc', title: 'original' });
    const copy = `nodes/${node.fm.id}-zz-stale-copy.md`;
    await writeFile(
      join(store.dataDir, copy),
      `---\nid: ${node.fm.id}\ntype: doc\ntitle: stale copy\nstatus: planned\n---\n`,
    );

    const graph = await store.load(true);
    expect(graph.nodes.size).toBe(1);
    expect(graph.get(node.fm.id)?.fm.title).toBe('original');
    expect(graph.problems).toHaveLength(1);
    expect(graph.problems[0]?.file).toBe(copy);
    expect(graph.problems[0]?.message).toContain(node.file);
  });

  it('reports hand-written parent cycles rather than losing the nodes silently', async () => {
    const write = async (id: string, parent: string, slug: string) => {
      await writeFile(
        join(store.dataDir, 'nodes', `${id}-${slug}.md`),
        `---\nid: ${id}\ntype: doc\ntitle: ${slug}\nstatus: planned\nparent: ${parent}\n---\n`,
      );
    };
    const good = await store.createNode({ type: 'doc', title: 'good' });
    const [x, y, self] = [newUlid(), newUlid(), newUlid()];
    await write(x, y, 'x');
    await write(y, x, 'y');
    await write(self, self, 'self');

    const graph = await store.load(true);
    expect([...graph.nodes.keys()]).toEqual([good.fm.id]);
    // Every file that failed to become a node says so: nothing is on disk
    // and absent from the listing without a problem naming it.
    expect(graph.problems.map((p) => p.file).sort()).toEqual(
      [`nodes/${x}-x.md`, `nodes/${y}-y.md`, `nodes/${self}-self.md`].sort(),
    );
    expect(graph.problems.find((p) => p.file.includes(self))?.message).toMatch(
      /parent is the node itself/,
    );
    expect(graph.problems.find((p) => p.file.includes(x))?.message).toMatch(/parent cycle/);
  });

  it('resolve() matches the slug only, not the constant parts of the path', async () => {
    // Every file is `nodes/<ULID>-<slug>.md`, so matching the whole path let
    // 'node', 'md' and 's' name the entire graph.
    const target = await store.createNode({ type: 'doc', title: 'Node sizing' });
    for (const title of ['Payment retry', 'Cache warming', 'Queue drain', 'Session log']) {
      await store.createNode({ type: 'doc', title });
    }
    expect((await store.resolve('node')).fm.id).toBe(target.fm.id);
    for (const noise of ['md', 'nodes', '.md']) {
      await expect(store.resolve(noise)).rejects.toThrow(/no node matches/);
    }
    // 's' used to name all five through `nodes/`; now only the two slugs holding one.
    await expect(store.resolve('s')).rejects.toThrow(/ambiguous: \S+, \S+$/);

    // A file someone named by hand keeps its whole basename as the slug.
    const byHand = newUlid();
    await writeFile(
      join(store.dataDir, 'nodes', 'hand-named-plan.md'),
      `---\nid: ${byHand}\ntype: doc\ntitle: by hand\nstatus: planned\n---\n`,
    );
    await store.load(true);
    expect((await store.resolve('hand-named')).fm.id).toBe(byHand);
  });

  it('collects parse problems without dropping the whole graph', async () => {
    await store.createNode({ type: 'doc', title: 'good' });
    await writeFile(join(store.dataDir, 'nodes', 'broken.md'), 'no frontmatter here');
    const graph = await store.load(true);
    expect(graph.nodes.size).toBe(1);
    expect(graph.problems).toHaveLength(1);
    expect(graph.problems[0]?.file).toBe('nodes/broken.md');
  });

  /**
   * A broken taxonomy is a broken repo and fails the load outright; one node
   * written against the wrong vocabulary is not. It goes to the problem channel
   * — reported by name, never quietly defaulted to something plausible — and
   * every other node still loads, because a graph you cannot open is a graph
   * you cannot fix.
   */
  it('reports a node whose status its type does not declare, and loads the rest', async () => {
    const good = await store.createNode({ type: 'doc', title: 'good' });
    const stray = newUlid();
    await writeFile(
      join(store.dataDir, 'nodes', `${stray}-stray.md`),
      `---\nid: ${stray}\ntype: doc\ntitle: stray\nstatus: ruled\n---\n`,
    );

    const graph = await store.load(true);
    expect([...graph.nodes.keys()]).toEqual([good.fm.id]);
    expect(graph.problems).toHaveLength(1);
    expect(graph.problems[0]?.file).toBe(`nodes/${stray}-stray.md`);
    // The message has to carry the way out: which type refused, and what it
    // would have accepted.
    expect(graph.problems[0]?.message).toContain("for type 'doc'");
    expect(graph.problems[0]?.message).toContain('planned | draft | living | filed | retired');
    expect(graph.problems[0]?.message).toContain('"ruled"');
  });
});

/**
 * `session` is the seed config's one `humanAuthored: false` type: close-out
 * records the app writes and nobody edits afterwards. The webview already
 * renders them read-only, but the guard has to live in the store or the CLI
 * and raw /rpc rewrite the audit trail behind the UI's back.
 */
describe('app-authored records', () => {
  const summary = 'Closed out the work.';

  async function sessionRecord() {
    const target = await store.createNode({ type: 'feature', title: 'worked on', status: 'active' });
    return store.createNode({
      type: 'session',
      title: 'session: worked on',
      parent: target.fm.id,
      body: summary,
    });
  }

  it('still writes them — creation is the legitimate authoring path', async () => {
    const record = await sessionRecord();
    expect(record.fm.type).toBe('session');
    expect(record.body).toBe(summary);
    // Its type declares one status and it is born there.
    expect(record.fm.status).toBe('closed');
  });

  it('refuses setBody, setTitle and retype once written', async () => {
    const record = await sessionRecord();
    await expect(store.setBody(record.fm.id, 'rewrote the audit record', bodyVersion(summary))).rejects.toThrow(
      OrkAppAuthoredError,
    );
    await expect(store.setTitle(record.fm.id, 'never happened')).rejects.toThrow(OrkAppAuthoredError);
    await expect(store.retype(record.fm.id, 'doc')).rejects.toThrow(OrkAppAuthoredError);
    // Refused, not half-applied: the record on disk is the one the app wrote.
    // Bodies come back from disk canonical now (`01M21W85DD`), so this is an
    // exact comparison rather than a trimmed one.
    expect((await store.load(true)).get(record.fm.id)?.body).toBe(summary);
  });

  it('refuses retype into the type, so a hand-written node cannot become one', async () => {
    const doc = await store.createNode({ type: 'doc', title: 'fake close-out', body: 'made up' });
    await expect(store.retype(doc.fm.id, 'session')).rejects.toThrow(OrkAppAuthoredError);
    expect((await store.load(true)).get(doc.fm.id)?.fm.type).toBe('doc');
  });

  it('carries the frozen code, so clients already treat it as permanent', async () => {
    const record = await sessionRecord();
    const err = await store.setBody(record.fm.id, 'nope', bodyVersion(summary)).catch((e: OrkError) => e);
    expect(err).toBeInstanceOf(OrkAppAuthoredError);
    expect((err as OrkError).code).toBe('ORK_FROZEN');
    expect((err as OrkError).message).toMatch(/'session' records are app-authored/);
  });

  it('leaves the rest of the graph mutable: status, archive, parent, meta, edges', async () => {
    const record = await sessionRecord();
    const other = await store.createNode({ type: 'group', title: 'triage' });

    // Setting a session to its own single status is a legal no-op; there is
    // nowhere else for it to go, and the type says so.
    expect((await store.setStatus(record.fm.id, 'closed')).fm.status).toBe('closed');
    await expect(store.setStatus(record.fm.id, 'active')).rejects.toThrow(/status must be one of/);
    expect((await store.setParent(record.fm.id, other.fm.id)).fm.parent).toBe(other.fm.id);
    expect((await store.setMeta(record.fm.id, { reviewed: true })).fm.meta?.reviewed).toBe(true);
    const edged = await store.addEdge(record.fm.id, { to: other.fm.id, type: 'relates' });
    expect(edged.fm.edges).toHaveLength(1);
    const unedged = await store.removeEdge(record.fm.id, { to: other.fm.id, type: 'relates' });
    expect(unedged.fm.edges).toBeUndefined();
    // The Warboss's triage files these away; archiving must keep working, and
    // it no longer overwrites the one status a session record is allowed.
    const filed = await store.archive(record.fm.id);
    expect(filed.fm.archived).toBe(true);
    expect(filed.fm.status).toBe('closed');
  });

  it('reads the flag from live config, and leaves bindings alone', async () => {
    // Not hardcoded to `session`: a type the seed config never heard of earns
    // the same treatment, and one that says humanAuthored: true stays open.
    const original = await readFile(join(store.dataDir, 'config.yml'), 'utf8');
    await writeFile(
      join(store.dataDir, 'config.yml'),
      `${original}\n  receipt:\n    humanAuthored: false\n    bindings: [pr, branch]\n  memo:\n    humanAuthored: true\n`,
    );
    await store.invalidate();

    const receipt = await store.createNode({ type: 'receipt', title: 'issued', body: 'as issued' });
    await expect(store.setBody(receipt.fm.id, 'reissued', bodyVersion('as issued'))).rejects.toThrow(OrkAppAuthoredError);
    // Bindings are graph wiring, not the record's text — still allowed.
    expect((await store.setBindings(receipt.fm.id, { pr: 7 })).fm.bindings?.pr).toBe(7);

    const memo = await store.createNode({ type: 'memo', title: 'ordinary' });
    expect((await store.setBody(memo.fm.id, 'edited freely', bodyVersion(''))).body).toBe(
      'edited freely',
    );
  });
});

describe('a mutation whose commit fails', () => {
  /**
   * Signing with a gpg that does not exist: `git add` succeeds, `git commit`
   * dies, and the edit is left staged — the same shape as a locked signing
   * key, an index.lock another git is holding, or a full disk.
   */
  const breakCommits = async () => {
    await git(store.dataDir, 'config', 'commit.gpgSign', 'true');
    await git(store.dataDir, 'config', 'gpg.program', join(repo, 'no-such-gpg'));
  };
  const repairCommits = async () => {
    await git(store.dataDir, 'config', 'commit.gpgSign', 'false');
  };

  it('rolls an edit back instead of leaving it for the next commit to launder', async () => {
    const node = await store.createNode({ type: 'doc', title: 'original' });
    await breakCommits();

    await expect(store.setTitle(node.fm.id, 'renamed')).rejects.toThrow();
    // Disk is as the mutation found it — nothing modified, nothing staged.
    expect(await git(store.dataDir, 'status', '--porcelain')).toBe('');
    expect(await readFile(join(store.dataDir, node.file), 'utf8')).toContain('title: original');
    // …and the graph the caller can still read agrees with disk, not with the
    // write that was rejected.
    expect((await store.load()).get(node.fm.id)?.fm.title).toBe('original');

    await repairCommits();
    const next = await store.createNode({ type: 'doc', title: 'unrelated' });
    const files = await git(store.dataDir, 'show', '--name-only', '--format=', 'HEAD');
    expect(files.trim()).toBe(next.file);
  });

  it('leaves no half-created node behind', async () => {
    await breakCommits();
    await expect(store.createNode({ type: 'doc', title: 'never born' })).rejects.toThrow();
    expect(await git(store.dataDir, 'status', '--porcelain')).toBe('');
    expect(await readdir(join(store.dataDir, 'nodes'))).toEqual(['.gitkeep']);
    expect((await store.load()).nodes.size).toBe(0);
  });

  it('surfaces the git failure rather than a rollback error', async () => {
    await breakCommits();
    await expect(store.createNode({ type: 'doc', title: 'x' })).rejects.toThrow(/gpg|sign/i);
  });
});

describe('atomic-write residue', () => {
  it('is swept instead of committed', async () => {
    // What a process killed between writeFile and rename leaves behind.
    const litter = `nodes/${newUlid()}-crashed.md.tmp-424242-deadbeef`;
    await writeFile(join(store.dataDir, litter), 'half a node');

    const node = await store.createNode({ type: 'doc', title: 'after the crash' });
    const files = await git(store.dataDir, 'show', '--name-only', '--format=', 'HEAD');
    expect(files.trim()).toBe(node.file);
    expect(existsSync(join(store.dataDir, litter))).toBe(false);
    expect(await git(store.dataDir, 'status', '--porcelain')).toBe('');
  });
});

describe('hook environment', () => {
  it('commits to the data branch with GIT_DIR and friends exported', async () => {
    // What a git hook exports. Inherited, they aim the child git at another
    // repository entirely — commitAll would fail on the hook's index.
    Object.assign(process.env, {
      GIT_DIR: join(repo, 'not-a-repo.git'),
      GIT_WORK_TREE: join(repo, 'not-a-worktree'),
      GIT_INDEX_FILE: join(repo, 'not-an-index'),
    });
    try {
      const node = await store.createNode({ type: 'doc', title: 'hooked' });
      expect(await git(store.dataDir, 'status', '--porcelain')).toBe('');
      expect(await git(store.dataDir, 'log', '-1', '--format=%s')).toContain(
        `node: create ${node.fm.id}`,
      );
      expect((await store.load(true)).get(node.fm.id)?.fm.title).toBe('hooked');
    } finally {
      for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
        delete process.env[name];
      }
    }
  });
});

describe('layout', () => {
  it('writes coalesced layout commits and skips no-ops', async () => {
    const wrote = await store.writeLayout('root', { nodes: { a: { x: 1, y: 2 } } });
    expect(wrote).toBe(true);
    const again = await store.writeLayout('root', { nodes: { a: { x: 1, y: 2 } } });
    expect(again).toBe(false);
    expect(await store.readLayout('root')).toEqual({ nodes: { a: { x: 1, y: 2 } } });
    await expect(store.readLayout('../evil')).rejects.toThrow(/bad canvas id/);
  });
});

/**
 * The snapshot is the sole data plane, so a fact a client would otherwise
 * re-derive belongs in it. Category, because no client should have to learn
 * that a doc's `living` and a decision's `ruled` mean the same thing; archived,
 * because where it is written changed once already.
 */
describe('the snapshot', () => {
  it('carries the category and the archived flag on every node', async () => {
    const doc = await store.createNode({ type: 'doc', title: 'the glossary' });
    await store.setStatus(doc.fm.id, 'living');
    const dec = await store.createNode({ type: 'decision', title: 'settled', status: 'ruled' });
    const dropped = await store.createNode({ type: 'feature', title: 'not doing it' });
    await store.setStatus(dropped.fm.id, 'dropped');
    await store.archive(dropped.fm.id);

    const snapshot = toSnapshot(await store.load(true));
    const of = (id: string) => snapshot.nodes.find((n) => n.fm.id === id)!.derived;

    // Every node, not just the interesting ones.
    for (const node of snapshot.nodes) {
      expect(node.derived.category, node.fm.title).toBeDefined();
      expect(typeof node.derived.archived, node.fm.title).toBe('boolean');
    }
    // Two different words, one category — which is the whole reason to carry it.
    expect(of(doc.fm.id).category).toBe('done');
    expect(of(dec.fm.id).category).toBe('done');
    expect(of(doc.fm.id).archived).toBe(false);
    // And the fault this fixes: archived says nothing about the outcome, so
    // both facts survive on the wire.
    expect(of(dropped.fm.id)).toMatchObject({ category: 'dropped', archived: true });
    expect(snapshot.nodes.find((n) => n.fm.id === dropped.fm.id)!.fm.status).toBe('dropped');
  });
});

/**
 * The client seam. The daemon dispatches `client[op]` and the socket client
 * builds its methods by walking `CLIENT_OPS`, so both of those carry a new op
 * the moment the list and the interface agree — which is what this checks.
 */
describe('the wire surface', () => {
  it('implements every op the protocol declares, restore among them', async () => {
    const client = new DirectClient(store);
    expect(CLIENT_OPS).toContain('restore');
    for (const op of CLIENT_OPS) {
      expect(typeof (client as unknown as Record<string, unknown>)[op], op).toBe('function');
    }
  });

  it('archives and restores through the client, snapshot and all', async () => {
    const client = new DirectClient(store);
    const feature = await client.create({ type: 'feature', title: 'reversible' });
    await client.setStatus(feature.fm.id, 'done');

    const archived = await client.archive(feature.fm.id);
    expect(archived.fm.archived).toBe(true);
    expect(archived.derived).toMatchObject({ archived: true, category: 'done' });

    const restored = await client.restore(feature.fm.id);
    expect(restored.fm.archived).toBeUndefined();
    expect(restored.derived).toMatchObject({ archived: false, category: 'done' });
    // What archiving used to destroy, and the reason it is a flag now.
    expect(restored.fm.status).toBe('done');
  });
});

describe('history', () => {
  it('parses real git output, newest commit first', async () => {
    const node = await store.createNode({ type: 'doc', title: 'Historied' });
    await store.setStatus(node.fm.id, 'draft');
    const entries = parseNodeHistory(await store.nodeHistory(node.fm.id));
    expect(entries).toHaveLength(2);
    expect(entries[0]?.subject).toBe(`node: status ${node.fm.id} → draft`);
    expect(entries[1]?.subject).toContain('node: create');
    for (const entry of entries) {
      expect(entry.sha).toMatch(/^[0-9a-f]{7,}$/);
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe('activity log', () => {
  it('returns recent commits newest first, hash + ISO timestamp + raw subject', async () => {
    const node = await store.createNode({ type: 'feature', title: 'Recent' });
    await store.setStatus(node.fm.id, 'active');
    const log = await store.activityLog(50);
    // Newest first: the status commit precedes the create, and both sit on
    // top of the branch's `ork init:` seed commit.
    expect(log[0]?.subject).toBe(`node: status ${node.fm.id} → active`);
    expect(log[1]?.subject).toBe(`node: create ${node.fm.id} recent`);
    expect(log[log.length - 1]?.subject).toMatch(/^ork init: /);
    for (const entry of log) {
      expect(entry.hash).toMatch(/^[0-9a-f]{40}$/);
      expect(Number.isNaN(Date.parse(entry.timestamp))).toBe(false);
    }
  });

  it('honours the bound', async () => {
    await store.createNode({ type: 'feature', title: 'One' });
    await store.createNode({ type: 'feature', title: 'Two' });
    expect(await store.activityLog(2)).toHaveLength(2);
  });

  it('refuses a count outside 1..max as validation, not as a git error', async () => {
    for (const bad of [0, -1, 1.5, 501, Number.NaN]) {
      await expect(store.activityLog(bad)).rejects.toMatchObject({ code: 'ORK_VALIDATION' });
    }
  });
});

describe('sync', () => {
  it('pushes to and pulls from a bare origin', async () => {
    const bare = await mkdtemp(join(tmpdir(), 'ork-origin-'));
    await git(bare, 'init', '--bare');
    await git(repo, 'remote', 'add', 'origin', bare);
    await store.createNode({ type: 'doc', title: 'synced' });
    const result = await store.sync();
    expect(result.pushed).toBe(true);
    const refs = await git(bare, 'for-each-ref', '--format=%(refname:short)');
    expect(refs).toContain('orchestrator');
    await rm(bare, { recursive: true, force: true });
  });

  it('reports no remote gracefully', async () => {
    const result = await store.sync();
    expect(result.note).toBe('no origin remote');
  });

  it('serves what the pull brought even when the push then fails', async () => {
    const origin = await makeBareOrigin();
    await git(repo, 'remote', 'add', 'origin', origin);
    await store.sync();

    const peer = await makePeer(origin);
    const theirs = await peer.createNode({ type: 'doc', title: 'from the peer' });
    await peer.sync();

    // The pull lands and rewrites the worktree; the push cannot. The cached
    // graph is stale from the moment the pull returns, whatever happens next.
    await git(repo, 'config', 'remote.origin.pushurl', join(repo, 'no-such-remote.git'));
    await store.load();
    await expect(store.sync()).rejects.toThrow();
    expect((await store.load()).get(theirs.fm.id)?.fm.title).toBe('from the peer');
  });

  it('honors a config.yml that arrived with the pull', async () => {
    const origin = await makeBareOrigin();
    await git(repo, 'remote', 'add', 'origin', origin);
    await store.sync();

    const peer = await makePeer(origin);
    await writeFile(
      join(peer.dataDir, 'config.yml'),
      'edgeTypes: [relates]\ntypes:\n  doc:\n  telemetry:\n',
    );
    await git(peer.dataDir, 'add', '-A');
    await git(
      peer.dataDir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '--quiet',
      '-m',
      'config: add telemetry',
    );
    await peer.sync();

    await store.load();
    await store.sync();
    // The taxonomy is data too: a type that did not exist locally before the
    // pull has to validate after it.
    const node = await store.createNode({ type: 'telemetry', title: 'ingest lag' });
    expect(node.fm.type).toBe('telemetry');
  });
});

/**
 * Taxonomy evolution: a branch seeded before a type existed, catching up.
 *
 * The gate these tests are really about is ordering — the resulting config is
 * validated BEFORE anything is written, so a block that would break the branch
 * costs an error message rather than a repo nobody can open.
 */
describe('adding types to an existing branch', () => {
  /** The data branch as it would look if it had been seeded before `drop`. */
  async function backdateTaxonomy(...drop: string[]): Promise<void> {
    const file = join(store.dataDir, 'config.yml');
    const doc = YAML.parseDocument(await readFile(file, 'utf8'));
    const types = doc.get('types') as YAML.YAMLMap;
    for (const name of drop) types.delete(name);
    await writeFile(file, doc.toString({ lineWidth: 0 }));
    await git(store.dataDir, 'add', '-A');
    await git(
      store.dataDir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '--quiet',
      '-m',
      'test: an older taxonomy',
    );
    await store.invalidate();
  }

  const commitCount = (): Promise<string> =>
    git(store.dataDir, 'rev-list', '--count', 'HEAD');

  it('adopts a seed type and the store is speaking it immediately', async () => {
    await backdateTaxonomy('diagram');
    expect(store.config.types.diagram).toBeUndefined();

    const result = await store.addTypes(['diagram']);
    expect(result.added).toHaveLength(1);
    expect(result.added[0]).toMatchObject({ name: 'diagram', source: 'seed' });
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);

    // No reload, no daemon restart: the config this process holds is the one
    // that just landed on the branch.
    expect(store.config.types.diagram?.statuses?.map((s) => s.name)).toEqual([
      'draft',
      'current',
      'retired',
    ]);
    // And the graph validator agrees, which is the whole point of adopting it.
    const node = await store.createNode({ type: 'diagram', title: 'a drawing' });
    expect(node.fm.status).toBe('draft');
  });

  it('commits through the store, message and all', async () => {
    await backdateTaxonomy('diagram');
    const before = Number(await commitCount());
    await store.addTypes(['diagram']);
    expect(Number(await commitCount())).toBe(before + 1);
    const subject = await git(store.dataDir, 'log', '-1', '--format=%s');
    expect(subject).toBe('config: add type diagram');
    expect(await git(store.dataDir, 'log', '-1', '--format=%b')).toContain(
      'adopted verbatim from the seed taxonomy',
    );
    // Nothing left behind in the worktree — the store's `add -A` took it all.
    expect(await git(store.dataDir, 'status', '--porcelain')).toBe('');
  });

  it('is a no-op on a type the branch already has', async () => {
    const before = await git(store.dataDir, 'rev-parse', 'HEAD');
    const result = await store.addTypes(['feature']);
    expect(result).toMatchObject({ added: [], present: ['feature'], commit: null });
    expect(await git(store.dataDir, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('adopts every missing seed type in one commit', async () => {
    await backdateTaxonomy('diagram', 'research');
    const before = Number(await commitCount());

    const result = await store.adoptSeedTypes();
    expect(result.added.map((a) => a.name)).toEqual(['research', 'diagram']);
    // One commit, not one per type: this is a single taxonomy change.
    expect(Number(await commitCount())).toBe(before + 1);
    expect(await git(store.dataDir, 'log', '-1', '--format=%s')).toBe(
      'config: add types research, diagram',
    );

    // And it is idempotent, which is what makes it safe to run on any branch.
    const again = await store.adoptSeedTypes();
    expect(again).toMatchObject({ added: [], commit: null });
    expect(Number(await commitCount())).toBe(before + 1);
  });

  it('scaffolds a name the seed has never heard of', async () => {
    const result = await store.addTypes(['runbook']);
    expect(result.added[0]).toMatchObject({ name: 'runbook', source: 'scaffold' });
    expect(store.config.types.runbook?.actionable).toBe(true);
    const node = await store.createNode({ type: 'runbook', title: 'restart the thing' });
    expect(node.fm.status).toBe('todo');
  });

  it('never lets a block that fails validation reach the branch', async () => {
    // A branch whose config is already unacceptable to parseConfig: the
    // addition is fine, the file it would produce is not.
    await backdateTaxonomy('diagram');
    const file = join(store.dataDir, 'config.yml');
    const broken = (await readFile(file, 'utf8')).replace('contextWeight: 0.9', 'contextWeight: high');
    await writeFile(file, broken);
    await git(store.dataDir, 'add', '-A');
    await git(
      store.dataDir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '--quiet',
      '-m',
      'test: a config the validator rejects',
    );
    const head = await git(store.dataDir, 'rev-parse', 'HEAD');

    await expect(store.addTypes(['diagram'])).rejects.toThrow(/contextWeight must be a number/);
    // Not a byte written, not a commit made, and the config this process is
    // holding is the one it opened with.
    expect(await readFile(file, 'utf8')).toBe(broken);
    expect(await git(store.dataDir, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(store.dataDir, 'status', '--porcelain')).toBe('');
    expect(store.config.types.diagram).toBeUndefined();
  });

  it('refuses a name that is not usable as a type, before touching anything', async () => {
    const head = await git(store.dataDir, 'rev-parse', 'HEAD');
    await expect(store.addTypes(['Runbook'])).rejects.toThrow(/usable type name/);
    expect(await git(store.dataDir, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('rides the client seam like every other mutation', async () => {
    expect(CLIENT_OPS).toContain('addTypes');
    expect(CLIENT_OPS).toContain('adoptSeedTypes');
    await backdateTaxonomy('diagram');
    const client = new DirectClient(store);
    const result = await client.addTypes(['diagram']);
    expect(result.added.map((a) => a.name)).toEqual(['diagram']);
    expect((await client.info()).config.types.diagram).toBeDefined();
  });
});

describe('lastActivity', () => {
  const snapshotOf = async (): Promise<ReturnType<typeof toSnapshot>> =>
    toSnapshot(await store.load(true), await store.lastActivity());

  const activityOf = async (id: string): Promise<string | null> =>
    (await snapshotOf()).nodes.find((n) => n.fm.id === id)!.derived.lastActivity;

  it('dates every node from one pass over the branch', async () => {
    const a = await store.createNode({ type: 'doc', title: 'one' });
    const b = await store.createNode({ type: 'doc', title: 'two' });
    const snapshot = await snapshotOf();
    for (const id of [a.fm.id, b.fm.id]) {
      const at = snapshot.nodes.find((n) => n.fm.id === id)!.derived.lastActivity;
      expect(at).not.toBeNull();
      expect(Date.now() - Date.parse(at!)).toBeLessThan(60_000);
    }
  });

  it('agrees with a fresh pass after a write it stamped itself', async () => {
    // A mutation corrects the cached map in place rather than dropping it, so
    // this is the invariant that keeps the shortcut honest: the stamp and what
    // `git log` would say next must be the same answer.
    const node = await store.createNode({ type: 'feature', title: 'ticket', status: 'todo' });
    await store.setStatus(node.fm.id, 'active');
    const stamped = (await store.lastActivity()).get(node.fm.id);
    const fresh = (await store.lastActivity(true)).get(node.fm.id);
    expect(stamped).toBeDefined();
    expect(fresh).toBeDefined();
    expect(Math.abs(Date.parse(stamped!) - Date.parse(fresh!))).toBeLessThan(2000);
  });

  it("keeps a node's history across a rename, because the key is the ULID", async () => {
    const node = await store.createNode({ type: 'doc', title: 'original title' });
    const before = await activityOf(node.fm.id);
    expect(before).not.toBeNull();

    // A rename is what a slug change does to the file on disk. The ULID
    // prefix is what makes the commits before it still this node's.
    const renamed = node.file.replace(/-[^/]+\.md$/, '-a-completely-different-slug.md');
    await git(store.dataDir, 'mv', node.file, renamed);
    await git(
      store.dataDir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '--quiet',
      '-m',
      'rename',
    );
    await store.invalidate();

    const map = await store.lastActivity();
    // One key for this node, not two: the old path and the new one agree.
    expect([...map.keys()].filter((k) => k === node.fm.id)).toHaveLength(1);
    expect(await activityOf(node.fm.id)).not.toBeNull();
  });

  it('lifts a session close-out onto its parent ticket', async () => {
    const ticket = await store.createNode({ type: 'feature', title: 'ticket', status: 'todo' });
    const own = await activityOf(ticket.fm.id);
    const session = await store.createNode({
      type: 'session',
      title: 'session: ticket',
      status: 'closed',
      parent: ticket.fm.id,
      body: 'what changed',
    });
    const rolled = await activityOf(ticket.fm.id);
    expect(Date.parse(rolled!)).toBeGreaterThanOrEqual(Date.parse(own!));
    expect(rolled).toBe(await activityOf(session.fm.id));
  });

  it('stamps the date the commit actually carries, not the one on our clock', async () => {
    // Found in the live app: a write made with GIT_AUTHOR_DATE set stamped
    // "now", and the cache then disagreed with every later full pass — the one
    // failure a write-through cache must not have.
    const backdated = '2020-03-04T05:06:07+00:00';
    process.env.GIT_AUTHOR_DATE = backdated;
    try {
      const node = await store.createNode({ type: 'doc', title: 'written long ago' });
      // The instant, not the text: git normalizes `+00:00` to `Z` on the way
      // out, and what matters is that the stamp and a full pass agree.
      const stamped = (await store.lastActivity()).get(node.fm.id);
      const fresh = (await store.lastActivity(true)).get(node.fm.id);
      expect(Date.parse(stamped!)).toBe(Date.parse(backdated));
      expect(Date.parse(fresh!)).toBe(Date.parse(backdated));
    } finally {
      delete process.env.GIT_AUTHOR_DATE;
    }
  });

  it('caches until invalidate, then re-reads the branch', async () => {
    const node = await store.createNode({ type: 'doc', title: 'cached' });
    const first = await store.lastActivity();
    expect(await store.lastActivity()).toBe(first);
    await store.invalidate();
    const second = await store.lastActivity();
    expect(second).not.toBe(first);
    expect(second.get(node.fm.id)).toBeDefined();
  });

  it('answers empty rather than throwing when the log cannot be read', async () => {
    // Recency is a field ON the snapshot, not its truth. A data worktree that
    // went away under us must not turn `ork ls` into an error.
    await rm(store.dataDir, { recursive: true, force: true });
    await store.invalidate();
    expect([...(await store.lastActivity())]).toEqual([]);
  });
});
