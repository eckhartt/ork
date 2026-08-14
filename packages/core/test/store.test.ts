import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git, gitOk, parseNodeHistory } from '../src/git.js';
import { newUlid } from '../src/ids.js';
import { OrkStore } from '../src/store.js';
import {
  OrkAppAuthoredError,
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
    await store.setBody(dec.fm.id, 'Locked on spike evidence.');
    await store.setStatus(dec.fm.id, 'ruled');
    await expect(store.setBody(dec.fm.id, 'rewrite history')).rejects.toThrow(OrkFrozenError);
    await expect(store.setTitle(dec.fm.id, 'nope')).rejects.toThrow(OrkFrozenError);
    await expect(store.setStatus(dec.fm.id, 'deciding')).rejects.toThrow(OrkFrozenError);
    // The refusal names what the node actually is, not what decisions used to
    // be called, and still says what to do instead.
    const err = await store.setBody(dec.fm.id, 'x').catch((e: OrkError) => e);
    expect((err as OrkError).message).toMatch(/^decision \S+ is ruled and frozen/);
    expect((err as OrkError).message).toMatch(/supersede it with a new decision/);
    // The one legal edit on a frozen node, unchanged.
    expect((await store.setStatus(dec.fm.id, 'archived')).fm.status).toBe('archived');

    // Dropped is terminal too: a moot question is as settled as a ruled one,
    // and editing a dead question into a live one is the same forgery.
    const moot = await store.createNode({ type: 'decision', title: 'Ship on Tuesday?' });
    await store.setStatus(moot.fm.id, 'moot');
    await expect(store.setBody(moot.fm.id, 'actually')).rejects.toThrow(OrkFrozenError);

    // `living` is a done-category status, but doc is not a freezing type — a
    // current document stays editable forever, which is why the word exists.
    const glossary = await store.createNode({ type: 'doc', title: 'glossary' });
    await store.setStatus(glossary.fm.id, 'living');
    expect((await store.setBody(glossary.fm.id, 'a current definition')).body).toBe(
      'a current definition',
    );
    expect((await store.setTitle(glossary.fm.id, 'the glossary')).fm.title).toBe('the glossary');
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
    await expect(store.setBody(record.fm.id, 'rewrote the audit record')).rejects.toThrow(
      OrkAppAuthoredError,
    );
    await expect(store.setTitle(record.fm.id, 'never happened')).rejects.toThrow(OrkAppAuthoredError);
    await expect(store.retype(record.fm.id, 'doc')).rejects.toThrow(OrkAppAuthoredError);
    // Refused, not half-applied: the record on disk is the one the app wrote.
    // (Bodies come back from disk with the serializer's trailing newline.)
    expect((await store.load(true)).get(record.fm.id)?.body.trim()).toBe(summary);
  });

  it('refuses retype into the type, so a hand-written node cannot become one', async () => {
    const doc = await store.createNode({ type: 'doc', title: 'fake close-out', body: 'made up' });
    await expect(store.retype(doc.fm.id, 'session')).rejects.toThrow(OrkAppAuthoredError);
    expect((await store.load(true)).get(doc.fm.id)?.fm.type).toBe('doc');
  });

  it('carries the frozen code, so clients already treat it as permanent', async () => {
    const record = await sessionRecord();
    const err = await store.setBody(record.fm.id, 'nope').catch((e: OrkError) => e);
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
    // The Warboss's triage files these away; archiving must keep working.
    expect((await store.archive(record.fm.id)).fm.status).toBe('archived');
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
    await expect(store.setBody(receipt.fm.id, 'reissued')).rejects.toThrow(OrkAppAuthoredError);
    // Bindings are graph wiring, not the record's text — still allowed.
    expect((await store.setBindings(receipt.fm.id, { pr: 7 })).fm.bindings?.pr).toBe(7);

    const memo = await store.createNode({ type: 'memo', title: 'ordinary' });
    expect((await store.setBody(memo.fm.id, 'edited freely')).body).toBe('edited freely');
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
