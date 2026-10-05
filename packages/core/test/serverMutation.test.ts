import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyVersion } from '../src/body.js';
import { git, spawnGitDirectly, type GitInvocation, type GitResult, type GitSpawn } from '../src/git.js';
import { newUlid } from '../src/ids.js';
import {
  formatOperationMarker,
  parseOperationMarker,
  type OperationIdentity,
  type OperationMarker,
} from '../src/operationMarker.js';
import { OrkStore, type ServerMutationOutcome } from '../src/store.js';
import {
  OrkAppAuthoredError,
  OrkBodyConflictError,
  OrkClaimConflictError,
  OrkFrozenError,
  type OrkError,
  type OrkNode,
} from '../src/types.js';

/**
 * The additive server mutation seam (ticket `01M44WQE4P`, spec `01M44SZ5ZZ`
 * §1 and §6), on disposable real Git graphs.
 *
 * Every scenario reads the outcome off the branch itself — HEAD, parents,
 * the commit's message and the files it touched — rather than trusting the
 * value the store returned. Beside each server scenario sits the legacy
 * caller on the same fixture, to show the local path still behaves as it did.
 */

let repo: string;
let store: OrkStore;
const scratch: string[] = [];

/** What a test can make the next Git child do instead of the real thing. */
let intercept: ((inv: GitInvocation) => Promise<GitResult> | null) | null = null;
const spawn: GitSpawn = (inv) => intercept?.(inv) ?? spawnGitDirectly(inv);

