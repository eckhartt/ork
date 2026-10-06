import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bodyVersion } from '../src/body.js';
import { git } from '../src/git.js';
import { newUlid } from '../src/ids.js';
import { parseOperationMarker, type OperationIdentity } from '../src/operationMarker.js';
import { ABSENT_OBJECT_VERSION } from '../src/remote/canonical.js';
import {
  archivedVersion,
  bindingKeyVersion,
  edgeMembershipVersion,
  frontmatterVersion,
  metaKeyVersion,
  nodeVersions,
  parentVersion,
  statusTypeVersion,
  titleVersion,
} from '../src/remote/versions.js';
import { OrkStore, type ServerMutationOutcome } from '../src/store.js';
import { OrkObjectConflictError, type StructuralEdit } from '../src/structural.js';
import type { OrkError, OrkNode } from '../src/types.js';

/**
 * The structural edit seam `serverEditNode` (ticket `01M44WR5F2`, spec
 * `01M44SZ5ZZ` §5): each edit compares exactly the semantic object it
 * replaces, then is held to every rule the local edit is. Outcomes are read
 * off the branch itself — HEAD, the marker, the one file touched.
 */

let repo: string;
let store: OrkStore;
const scratch: string[] = [];

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ork-structural-'));
  scratch.push(repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  await OrkStore.init(repo);
  store = await OrkStore.open(repo);
});

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

function identity(operation: string): OperationIdentity {
  return {
    operationId: randomUUID(),
    operation,
    actorId: 'actor-01HZXJ',
    generation: `gen-${randomBytes(32).toString('hex')}`,
    requestDigest: `sha256:${randomBytes(32).toString('hex')}`,
  };
}

const data = (...args: string[]) => git(store.dataDir, ...args);
const head = () => data('rev-parse', 'HEAD');
const commitCount = async () => Number(await data('rev-list', '--count', 'HEAD'));
const porcelain = () => data('status', '--porcelain', '--untracked-files=all');

const edit = (e: StructuralEdit) => store.serverEditNode(e, identity(e.operation));

function committed(outcome: ServerMutationOutcome<OrkNode>) {
  if (outcome.outcome !== 'committed') {
    throw new Error(`expected committed, got ${outcome.outcome}: ${'error' in outcome ? outcome.error.message : ''}`);
  }
  return outcome;
}

function refused(outcome: ServerMutationOutcome<OrkNode>): OrkError {
  if (outcome.outcome !== 'precommit-failure') throw new Error(`expected precommit-failure, got ${outcome.outcome}`);
  return outcome.error;
}

async function current(id: string): Promise<OrkNode> {
  return (await store.load(true)).get(id)!;
}

/** A refusal leaves the branch, the commit count and the tree exactly as they were. */
async function expectUntouched(before: { head: string; count: number }, run: () => Promise<OrkError>): Promise<OrkError> {
  const err = await run();
  expect(await head()).toBe(before.head);
  expect(await commitCount()).toBe(before.count);
  expect(await porcelain()).toBe('');
  return err;
}

const at = async () => ({ head: await head(), count: await commitCount() });