beforeEach(async () => {
  intercept = null;
  repo = await mkdtemp(join(tmpdir(), 'ork-seam-'));
  scratch.push(repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  await OrkStore.init(repo);
  // Reopened through an interceptable spawner: the same seam the daemon uses
  // to supply its supervised runner, so faults land exactly at Git's door.
  store = await OrkStore.open(repo, { spawnGit: spawn });
});

afterEach(async () => {
  vi.restoreAllMocks();
  intercept = null;
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

function identity(overrides: Partial<OperationIdentity> = {}): OperationIdentity {
  return {
    operationId: randomUUID(),
    operation: 'create',
    actorId: 'actor-01HZXJ',
    generation: `gen-${randomBytes(32).toString('hex')}`,
    requestDigest: `sha256:${randomBytes(32).toString('hex')}`,
    ...overrides,
  };
}

const data = (...args: string[]) => git(store.dataDir, ...args);
const head = () => data('rev-parse', 'HEAD');
const commitCount = async () => Number(await data('rev-list', '--count', 'HEAD'));
const porcelain = () => data('status', '--porcelain', '--untracked-files=all');

/** The commit as Git has it: parents, full message, files it touched. */
async function commitAt(rev: string) {
  const [self, ...parents] = (await data('rev-list', '--parents', '-n1', rev)).split(' ');
  return {
    sha: self!,
    parents,
    message: await data('log', '-1', '--format=%B', rev),
    files: (await data('diff-tree', '--no-commit-id', '--name-only', '-r', rev)).split('\n').filter(Boolean),
  };
}

function committed<T>(outcome: ServerMutationOutcome<T>) {
  if (outcome.outcome !== 'committed') {
    throw new Error(`expected committed, got ${outcome.outcome}: ${'error' in outcome ? outcome.error.message : ''}`);
  }
  return outcome;
}

function refused<T>(outcome: ServerMutationOutcome<T>): OrkError {
  if (outcome.outcome !== 'precommit-failure') throw new Error(`expected precommit-failure, got ${outcome.outcome}`);
  return outcome.error;
}

async function nodeFilesFor(id: string): Promise<string[]> {
  return (await readdir(join(store.dataDir, 'nodes'))).filter((f) => f.startsWith(id));
}

describe('operation marker format', () => {
  const marker: OperationMarker = {
    version: 1,
    operationId: 'op_0123456789abcdef',
    operation: 'setBody',
    actorId: 'actor-1',
    generation: 'gen-abc',
    requestDigest: 'sha256:00ff',
    auditTime: '2026-10-05T01:02:03.004Z',
    parentRevision: 'a'.repeat(40),
    affectedIds: ['01M44WQE4PK15HTRF4CWX68G29'],
    reservedIds: [],
  };

  it('round-trips through a commit message', () => {
    const message = `node: body 01M44WQE4PK15HTRF4CWX68G29\n\n${formatOperationMarker(marker)}\n`;
    expect(parseOperationMarker(message)).toEqual(marker);
  });

  it('reports no marker rather than guessing at a partial, duplicated or extended one', () => {
    const block = formatOperationMarker(marker);
    expect(parseOperationMarker('node: body x')).toBeNull();
    expect(parseOperationMarker(`s\n\n${block.replace(/^Ork-Actor:.*\n/m, '')}`)).toBeNull();
    expect(parseOperationMarker(`s\n\n${block}\nOrk-Actor: someone-else`)).toBeNull();
    expect(parseOperationMarker(`s\n\n${block}\nOrk-Extra: 1`)).toBeNull();
    expect(parseOperationMarker(`s\n\n${block.replace('Ork-Marker: 1', 'Ork-Marker: 2')}`)).toBeNull();
  });
});

describe('create with a reserved node ID', () => {
  it('uses the reservation, and carries the whole marker in the one content commit', async () => {
    const before = await head();
    const count = await commitCount();
    const reserved = newUlid();
    const op = identity();

    const outcome = committed(
      await store.serverCreateNode(reserved, { type: 'feature', title: 'Reserved node', body: 'hello  \r\n' }, op),
    );

    expect(outcome.result.fm.id).toBe(reserved);
    expect(outcome.result.body).toBe('hello');
    expect(outcome.parentRevision).toBe(before);
    expect(outcome.revision).toBe(await head());
    // Exactly one commit, and it is the content commit: no marker-only commit after it.
    expect(await commitCount()).toBe(count + 1);
    const commit = await commitAt('HEAD');
    expect(commit.parents).toEqual([before]);
    expect(commit.files).toEqual([outcome.result.file]);
    expect(commit.message.split('\n')[0]).toBe(`node: create ${reserved} reserved-node`);
    const marker = parseOperationMarker(commit.message)!;
    expect(marker).toEqual(outcome.marker);
    expect(marker).toMatchObject({
      operationId: op.operationId,
      operation: 'create',
      actorId: op.actorId,
      generation: op.generation,
      requestDigest: op.requestDigest,
      parentRevision: before,
      affectedIds: [reserved],
      reservedIds: [reserved],
    });
    // No body text leaks into the message.
    expect(commit.message).not.toContain('hello');
    expect(await porcelain()).toBe('');
    expect(await store.readOperationMarker(outcome.revision)).toEqual({
      revision: outcome.revision,
      parents: [before],
      files: [outcome.result.file],
      marker,
    });
    expect((await store.getNode(reserved)).fm.title).toBe('Reserved node');
  });

  it('uses a reservation exactly once — a replay or a second operation cannot create it again', async () => {
    const reserved = newUlid();
    const op = identity();
    const input = { type: 'feature', title: 'Once' };
    committed(await store.serverCreateNode(reserved, input, op));
    const after = await head();

    for (const again of [op, identity()]) {
      const error = refused(await store.serverCreateNode(reserved, input, again));
      expect(error.code).toBe('ORK_OBJECT_CONFLICT');
    }
    expect(await head()).toBe(after);
    expect(await nodeFilesFor(reserved)).toHaveLength(1);
    expect(await porcelain()).toBe('');
  });

  it('counts archived nodes and unparseable node files as using the reservation', async () => {
    const archived = await store.createNode({ type: 'feature', title: 'put away' });
    await store.archive(archived.fm.id);
    const broken = newUlid();
    await writeFile(join(store.dataDir, 'nodes', `${broken}-broken.md`), '---\nnot: [valid\n');
    await data('add', '-A');
    await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'hand-written broken file');
    await store.invalidate();
    expect((await store.load(true)).problems.map((p) => p.file)).toContain(`nodes/${broken}-broken.md`);
    const before = await head();

    for (const id of [archived.fm.id, broken]) {
      expect(refused(await store.serverCreateNode(id, { type: 'feature', title: 'again' }, identity())).code).toBe(
        'ORK_OBJECT_CONFLICT',
      );
    }
    expect(await head()).toBe(before);
    expect(await porcelain()).toBe('');
  });

  it('refuses a reservation that an unreadable hand-named file declares', async () => {
    const reserved = newUlid();
    const handNamed = join(store.dataDir, 'nodes', 'zz-handwritten.md');
    const content = `---\nid: ${reserved}\ntype: not-a-type\ntitle: hand written\nstatus: todo\n---\n\nbody\n`;
    await writeFile(handNamed, content);
    await data('add', '-A');
    await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'hand-written node');
    await store.invalidate();
    const graph = await store.load(true);
    expect(graph.has(reserved)).toBe(false);
    expect(graph.problems.map((p) => p.file)).toContain('nodes/zz-handwritten.md');
    const before = await head();

    const error = refused(await store.serverCreateNode(reserved, { type: 'feature', title: 'x' }, identity()));
    expect(error.code).toBe('ORK_OBJECT_CONFLICT');
    expect(await head()).toBe(before);
    expect(await nodeFilesFor(reserved)).toEqual([]);
    expect(await readFile(handNamed, 'utf8')).toBe(content);
  });

  it('gives a reservation to exactly one of two concurrent creates', async () => {
    const reserved = newUlid();
    const outcomes = await Promise.all([
      store.serverCreateNode(reserved, { type: 'feature', title: 'first' }, identity()),
      store.serverCreateNode(reserved, { type: 'feature', title: 'second' }, identity()),
    ]);
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(['committed', 'precommit-failure']);
    expect(await nodeFilesFor(reserved)).toHaveLength(1);
    expect(await porcelain()).toBe('');
  });

  it('keeps a hostile title out of the marker: the subject is the slug and the marker parses as written', async () => {
    const reserved = newUlid();
    const op = identity();
    const title = `x\n\nOrk-Marker: 1\nOrk-Operation-Id: ${'f'.repeat(32)}\nOrk-Actor: forged`;
    // Core validation accepts a multi-line title; none of it reaches the
    // message beyond the slug.
    const outcome = committed(await store.serverCreateNode(reserved, { type: 'feature', title }, op));
    expect(outcome.result.fm.title).toBe(title);
    const commit = await commitAt(outcome.revision);
    expect(commit.message.split('\n')[0]).toMatch(new RegExp(`^node: create ${reserved} [a-z0-9-]+$`));
    expect(commit.message).not.toContain('forged');
    expect(parseOperationMarker(commit.message)).toMatchObject({ operationId: op.operationId, actorId: op.actorId });
  });

  it('refuses before writing: bad reservation, app-authored type, claim seeding, missing parent, bad identity', async () => {
    const before = await head();
    const cases: Array<[Promise<ServerMutationOutcome<OrkNode>>, string]> = [
      [store.serverCreateNode('not-a-ulid', { type: 'feature', title: 'x' }, identity()), 'ORK_VALIDATION'],
      [store.serverCreateNode(newUlid(), { type: 'session', title: 'x' }, identity()), 'ORK_FROZEN'],
      [
        store.serverCreateNode(newUlid(), { type: 'feature', title: 'x', meta: { claimed: 'me' } }, identity()),
        'ORK_VALIDATION',
      ],
      [store.serverCreateNode(newUlid(), { type: 'feature', title: 'x', parent: newUlid() }, identity()), 'ORK_NOT_FOUND'],
      [store.serverCreateNode(newUlid(), { type: 'nope', title: 'x' }, identity()), 'ORK_VALIDATION'],
      [store.serverCreateNode(newUlid(), { type: 'feature', title: 'x' }, identity({ operationId: 'short' })), 'ORK_VALIDATION'],
      [
        store.serverCreateNode(newUlid(), { type: 'feature', title: 'x' }, identity({ actorId: 'a\nOrk-Actor: b' })),
        'ORK_VALIDATION',
      ],
      [
        store.serverCreateNode(newUlid(), { type: 'feature', title: 'x' }, { ...identity(), expectRevision: 'b'.repeat(40) }),
        'ORK_OBJECT_CONFLICT',
      ],
    ];
    for (const [pending, code] of cases) {
      const outcome = await pending;
      expect(refused(outcome).code).toBe(code);
      expect(outcome).toMatchObject({ revision: before });
    }
    expect(await head()).toBe(before);
    expect(await porcelain()).toBe('');
  });

  it('accepts a matching expected revision', async () => {
    const before = await head();
    const outcome = committed(
      await store.serverCreateNode(newUlid(), { type: 'feature', title: 'x' }, { ...identity(), expectRevision: before }),
    );
    expect(outcome.parentRevision).toBe(before);
  });
});

describe('conditional body replacement', () => {
  async function doc(body = 'first'): Promise<OrkNode> {
    return store.createNode({ type: 'doc', title: 'notes', body });
  }

  it('commits the new body with its marker', async () => {
    const node = await doc();
    const before = await head();
    const op = identity({ operation: 'setBody' });
    const outcome = committed(await store.serverSetBody(node.fm.id, 'second', bodyVersion('first'), op));

    expect(bodyVersion(outcome.result.body)).toBe(bodyVersion('second'));
    const commit = await commitAt('HEAD');
    expect(commit.parents).toEqual([before]);
    expect(commit.files).toEqual([node.file]);
    expect(commit.message.split('\n')[0]).toBe(`node: body ${node.fm.id}`);
    expect(parseOperationMarker(commit.message)).toMatchObject({
      operationId: op.operationId,
      operation: 'setBody',
      affectedIds: [node.fm.id],
      reservedIds: [],
      parentRevision: before,
    });
  });

  it('answers a canonical no-op with the unchanged revision and no commit', async () => {
    const node = await doc('same text');
    const before = await head();
    const count = await commitCount();
    const outcome = await store.serverSetBody(node.fm.id, 'same text  \r\n\n', bodyVersion('same text'), identity());
    expect(outcome).toMatchObject({ outcome: 'noop', changed: false, revision: before });
    expect(await commitCount()).toBe(count);
    expect(await porcelain()).toBe('');
  });

  it('decides the no-op canonically, not by the file bytes', async () => {
    const node = await doc('same text');
    // A committed, hand-formatted file holding the same node and body.
    const path = join(store.dataDir, node.file);
    const handFormatted = (await readFile(path, 'utf8')).replace(/^title: notes$/m, 'title: "notes"') + '\n\n';
    await writeFile(path, handFormatted);
    await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-am', 'hand format');
    await store.invalidate();
    const before = await head();

    const outcome = await store.serverSetBody(node.fm.id, 'same text', bodyVersion('same text'), identity());
    expect(outcome).toMatchObject({ outcome: 'noop', revision: before });
    expect(await head()).toBe(before);
    expect(await readFile(path, 'utf8')).toBe(handFormatted);
  });

  it('keeps the body-version rules: stale and missing versions refuse, a claim between does not', async () => {
    const node = await doc();
    const before = await head();

    const stale = refused(await store.serverSetBody(node.fm.id, 'x', bodyVersion('older'), identity()));
    expect(stale).toBeInstanceOf(OrkBodyConflictError);
    expect((stale as OrkBodyConflictError).details).toMatchObject({ body: 'first', bodyVersion: bodyVersion('first') });
    expect(refused(await store.serverSetBody(node.fm.id, 'x', '', identity())).code).toBe('ORK_PRECONDITION_REQUIRED');
    expect(await head()).toBe(before);

    // A legacy claim moves metadata, not the body: the version still holds,
    // and the server write carries the claim through untouched.
    const hold = await store.acquireClaim(node.fm.id, 'worker');
    const outcome = committed(await store.serverSetBody(node.fm.id, 'after claim', bodyVersion('first'), identity()));
    expect(outcome.result.fm.meta).toMatchObject({ claimed: 'worker', claimToken: hold.token });
  });

  it('keeps frozen and app-authored records closed', async () => {
    const decision = await store.createNode({ type: 'decision', title: 'd', body: 'q' });
    await store.setStatus(decision.fm.id, 'ruled');
    const session = await store.createNode({ type: 'session', title: 's', body: 'record', parent: decision.fm.id });
    const before = await head();

    const frozen = refused(await store.serverSetBody(decision.fm.id, 'rewrite', bodyVersion('q'), identity()));
    expect(frozen).toBeInstanceOf(OrkFrozenError);
    const authored = refused(await store.serverSetBody(session.fm.id, 'rewrite', bodyVersion('record'), identity()));
    expect(authored).toBeInstanceOf(OrkAppAuthoredError);
    expect(await head()).toBe(before);
  });
});

describe('unknown dirt', () => {
  /** Run one server write against a tree somebody else dirtied; return what it said. */
  async function againstDirt(dirty: () => Promise<void>): Promise<{ error: OrkError; status: string }> {
    const node = await store.createNode({ type: 'doc', title: 'notes', body: 'first' });
    await dirty();
    const status = await porcelain();
    const before = await head();
    const reserved = newUlid();

    const create = refused(await store.serverCreateNode(reserved, { type: 'feature', title: 'x' }, identity()));
    const body = refused(await store.serverSetBody(node.fm.id, 'second', bodyVersion('first'), identity()));
    // A no-op is refused as well: a clean state is part of the outcome.
    const noop = refused(await store.serverSetBody(node.fm.id, 'first', bodyVersion('first'), identity()));

    for (const error of [create, body, noop]) expect(error.code).toBe('ORK_RECOVERY_REQUIRED');
    expect(await head()).toBe(before);
    expect(await porcelain()).toBe(status);
    expect(await nodeFilesFor(reserved)).toEqual([]);
    return { error: create, status };
  }

  it('refuses an untracked file and preserves it', async () => {
    const stray = join(store.dataDir, 'nodes', 'hand-written.md');
    const { error } = await againstDirt(() => writeFile(stray, 'mine\n'));
    expect(error.message).toContain('nodes/hand-written.md');
    expect(await readFile(stray, 'utf8')).toBe('mine\n');
  });

  it('refuses a hand edit to a tracked file and preserves it', async () => {
    let edited = '';
    await againstDirt(async () => {
      const config = join(store.dataDir, 'config.yml');
      edited = (await readFile(config, 'utf8')) + '# hand edit\n';
      await writeFile(config, edited);
    });
    expect(await readFile(join(store.dataDir, 'config.yml'), 'utf8')).toBe(edited);
  });

  it('refuses staged index state and leaves the index as it was', async () => {
    const { status } = await againstDirt(async () => {
      await writeFile(join(store.dataDir, 'prompts', 'staged.md'), 'staged\n');
      await data('add', 'prompts/staged.md');
    });
    expect(status).toContain('A  prompts/staged.md');
    expect(await data('diff', '--cached', '--name-only')).toBe('prompts/staged.md');
  });

  it("refuses even the store's own atomic-write residue, which the legacy path sweeps", async () => {
    const residue = join(store.dataDir, 'nodes', `x.md.tmp-123-deadbeef`);
    await againstDirt(() => writeFile(residue, 'half'));
    expect(existsSync(residue)).toBe(true);
  });

  it('refuses a hidden assume-unchanged edit', async () => {
    await againstDirt(async () => {
      await data('update-index', '--assume-unchanged', 'manifest.json');
    });
  });

  describe('ignored files, which the loader reads but plain status does not show', () => {
    /** A valid node written into nodes/ under a name some ignore rule matches. */
    async function ghost(): Promise<{ id: string; path: string; content: string }> {
      const id = newUlid();
      const path = join(store.dataDir, 'nodes', `${id}-ghost.md`);
      const content = `---\nid: ${id}\ntype: feature\ntitle: ghost\nstatus: todo\n---\n\nnot on the branch\n`;
      await writeFile(path, content);
      return { id, path, content };
    }

    async function refusesGhostReferences(): Promise<void> {
      const { id, path, content } = await ghost();
      await store.invalidate();
      // The premise: plain status is clean, yet the loader sees the ghost.
      expect(await porcelain()).toBe('');
      expect((await store.load(true)).has(id)).toBe(true);
      const before = await head();

      const parent = await store.serverCreateNode(newUlid(), { type: 'feature', title: 'child', parent: id }, identity());
      const edge = await store.serverCreateNode(
        newUlid(),
        { type: 'feature', title: 'blocked', edges: [{ type: 'blocks', to: id }] },
        identity(),
      );
      for (const outcome of [parent, edge]) {
        const error = refused(outcome);
        expect(error.code).toBe('ORK_RECOVERY_REQUIRED');
        expect(error.message).toContain(`nodes/${id}-ghost.md`);
      }
      expect(await head()).toBe(before);
      expect(await readFile(path, 'utf8')).toBe(content);
    }

    it('refuses one matched by the shared info/exclude', async () => {
      const exclude = join(await git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'info', 'exclude');
      await writeFile(exclude, `${await readFile(exclude, 'utf8').catch(() => '')}\nnodes/*-ghost.md\n`);
      await refusesGhostReferences();
    });

    it('refuses one matched by a committed data-branch .gitignore', async () => {
      await writeFile(join(store.dataDir, '.gitignore'), 'nodes/*-ghost.md\n');
      await data('add', '.gitignore');
      await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'ignore ghosts');
      await refusesGhostReferences();
    });

    it('refuses one matched by core.excludesFile', async () => {
      const excludes = join(repo, '..', `${repo.split('/').pop()}-excludes`);
      scratch.push(excludes);
      await writeFile(excludes, 'nodes/*-ghost.md\n');
      await git(repo, 'config', 'core.excludesFile', excludes);
      await refusesGhostReferences();
    });
  });

  it('never commits dirt that appears after the check — the index must hold only its own file', async () => {
    const before = await head();
    const reserved = newUlid();
    const stray = join(store.dataDir, 'nodes', 'late-arrival.md');
    // Somebody writes a file between the dirt check and staging, and the
    // staging step is made as greedy as the legacy `add -A`.
    intercept = (inv) => {
      if (inv.args[0] !== 'add') return null;
      return writeFile(stray, 'late\n').then(() => spawnGitDirectly({ ...inv, args: ['add', '-A'] }));
    };

    const error = refused(await store.serverCreateNode(reserved, { type: 'feature', title: 'x' }, identity()));
    expect(error.code).toBe('ORK_RECOVERY_REQUIRED');
    expect(await head()).toBe(before);
    expect(await nodeFilesFor(reserved)).toEqual([]);
    // Its own write is put back; the late arrival is somebody else's, preserved.
    expect(await readFile(stray, 'utf8')).toBe('late\n');
    expect(await data('diff', '--cached', '--name-only')).toBe('nodes/late-arrival.md');
  });

  it('refuses a detached head', async () => {
    const node = await store.createNode({ type: 'doc', title: 'notes', body: 'first' });
    await data('checkout', '--quiet', '--detach');
    const before = await head();
    expect(refused(await store.serverSetBody(node.fm.id, 'x', bodyVersion('first'), identity())).code).toBe(
      'ORK_RECOVERY_REQUIRED',
    );
    expect(await head()).toBe(before);
  });

  it('legacy callers keep their existing add -A behaviour on the same fixture', async () => {
    // The known legacy attribution issue (`01kzsbqqbvnj`) is deliberately
    // left as it is: a legacy write still sweeps a hand edit into its commit.
    const stray = join(store.dataDir, 'nodes', 'hand-written.md');
    await writeFile(stray, 'mine\n');
    const made = await store.createNode({ type: 'feature', title: 'legacy' });
    const commit = await commitAt('HEAD');
    expect(commit.files.sort()).toEqual([made.file, 'nodes/hand-written.md'].sort());
    expect(parseOperationMarker(commit.message)).toBeNull();
  });
});