describe('serverEditNode: one marked commit per edit', () => {
  it('commits each edit as exactly one marked commit touching only the node file, body version untouched', async () => {
    const parent = await store.createNode({ type: 'group', title: 'g' });
    const target = await store.createNode({ type: 'feature', title: 't' });
    const node = await store.createNode({ type: 'feature', title: 'n', body: 'the body' });
    const id = node.fm.id;
    const body = bodyVersion('the body');

    const steps: Array<(fm: OrkNode['fm']) => StructuralEdit> = [
      (fm) => ({ operation: 'setTitle', nodeId: id, title: 'renamed', expectVersion: titleVersion(fm) }),
      (fm) => ({ operation: 'setStatus', nodeId: id, status: 'active', expectVersion: statusTypeVersion(fm) }),
      (fm) => ({ operation: 'setParent', nodeId: id, parent: parent.fm.id, expectVersion: parentVersion(fm) }),
      (fm) => ({ operation: 'addEdge', nodeId: id, edgeType: 'blocks', to: target.fm.id, expectVersion: edgeMembershipVersion(fm, 'blocks', target.fm.id) }),
      (fm) => ({ operation: 'setMeta', nodeId: id, patch: { ticket: 'build', n: 2 }, expectVersions: { ticket: metaKeyVersion(fm, 'ticket'), n: metaKeyVersion(fm, 'n') } }),
      (fm) => ({ operation: 'setBindings', nodeId: id, patch: { branch: 'feat/x', pr: 7 }, expectVersions: { branch: bindingKeyVersion(fm, 'branch'), pr: bindingKeyVersion(fm, 'pr') } }),
      (fm) => ({ operation: 'archive', nodeId: id, expectVersion: archivedVersion(fm) }),
      (fm) => ({ operation: 'restore', nodeId: id, expectVersion: archivedVersion(fm) }),
      (fm) => ({ operation: 'removeEdge', nodeId: id, edgeType: 'blocks', to: target.fm.id, expectVersion: edgeMembershipVersion(fm, 'blocks', target.fm.id) }),
      (fm) => ({ operation: 'retype', nodeId: id, type: 'bug', expectVersion: statusTypeVersion(fm), expectFrontmatterVersion: frontmatterVersion(fm) }),
      (fm) => ({ operation: 'setParent', nodeId: id, parent: null, expectVersion: parentVersion(fm) }),
    ];
    const subjects: string[] = [];
    for (const step of steps) {
      const before = await head();
      const e = step((await current(id)).fm);
      const out = committed(await edit(e));
      expect(out.parentRevision).toBe(before);
      expect(await commitCount()).toBe(Number(await data('rev-list', '--count', before)) + 1);
      const marker = parseOperationMarker(await data('log', '-1', '--format=%B', out.revision))!;
      expect(marker).toMatchObject({ operation: e.operation, parentRevision: before, affectedIds: [id], reservedIds: [] });
      const files = (await data('diff-tree', '--no-commit-id', '--name-only', '-r', out.revision)).split('\n').filter(Boolean);
      expect(files).toEqual([node.file]);
      expect(bodyVersion(out.result.body)).toBe(body);
      expect(bodyVersion((await current(id)).body)).toBe(body);
      subjects.push(await data('log', '-1', '--format=%s', out.revision));
      expect(await porcelain()).toBe('');
    }
    expect(subjects).toEqual([
      `node: retitle ${id}`,
      `node: status ${id} → active`,
      `node: reparent ${id} → ${parent.fm.id}`,
      `node: edge ${id} -blocks→ ${target.fm.id}`,
      `node: meta ${id}`,
      `node: bind ${id} (branch,pr)`,
      `node: archive ${id} (status active)`,
      `node: restore ${id} (status active)`,
      `node: unedge ${id} -blocks→ ${target.fm.id}`,
      `node: retype ${id} → bug`,
      `node: reparent ${id} → root`,
    ]);
    const final = (await current(id)).fm;
    expect(final).toMatchObject({ title: 'renamed', type: 'bug', status: 'active', meta: { ticket: 'build', n: 2 }, bindings: { branch: 'feat/x', pr: 7 } });
    expect(final.parent).toBeUndefined();
    expect(final.archived).toBeUndefined();
    expect(final.edges ?? []).toEqual([]);
  });

  it('answers an edit that leaves the node as it is with a no-op: no commit, the unchanged revision', async () => {
    const other = await store.createNode({ type: 'feature', title: 'o' });
    const node = await store.createNode({ type: 'feature', title: 'same', meta: { k: 'v' }, edges: [{ type: 'relates', to: other.fm.id }] });
    const fm = node.fm;
    const before = await at();
    const noops: StructuralEdit[] = [
      { operation: 'setTitle', nodeId: fm.id, title: 'same', expectVersion: titleVersion(fm) },
      { operation: 'setStatus', nodeId: fm.id, status: 'todo', expectVersion: statusTypeVersion(fm) },
      { operation: 'setParent', nodeId: fm.id, parent: null, expectVersion: parentVersion(fm) },
      { operation: 'retype', nodeId: fm.id, type: 'feature', expectVersion: statusTypeVersion(fm), expectFrontmatterVersion: frontmatterVersion(fm) },
      // The tuple already holds what was asked: the present version names it, nothing is added twice.
      { operation: 'addEdge', nodeId: fm.id, edgeType: 'relates', to: other.fm.id, expectVersion: edgeMembershipVersion(fm, 'relates', other.fm.id) },
      { operation: 'removeEdge', nodeId: fm.id, edgeType: 'blocks', to: other.fm.id, expectVersion: ABSENT_OBJECT_VERSION },
      { operation: 'setMeta', nodeId: fm.id, patch: { k: 'v' }, expectVersions: { k: metaKeyVersion(fm, 'k') } },
      { operation: 'setMeta', nodeId: fm.id, patch: { gone: null }, expectVersions: { gone: ABSENT_OBJECT_VERSION } },
      { operation: 'restore', nodeId: fm.id, expectVersion: archivedVersion(fm) },
    ];
    for (const e of noops) {
      const out = await edit(e);
      expect(out.outcome, e.operation).toBe('noop');
      expect(out.outcome === 'noop' && out.revision).toBe(before.head);
    }
    expect(await at()).toEqual(before);
    expect(await porcelain()).toBe('');
  });

  it('deleting an absent key from a node with no metadata or bindings is a no-op; deleting the last key leaves no empty record', async () => {
    const bare = await store.createNode({ type: 'feature', title: 'bare' });
    const before = await at();
    for (const e of [
      { operation: 'setMeta', nodeId: bare.fm.id, patch: { gone: null }, expectVersions: { gone: ABSENT_OBJECT_VERSION } },
      { operation: 'setBindings', nodeId: bare.fm.id, patch: { pr: null }, expectVersions: { pr: ABSENT_OBJECT_VERSION } },
    ] satisfies StructuralEdit[]) {
      expect((await edit(e)).outcome, e.operation).toBe('noop');
    }
    expect(await at()).toEqual(before);
    const one = await store.createNode({ type: 'feature', title: 'one', meta: { only: 1 }, bindings: { pr: 9 } });
    committed(await edit({ operation: 'setMeta', nodeId: one.fm.id, patch: { only: null }, expectVersions: { only: metaKeyVersion(one.fm, 'only') } }));
    committed(await edit({ operation: 'setBindings', nodeId: one.fm.id, patch: { pr: null }, expectVersions: { pr: bindingKeyVersion(one.fm, 'pr') } }));
    const fm = (await current(one.fm.id)).fm;
    expect([fm.meta, fm.bindings]).toEqual([undefined, undefined]);
  });
});