describe('failures before and after the actual commit', () => {
  const isCommit = (inv: GitInvocation) => inv.args.includes('commit');

  it('a commit that never happened is a precommit failure, and the tree is put back', async () => {
    const node = await store.createNode({ type: 'doc', title: 'notes', body: 'first' });
    const before = await head();
    const reserved = newUlid();
    intercept = (inv) => (isCommit(inv) ? Promise.resolve({ stdout: '', stderr: 'disk full', code: 1 }) : null);

    const create = refused(await store.serverCreateNode(reserved, { type: 'feature', title: 'x' }, identity()));
    const body = refused(await store.serverSetBody(node.fm.id, 'second', bodyVersion('first'), identity()));
    expect(create.message).toContain('disk full');
    expect(body.code).toBe('ORK_COMMIT_FAILED');
    expect(await head()).toBe(before);
    expect(await porcelain()).toBe('');
    expect(await nodeFilesFor(reserved)).toEqual([]);
    expect((await store.getNode(node.fm.id)).body).toBe('first');

    // The reservation was never used, so the identical retry can still use it.
    intercept = null;
    committed(await store.serverCreateNode(reserved, { type: 'feature', title: 'x' }, identity()));
  });

  it('a commit that landed but answered with an error is reported committed, never rolled back', async () => {
    const before = await head();
    const reserved = newUlid();
    intercept = (inv) =>
      isCommit(inv)
        ? spawnGitDirectly(inv).then(() => ({ stdout: '', stderr: 'killed', code: null }))
        : null;

    const outcome = committed(await store.serverCreateNode(reserved, { type: 'feature', title: 'x' }, identity()));
    expect(outcome.warnings.join(' ')).toContain('killed');
    expect(outcome.parentRevision).toBe(before);
    expect(await head()).toBe(outcome.revision);
    expect(await porcelain()).toBe('');
    expect(await nodeFilesFor(reserved)).toHaveLength(1);
  });

  it('a commit whose result cannot be read back is uncertain, with every file preserved', async () => {
    const before = await head();
    const reserved = newUlid();
    let landed = false;
    intercept = (inv) => {
      if (isCommit(inv)) {
        return spawnGitDirectly(inv).then(() => {
          landed = true;
          return { stdout: '', stderr: 'connection reset', code: null };
        });
      }
      return landed ? Promise.resolve({ stdout: '', stderr: 'runner gone', code: null }) : null;
    };

    const outcome = await store.serverCreateNode(reserved, { type: 'feature', title: 'x' }, identity());
    expect(outcome.outcome).toBe('uncertain');
    expect(outcome).toMatchObject({ parentRevision: before, observedRevision: null });

    intercept = null;
    // Nothing was undone: the commit is on the branch and the tree is clean,
    // so a reconciler finds the marker — and the reservation stays used.
    const now = await commitAt('HEAD');
    expect(now.parents).toEqual([before]);
    expect(parseOperationMarker(now.message)?.reservedIds).toEqual([reserved]);
    expect(await porcelain()).toBe('');
    expect(refused(await store.serverCreateNode(reserved, { type: 'feature', title: 'x' }, identity())).code).toBe(
      'ORK_OBJECT_CONFLICT',
    );
  });

  it('a commit carrying this marker but other content is uncertain, not reported as the planned result', async () => {
    const node = await store.createNode({ type: 'doc', title: 'notes', body: 'first' });
    const before = await head();
    const path = join(store.dataDir, node.file);
    // A writer rewrites the file between the store's write and its staging.
    intercept = (inv) => {
      if (inv.args[0] !== 'add') return null;
      return readFile(path, 'utf8')
        .then((planned) => writeFile(path, planned.replace('planned second', 'FOREIGN TEXT')))
        .then(() => spawnGitDirectly(inv));
    };

    const outcome = await store.serverSetBody(node.fm.id, 'planned second', bodyVersion('first'), identity());
    expect(outcome.outcome).toBe('uncertain');
    intercept = null;
    // Nothing undone: the commit is there, with the foreign bytes and the marker.
    const now = await commitAt('HEAD');
    expect(now.parents).toEqual([before]);
    expect(parseOperationMarker(now.message)?.affectedIds).toEqual([node.fm.id]);
    expect(await data('show', `HEAD:${node.file}`)).toContain('FOREIGN TEXT');
    expect((outcome as { observedRevision: string }).observedRevision).toBe(now.sha);
    expect(await porcelain()).toBe('');
  });

  it('a head that moved without this operation’s marker is uncertain, not adopted', async () => {
    const before = await head();
    intercept = (inv) =>
      isCommit(inv)
        ? spawnGitDirectly({ ...inv, args: [...inv.args.filter((a) => a !== '-m').slice(0, -2), '-m', 'foreign'] }).then(
            () => ({ stdout: '', stderr: 'failed', code: 1 }),
          )
        : null;

    const outcome = await store.serverCreateNode(newUlid(), { type: 'feature', title: 'x' }, identity());
    expect(outcome.outcome).toBe('uncertain');
    expect(outcome).toMatchObject({ parentRevision: before });
    expect((outcome as { observedRevision: string }).observedRevision).toBe(await head());
    expect(await head()).not.toBe(before);
  });

  it('a post-commit cache failure neither rolls back nor launders into the next commit', async () => {
    const node = await store.createNode({ type: 'doc', title: 'notes', body: 'first' });
    await store.lastActivity(); // a warm cache, so the post-commit stamp runs
    vi.spyOn(store as unknown as { stampActivity: () => Promise<void> }, 'stampActivity').mockRejectedValue(
      new Error('cache exploded'),
    );

    const first = committed(await store.serverSetBody(node.fm.id, 'second', bodyVersion('first'), identity()));
    expect(first.warnings.join(' ')).toContain('cache exploded');
    expect(await head()).toBe(first.revision);
    expect(await porcelain()).toBe('');
    expect((await store.getNode(node.fm.id)).body).toBe('second');

    vi.restoreAllMocks();
    const next = committed(await store.serverCreateNode(newUlid(), { type: 'feature', title: 'next' }, identity()));
    expect((await commitAt(next.revision)).files).toEqual([next.result.file]);
    expect((await commitAt(first.revision)).files).toEqual([node.file]);
  });
});