describe('serverEditNode: the compared object, and only it', () => {
  it('refuses a same-field edit from a moved base with ORK_OBJECT_CONFLICT naming the slot and its current version', async () => {
    const node = await store.createNode({ type: 'feature', title: 'base' });
    const base = node.fm;
    committed(await edit({ operation: 'setTitle', nodeId: base.id, title: 'first', expectVersion: titleVersion(base) }));
    const before = await at();
    const err = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'setTitle', nodeId: base.id, title: 'second', expectVersion: titleVersion(base) })),
    );
    expect(err).toBeInstanceOf(OrkObjectConflictError);
    expect(err.code).toBe('ORK_OBJECT_CONFLICT');
    const now = (await current(base.id)).fm;
    expect((err as OrkObjectConflictError).details).toEqual({
      nodeId: base.id,
      conflicts: [{ field: 'title', expectVersion: titleVersion(base), currentVersion: titleVersion(now) }],
    });
    expect(now.title).toBe('first');
  });

  it('lets edits to different fields of one node from one base all land', async () => {
    const node = await store.createNode({ type: 'feature', title: 'base' });
    const base = node.fm;
    committed(await edit({ operation: 'setTitle', nodeId: base.id, title: 't2', expectVersion: titleVersion(base) }));
    committed(await edit({ operation: 'setStatus', nodeId: base.id, status: 'active', expectVersion: statusTypeVersion(base) }));
    committed(await edit({ operation: 'archive', nodeId: base.id, expectVersion: archivedVersion(base) }));
    committed(await edit({ operation: 'setMeta', nodeId: base.id, patch: { a: 1 }, expectVersions: { a: metaKeyVersion(base, 'a') } }));
    expect((await current(base.id)).fm).toMatchObject({ title: 't2', status: 'active', archived: true, meta: { a: 1 } });
  });

  it('lets disjoint metadata and binding keys coexist; one stale key refuses the whole patch; null deletes only named keys', async () => {
    const node = await store.createNode({ type: 'feature', title: 'm', meta: { keep: 'k', a: 1, b: 2 }, bindings: { branch: 'one' } });
    const base = node.fm;
    committed(await edit({ operation: 'setMeta', nodeId: base.id, patch: { a: 10 }, expectVersions: { a: metaKeyVersion(base, 'a') } }));
    committed(await edit({ operation: 'setMeta', nodeId: base.id, patch: { b: null }, expectVersions: { b: metaKeyVersion(base, 'b') } }));
    committed(await edit({ operation: 'setBindings', nodeId: base.id, patch: { pr: 3 }, expectVersions: { pr: bindingKeyVersion(base, 'pr') } }));
    // A multi-key patch with one stale key changes nothing at all.
    const before = await at();
    const err = await expectUntouched(before, async () =>
      refused(
        await edit({
          operation: 'setMeta',
          nodeId: base.id,
          patch: { fresh: 'x', a: 11 },
          expectVersions: { fresh: ABSENT_OBJECT_VERSION, a: metaKeyVersion(base, 'a') },
        }),
      ),
    );
    expect(err.code).toBe('ORK_OBJECT_CONFLICT');
    expect((err as OrkObjectConflictError).conflicts.map((c) => c.key)).toEqual(['a']);
    const same = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'setBindings', nodeId: base.id, patch: { branch: null }, expectVersions: { branch: bindingKeyVersion({ ...base, bindings: { branch: 'other' } }, 'branch') } })),
    );
    expect(same.code).toBe('ORK_OBJECT_CONFLICT');
    const fm = (await current(base.id)).fm;
    expect(fm.meta).toEqual({ keep: 'k', a: 10 });
    expect(fm.bindings).toEqual({ branch: 'one', pr: 3 });
    expect(fm.title).toBe('m');
  });

  it('compares one edge tuple, so edges to other targets or of other types are independent', async () => {
    const [x, y] = [await store.createNode({ type: 'feature', title: 'x' }), await store.createNode({ type: 'feature', title: 'y' })];
    const node = await store.createNode({ type: 'feature', title: 'src' });
    const base = node.fm;
    committed(await edit({ operation: 'addEdge', nodeId: base.id, edgeType: 'blocks', to: x.fm.id, expectVersion: ABSENT_OBJECT_VERSION }));
    committed(await edit({ operation: 'addEdge', nodeId: base.id, edgeType: 'blocks', to: y.fm.id, expectVersion: ABSENT_OBJECT_VERSION }));
    committed(await edit({ operation: 'addEdge', nodeId: base.id, edgeType: 'relates', to: x.fm.id, expectVersion: ABSENT_OBJECT_VERSION }));
    // The same tuple again, from the base that saw it absent: a conflict, never a duplicate.
    const err = refused(await edit({ operation: 'addEdge', nodeId: base.id, edgeType: 'blocks', to: x.fm.id, expectVersion: ABSENT_OBJECT_VERSION }));
    expect(err.code).toBe('ORK_OBJECT_CONFLICT');
    expect((err as OrkObjectConflictError).conflicts[0]).toMatchObject({ field: 'edge', edge: { type: 'blocks', to: x.fm.id } });
    const fm = (await current(base.id)).fm;
    expect(fm.edges).toEqual([
      { to: x.fm.id, type: 'blocks' },
      { to: y.fm.id, type: 'blocks' },
      { to: x.fm.id, type: 'relates' },
    ]);
    const removeStale = refused(await edit({ operation: 'removeEdge', nodeId: base.id, edgeType: 'blocks', to: y.fm.id, expectVersion: ABSENT_OBJECT_VERSION }));
    expect(removeStale.code).toBe('ORK_OBJECT_CONFLICT');
  });

  it('retype compares the status/type pair and the complete non-body frontmatter', async () => {
    const node = await store.createNode({ type: 'feature', title: 'r' });
    const base = node.fm;
    // An unrelated metadata key moves the frontmatter, and a retype from the old base refuses on it alone.
    committed(await edit({ operation: 'setMeta', nodeId: base.id, patch: { note: 'x' }, expectVersions: { note: ABSENT_OBJECT_VERSION } }));
    const err = refused(
      await edit({ operation: 'retype', nodeId: base.id, type: 'doc', expectVersion: statusTypeVersion(base), expectFrontmatterVersion: frontmatterVersion(base) }),
    );
    expect(err.code).toBe('ORK_OBJECT_CONFLICT');
    expect((err as OrkObjectConflictError).conflicts.map((c) => c.field)).toEqual(['frontmatter']);
    // A status change moves both.
    const now = (await current(base.id)).fm;
    committed(await edit({ operation: 'setStatus', nodeId: base.id, status: 'active', expectVersion: statusTypeVersion(now) }));
    const both = refused(
      await edit({ operation: 'retype', nodeId: base.id, type: 'doc', expectVersion: statusTypeVersion(now), expectFrontmatterVersion: frontmatterVersion(now) }),
    );
    expect((both as OrkObjectConflictError).conflicts.map((c) => c.field)).toEqual(['statusType', 'frontmatter']);
    // From the current state it lands, translating the status by category.
    const fresh = (await current(base.id)).fm;
    const out = committed(
      await edit({ operation: 'retype', nodeId: base.id, type: 'doc', expectVersion: statusTypeVersion(fresh), expectFrontmatterVersion: frontmatterVersion(fresh) }),
    );
    expect(out.result.fm).toMatchObject({ type: 'doc', status: 'draft', meta: { note: 'x' } });
    expect(await data('log', '-1', '--format=%s')).toBe(`node: retype ${base.id} → doc (status active → draft)`);
  });

  it('refuses a missing version as a missing precondition, never as "whatever is there now"', async () => {
    const node = await store.createNode({ type: 'feature', title: 'p' });
    const before = await at();
    const err = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'setTitle', nodeId: node.fm.id, title: 'x', expectVersion: '' })),
    );
    expect(err.code).toBe('ORK_PRECONDITION_REQUIRED');
    const keyed = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'setMeta', nodeId: node.fm.id, patch: { a: 1, b: 2 }, expectVersions: { a: ABSENT_OBJECT_VERSION } })),
    );
    expect(keyed.code).toBe('ORK_PRECONDITION_REQUIRED');
    const missing = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'setTitle', nodeId: newUlid(), title: 'x', expectVersion: ABSENT_OBJECT_VERSION })),
    );
    expect(missing.code).toBe('ORK_NOT_FOUND');
  });
});