describe('legacy and server callers side by side', () => {
  it('legacy operations keep their throwing contract, random IDs and unmarked commits', async () => {
    const made = await store.createNode({ type: 'doc', title: 'legacy', body: 'one' });
    expect(parseOperationMarker((await commitAt('HEAD')).message)).toBeNull();
    await expect(store.setBody(made.fm.id, 'x', bodyVersion('stale'))).rejects.toBeInstanceOf(OrkBodyConflictError);
    await expect(store.setBody(made.fm.id, 'x', '')).rejects.toMatchObject({ code: 'ORK_PRECONDITION_REQUIRED' });
    await store.acquireClaim(made.fm.id, 'a');
    await expect(store.acquireClaim(made.fm.id, 'a')).rejects.toBeInstanceOf(OrkClaimConflictError);
    await expect(store.createNode({ type: 'feature', title: 'x', meta: { claimed: 'me' } })).rejects.toMatchObject({
      code: 'ORK_VALIDATION',
    });
    // Legacy create still mints its own ID and still authors session records.
    const session = await store.createNode({ type: 'session', title: 's', parent: made.fm.id });
    expect(session.fm.status).toBe('closed');
    await expect(store.setBody(session.fm.id, 'x', bodyVersion(''))).rejects.toBeInstanceOf(OrkAppAuthoredError);
    // A legacy no-op body save is still a silent success with no commit.
    const count = await commitCount();
    await store.setBody(made.fm.id, 'one', bodyVersion('one'));
    expect(await commitCount()).toBe(count);
  });

  it('serializes legacy and server writes through the one queue into a linear history', async () => {
    const made = await store.createNode({ type: 'doc', title: 'shared', body: 'one' });
    const before = await head();
    const [legacy, server] = await Promise.all([
      store.setStatus(made.fm.id, 'living'),
      store.serverSetBody(made.fm.id, 'two', bodyVersion('one'), identity()),
    ]);
    const outcome = committed(server);
    expect(legacy.fm.status).toBe('living');
    expect(outcome.result.fm.status).toBe('living');
    expect(outcome.parentRevision).not.toBe(before);
    expect((await commitAt(outcome.parentRevision)).parents).toEqual([before]);
    expect(await porcelain()).toBe('');
  });
});