describe('serverEditNode: the graph rules every edit is still held to', () => {
  it('detects cycles and refuses parent and edge targets that are not in this graph', async () => {
    const a = await store.createNode({ type: 'group', title: 'a' });
    const b = await store.createNode({ type: 'group', title: 'b', parent: a.fm.id });
    const c = await store.createNode({ type: 'group', title: 'c', parent: b.fm.id });
    const before = await at();
    const cycle = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'setParent', nodeId: a.fm.id, parent: c.fm.id, expectVersion: parentVersion(a.fm) })),
    );
    expect(cycle.code).toBe('ORK_CYCLE');
    const self = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'setParent', nodeId: a.fm.id, parent: a.fm.id, expectVersion: parentVersion(a.fm) })),
    );
    expect(['ORK_CYCLE', 'ORK_VALIDATION']).toContain(self.code);
    // An ID that names nothing here — another graph's node, say — is not a target.
    const elsewhere = newUlid();
    const parent = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'setParent', nodeId: a.fm.id, parent: elsewhere, expectVersion: parentVersion(a.fm) })),
    );
    expect(parent.code).toBe('ORK_NOT_FOUND');
    const edge = await expectUntouched(before, async () =>
      refused(await edit({ operation: 'addEdge', nodeId: a.fm.id, edgeType: 'relates', to: elsewhere, expectVersion: ABSENT_OBJECT_VERSION })),
    );
    expect(edge.code).toBe('ORK_NOT_FOUND');
  });

  it('validates against the live configuration: unknown statuses, types, edge types and disallowed bindings refuse', async () => {
    const other = await store.createNode({ type: 'feature', title: 'o' });
    const node = await store.createNode({ type: 'doc', title: 'd' });
    const fm = node.fm;
    const before = await at();
    for (const e of [
      { operation: 'setStatus', nodeId: fm.id, status: 'todo', expectVersion: statusTypeVersion(fm) },
      { operation: 'retype', nodeId: fm.id, type: 'nonesuch', expectVersion: statusTypeVersion(fm), expectFrontmatterVersion: frontmatterVersion(fm) },
      { operation: 'addEdge', nodeId: fm.id, edgeType: 'nonesuch', to: other.fm.id, expectVersion: ABSENT_OBJECT_VERSION },
      { operation: 'setBindings', nodeId: fm.id, patch: { branch: 'x' }, expectVersions: { branch: ABSENT_OBJECT_VERSION } },
    ] satisfies StructuralEdit[]) {
      const err = await expectUntouched(before, async () => refused(await edit(e)));
      expect(err.code, e.operation).toBe('ORK_VALIDATION');
    }
  });

  it('keeps frozen decisions frozen except for archive and restore, which never touch status', async () => {
    const decision = await store.createNode({ type: 'decision', title: 'd', body: 'q' });
    await store.setStatus(decision.fm.id, 'ruled');
    const fm = (await current(decision.fm.id)).fm;
    const before = await at();
    for (const e of [
      { operation: 'setTitle', nodeId: fm.id, title: 'x', expectVersion: titleVersion(fm) },
      { operation: 'setStatus', nodeId: fm.id, status: 'proposed', expectVersion: statusTypeVersion(fm) },
      { operation: 'setMeta', nodeId: fm.id, patch: { a: 1 }, expectVersions: { a: ABSENT_OBJECT_VERSION } },
      { operation: 'retype', nodeId: fm.id, type: 'doc', expectVersion: statusTypeVersion(fm), expectFrontmatterVersion: frontmatterVersion(fm) },
      { operation: 'setParent', nodeId: fm.id, parent: null, expectVersion: parentVersion(fm) },
    ] satisfies StructuralEdit[]) {
      const err = await expectUntouched(before, async () => refused(await edit(e)));
      expect(err.code, e.operation).toBe('ORK_FROZEN');
    }
    const archived = committed(await edit({ operation: 'archive', nodeId: fm.id, expectVersion: archivedVersion(fm) }));
    expect(archived.result.fm).toMatchObject({ status: 'ruled', archived: true });
    const restored = committed(await edit({ operation: 'restore', nodeId: fm.id, expectVersion: archivedVersion(archived.result.fm) }));
    expect(restored.result.fm.status).toBe('ruled');
    expect(restored.result.fm.archived).toBeUndefined();
  });

  it('never rewrites or retypes an app-authored record, nor retypes a node into one', async () => {
    const parent = await store.createNode({ type: 'feature', title: 'p' });
    const session = await store.createNode({ type: 'session', title: 's', body: 'record', parent: parent.fm.id });
    const ordinary = await store.createNode({ type: 'feature', title: 'o' });
    const before = await at();
    const s = session.fm;
    for (const e of [
      { operation: 'setTitle', nodeId: s.id, title: 'forged', expectVersion: titleVersion(s) },
      { operation: 'retype', nodeId: s.id, type: 'doc', expectVersion: statusTypeVersion(s), expectFrontmatterVersion: frontmatterVersion(s) },
      {
        operation: 'retype',
        nodeId: ordinary.fm.id,
        type: 'session',
        expectVersion: statusTypeVersion(ordinary.fm),
        expectFrontmatterVersion: frontmatterVersion(ordinary.fm),
      },
    ] satisfies StructuralEdit[]) {
      const err = await expectUntouched(before, async () => refused(await edit(e)));
      expect(err.code, e.operation).toBe('ORK_FROZEN');
    }
    // Moving a record around the graph stays open, as on the local path.
    committed(await edit({ operation: 'archive', nodeId: s.id, expectVersion: archivedVersion(s) }));
  });

  it('refuses the protected claim keys in a patch, and keeps a held claim through unrelated edits', async () => {
    const node = await store.createNode({ type: 'feature', title: 'c' });
    const hold = await store.acquireClaim(node.fm.id, 'someone');
    const fm = (await current(node.fm.id)).fm;
    const before = await at();
    for (const key of ['claimed', 'claimToken']) {
      const err = await expectUntouched(before, async () =>
        refused(await edit({ operation: 'setMeta', nodeId: fm.id, patch: { [key]: null }, expectVersions: { [key]: metaKeyVersion(fm, key) } })),
      );
      expect(err.code).toBe('ORK_VALIDATION');
    }
    committed(await edit({ operation: 'setMeta', nodeId: fm.id, patch: { other: 1 }, expectVersions: { other: ABSENT_OBJECT_VERSION } }));
    const after = (await current(node.fm.id)).fm;
    expect(after.meta).toEqual({ claimed: 'someone', claimToken: hold.token, other: 1 });
  });

  it('keeps body versions independent of metadata, while a status change can freeze the next body save', async () => {
    const decision = await store.createNode({ type: 'decision', title: 'd', body: 'question' });
    const version = bodyVersion('question');
    const fm = decision.fm;
    committed(await edit({ operation: 'setMeta', nodeId: fm.id, patch: { a: 1 }, expectVersions: { a: ABSENT_OBJECT_VERSION } }));
    committed(await edit({ operation: 'setStatus', nodeId: fm.id, status: 'ruled', expectVersion: statusTypeVersion(fm) }));
    const now = await current(fm.id);
    expect(bodyVersion(now.body)).toBe(version);
    const save = refused(await store.serverSetBody(fm.id, 'rewritten', version, identity('setBody')));
    expect(save.code).toBe('ORK_FROZEN');
    expect(nodeVersions(now.fm).statusType).not.toBe(statusTypeVersion(fm));
  });

  it('does not rewrite a hand-formatted file for an edit that says nothing new', async () => {
    const node = await store.createNode({ type: 'feature', title: 'h' });
    const path = join(store.dataDir, node.file);
    const text = await readFile(path, 'utf8');
    await writeFile(path, text.replace('title: h', 'title:    h'));
    await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'hand edit');
    const before = await at();
    const out = await edit({ operation: 'setTitle', nodeId: node.fm.id, title: 'h', expectVersion: titleVersion(node.fm) });
    expect(out.outcome).toBe('noop');
    expect(await at()).toEqual(before);
  });
});
