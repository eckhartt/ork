import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { newUlid } from '../src/ids.js';
import { git } from '../src/git.js';
import { OrkStore } from '../src/store.js';
import { parseNodeFile } from '../src/fm.js';
import { spliceMetaKeys } from '../src/splice.js';
import {
  LEGACY_PREFERENCES_DOCUMENT,
  MIGRATED_PRESENTATION_KEYS,
  ORK_MIGRATE_BLOCKED,
  applyFormat3,
  convertToFormat3,
  findCompletedConversion,
  planFormat3,
  understoodClaim,
  verifyFormat3,
} from '../src/format3.js';

/**
 * The format-3 graph conversion (`01M21W89QQ`), at the level the transport
 * cannot reach: what the one commit does to the files, and what it refuses to
 * do to them.
 *
 * "Core store and migration tests cover invariants that must remain true
 * regardless of transport" (specification `01M21RJYQP`, Testing Decisions).
 * The daemon suite proves the fence, the maintenance and the other repository
 * staying in service; this proves the transformation itself, byte for byte.
 */

const scratch: string[] = [];

afterAll(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function commit(dataDir: string, message: string): Promise<void> {
  await git(dataDir, 'add', '-A');
  await git(dataDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', message);
}

interface Fixture {
  repo: string;
  dataDir: string;
  branch: string;
  ids: Record<string, string>;
  files: Record<string, string>;
}

/** A node file written the way a format-2 branch holds one. */
function nodeFile(fm: Record<string, unknown>, body: string): string {
  const lines: string[] = ['---'];
  for (const [key, value] of Object.entries(fm)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        lines.push(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
      }
      continue;
    }
    lines.push(`${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }
  lines.push('---');
  return `${lines.join('\n')}\n${body}\n`;
}

/**
 * A repository as this build's predecessor left it: format 2, legacy claims in
 * node metadata, and a `layout/` directory holding both the preference
 * document and the stale per-canvas position documents.
 */
async function legacyRepository(extra: Record<string, unknown> = {}): Promise<Fixture> {
  const repo = await mkdtemp(join(tmpdir(), 'ork-fmt3-'));
  scratch.push(repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  const store = await OrkStore.init(repo);
  const dataDir = store.dataDir;

  await writeFile(join(dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');

  const ids: Record<string, string> = {};
  const files: Record<string, string> = {};

  const write = async (
    name: string,
    fm: Record<string, unknown>,
    body: string,
  ): Promise<void> => {
    const id = newUlid();
    ids[name] = id;
    const file = `nodes/${id}-${name}.md`;
    files[name] = file;
    await writeFile(join(dataDir, file), nodeFile({ id, ...fm }, body));
  };

  // An ordinary ticket, claimed by this build's own claim operation: owner and
  // a 256-bit token, written together.
  await write(
    'claimed',
    {
      type: 'feature',
      title: 'a claimed ticket',
      status: 'todo',
      meta: { ticket: 'build', claimed: 'a-worker', claimToken: 'a'.repeat(64) },
    },
    'Body of the claimed ticket.\n\nTwo paragraphs, and a trailing line.',
  );
  // A frozen decision, claimed the *legacy* way: an owner label and no token.
  // Ordinary APIs refuse to write this node at all; the conversion must.
  await write(
    'frozen',
    {
      type: 'decision',
      title: 'a settled decision',
      status: 'ruled',
      meta: { claimed: 'somebody' },
    },
    '## The ruling\n\nThis body is the record. Not one byte of it may move.',
  );
  // An app-authored node, likewise claimed the legacy way.
  await write(
    'app',
    {
      type: 'diagram',
      title: 'an app-authored diagram',
      status: 'living',
      meta: { claimed: 'somebody-else', app: 'diagram-design' },
    },
    '<svg role="img"><title>kept</title></svg>',
  );
  // A node nobody claimed. Its file must not be rewritten at all.
  await write(
    'untouched',
    { type: 'doc', title: 'an unclaimed document', status: 'living', meta: { source: 'kept' } },
    'Nothing about this node changes.',
  );

  await mkdir(join(dataDir, 'layout'), { recursive: true });
  await writeFile(
    join(dataDir, LEGACY_PREFERENCES_DOCUMENT),
    JSON.stringify(
      {
        view: { mode: 'nested', direction: 'RIGHT' },
        split: { width: 903 },
        activity: { open: false },
        terminal: { width: 656 },
        rail: { mode: 'collapsed' },
        ...extra,
      },
      null,
      2,
    ) + '\n',
  );
  await writeFile(
    join(dataDir, 'layout', 'tree.json'),
    JSON.stringify({ nodes: { [ids.claimed as string]: { x: 20, y: 36 } } }, null, 2) + '\n',
  );
  await writeFile(
    join(dataDir, 'layout', `${ids.frozen}.json`),
    JSON.stringify({ nodes: { [ids.frozen as string]: { x: 0, y: 0 } } }, null, 2) + '\n',
  );
  await commit(dataDir, 'chore: a branch from before the cutover');
  return { repo, dataDir, branch: store.branch, ids, files };
}

async function readRaw(fixture: Fixture, name: string): Promise<string> {
  return readFile(join(fixture.dataDir, fixture.files[name] as string), 'utf8');
}

describe('the one commit', () => {
  it('clears every legacy claim and stamps format 3, preserving everything else', async () => {
    const fixture = await legacyRepository();
    const before = {
      frozen: await readRaw(fixture, 'frozen'),
      app: await readRaw(fixture, 'app'),
      untouched: await readRaw(fixture, 'untouched'),
    };

    const result = await convertToFormat3(fixture.dataDir, fixture.branch, {
      migrationId: 'test-migration',
    });
    expect(result.commit).toBeTypeOf('string');
    expect(result.format).toEqual({ from: 2, to: 3 });

    // The stamp.
    const manifest = JSON.parse(await readFile(join(fixture.dataDir, 'manifest.json'), 'utf8'));
    expect(manifest.format).toBe(3);

    // Three claims cleared: the token pair, and two legacy owner labels — one
    // on a frozen decision, one on an app-authored node. Both are nodes no
    // ordinary API would write.
    expect(result.nodes.map((node) => [...node.removed].sort().join('+')).sort()).toEqual([
      'claimToken+claimed',
      'claimed',
      'claimed',
    ]);

    const claimed = parseNodeFile(await readRaw(fixture, 'claimed'));
    expect(claimed.fm.meta).toEqual({ ticket: 'build' });
    expect(claimed.body).toBe('Body of the claimed ticket.\n\nTwo paragraphs, and a trailing line.');

    // The frozen decision: its ID, type, title, status and body come through
    // untouched, and `meta:` is gone because nothing was left under it.
    const frozenBefore = parseNodeFile(before.frozen);
    const frozenAfter = parseNodeFile(await readRaw(fixture, 'frozen'));
    expect(frozenAfter.body).toBe(frozenBefore.body);
    expect(frozenAfter.fm).toEqual({
      id: fixture.ids.frozen,
      type: 'decision',
      title: 'a settled decision',
      status: 'ruled',
    });

    // The app-authored node keeps the key that says who authored it.
    const appAfter = parseNodeFile(await readRaw(fixture, 'app'));
    expect(appAfter.fm.meta).toEqual({ app: 'diagram-design' });
    expect(appAfter.body).toBe(parseNodeFile(before.app).body);

    // The node nobody claimed is byte-identical: not rewritten, not restated.
    expect(await readRaw(fixture, 'untouched')).toBe(before.untouched);
  }, 60_000);

  it('removes only the migrated presentation keys and leaves every other layout document alone', async () => {
    const fixture = await legacyRepository();
    const treeBefore = await readFile(join(fixture.dataDir, 'layout', 'tree.json'), 'utf8');
    const canvasBefore = await readFile(
      join(fixture.dataDir, 'layout', `${fixture.ids.frozen}.json`),
      'utf8',
    );

    const result = await convertToFormat3(fixture.dataDir, fixture.branch, {
      migrationId: 'test-layout',
    });

    // The preferences document held nothing but migrated keys, so it is gone.
    expect(result.removals).toEqual([LEGACY_PREFERENCES_DOCUMENT]);
    const layout = await readdir(join(fixture.dataDir, 'layout'));
    expect(layout).not.toContain('main.json');

    // Every other layout document is recorded retained-unmigrated, and is
    // byte-identical afterwards.
    expect(result.retainedUnmigrated.map((doc) => doc.file).sort()).toEqual(
      [`layout/${fixture.ids.frozen}.json`, 'layout/tree.json'].sort(),
    );
    expect(await readFile(join(fixture.dataDir, 'layout', 'tree.json'), 'utf8')).toBe(treeBefore);
    expect(
      await readFile(join(fixture.dataDir, 'layout', `${fixture.ids.frozen}.json`), 'utf8'),
    ).toBe(canvasBefore);
  }, 60_000);

  it('keeps unknown layout keys and retains the document that holds them', async () => {
    const fixture = await legacyRepository({ somebodyElse: { kept: true } });
    const result = await convertToFormat3(fixture.dataDir, fixture.branch, {
      migrationId: 'test-unknown-keys',
    });
    expect(result.removals).toEqual([]);
    const kept = JSON.parse(await readFile(join(fixture.dataDir, LEGACY_PREFERENCES_DOCUMENT), 'utf8'));
    expect(kept).toEqual({ somebodyElse: { kept: true } });
    for (const key of MIGRATED_PRESENTATION_KEYS) expect(kept).not.toHaveProperty(key);
    expect(
      result.retainedUnmigrated.some((doc) => doc.file === LEGACY_PREFERENCES_DOCUMENT),
    ).toBe(true);
  }, 60_000);

  it('produces the tree it recorded before it wrote anything, and verifies as the exact diff', async () => {
    const fixture = await legacyRepository();
    const plan = await planFormat3(fixture.dataDir, fixture.branch, {
      migrationId: 'test-expected-tree',
    });
    // Recorded before the mutation, computed from Git's own object rules.
    expect(plan.expectedTree).toMatch(/^[0-9a-f]{40}$/);

    const commit = (await applyFormat3(plan)) as string;
    expect(await git(fixture.dataDir, 'rev-parse', `${commit}^{tree}`)).toBe(plan.expectedTree);

    const verification = await verifyFormat3(plan, commit);
    expect(verification.problems).toEqual([]);
    expect(verification.ok).toBe(true);

    // The commit is auditable: one commit, carrying the marker a resume looks
    // for and naming the tree it was supposed to produce.
    const message = await git(fixture.dataDir, 'log', '-1', '--format=%B');
    expect(message).toContain(plan.marker);
    expect(message).toContain(plan.expectedTree as string);
    expect(await git(fixture.dataDir, 'rev-list', '--count', `${plan.head}..${commit}`)).toBe('1');
  }, 60_000);

  it('reports a change the plan did not name', async () => {
    const fixture = await legacyRepository();
    const plan = await planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'test-extra' });
    await applyFormat3(plan);
    // A second commit on top: verification is against the plan's recorded
    // source head, so work above the conversion is a difference it names.
    await writeFile(join(fixture.dataDir, 'nodes', 'stray.md'), '---\nid: x\n---\nstray\n');
    await commit(fixture.dataDir, 'chore: something else entirely');
    const head = await git(fixture.dataDir, 'rev-parse', 'HEAD');
    const verification = await verifyFormat3(plan, head);
    expect(verification.ok).toBe(false);
    expect(verification.problems.join(' ')).toContain('nodes/stray.md');
  }, 60_000);
});

describe('what stops a conversion', () => {
  it('blocks on a claimToken it does not recognize as a claim', async () => {
    const fixture = await legacyRepository();
    const file = join(fixture.dataDir, fixture.files.untouched as string);
    const raw = await readFile(file, 'utf8');
    // Somebody else's data, under this build's reserved name.
    await writeFile(file, raw.replace('  source: kept', '  source: kept\n  claimToken: not-a-token'));
    await commit(fixture.dataDir, 'chore: an unrelated claimToken');

    await expect(
      planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'blocked' }),
    ).rejects.toMatchObject({ code: ORK_MIGRATE_BLOCKED });
    await expect(
      planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'blocked' }),
    ).rejects.toThrow(/reserved/);

    // Nothing was written: the branch is exactly where it was.
    expect(await git(fixture.dataDir, 'status', '--porcelain')).toBe('');
    const manifest = JSON.parse(await readFile(join(fixture.dataDir, 'manifest.json'), 'utf8'));
    expect(manifest.format).toBe(2);
  }, 60_000);

  it('recognizes the claim shapes it does and does not understand', () => {
    expect(understoodClaim({})).toBe(true);
    expect(understoodClaim({ claimed: 'someone' })).toBe(true);
    expect(understoodClaim({ claimed: 'someone', claimToken: 'f'.repeat(64) })).toBe(true);
    // A token with no owner is not a claim this build wrote.
    expect(understoodClaim({ claimToken: 'f'.repeat(64) })).toBe(false);
    // Nor is a token that is not one.
    expect(understoodClaim({ claimed: 'someone', claimToken: 'F'.repeat(64) })).toBe(false);
    expect(understoodClaim({ claimed: 'someone', claimToken: 42 })).toBe(false);
    expect(understoodClaim({ claimed: 'someone', claimToken: { nested: true } })).toBe(false);
  });

  it('stops on a dirty worktree, and preserves what is in it', async () => {
    const fixture = await legacyRepository();
    const file = join(fixture.dataDir, fixture.files.untouched as string);
    await writeFile(file, (await readFile(file, 'utf8')) + '\nsomebody was editing this\n');

    await expect(
      planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'dirty' }),
    ).rejects.toMatchObject({ code: ORK_MIGRATE_BLOCKED });
    // Not reset, not cleaned: "ambiguity preserves current files for recovery".
    expect(await readFile(file, 'utf8')).toContain('somebody was editing this');
  }, 60_000);

  it('stops when the head moved between planning and applying', async () => {
    const fixture = await legacyRepository();
    const plan = await planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'moved' });
    await writeFile(join(fixture.dataDir, 'nodes', 'later.md'), '---\nid: y\n---\nlater\n');
    await commit(fixture.dataDir, 'chore: work that arrived first');

    await expect(applyFormat3(plan)).rejects.toMatchObject({ code: ORK_MIGRATE_BLOCKED });
    // And nothing of the plan is on the branch.
    expect(await git(fixture.dataDir, 'status', '--porcelain')).toBe('');
  }, 60_000);

  it('refuses a branch stamped past this build', async () => {
    const fixture = await legacyRepository();
    await writeFile(join(fixture.dataDir, 'manifest.json'), JSON.stringify({ format: 4 }) + '\n');
    await commit(fixture.dataDir, 'chore: from the future');
    await expect(
      planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'future' }),
    ).rejects.toThrow(/newer than this build/);
  }, 60_000);

  it('refuses a branch the taxonomy conversion has not reached yet', async () => {
    const fixture = await legacyRepository();
    await writeFile(join(fixture.dataDir, 'manifest.json'), JSON.stringify({ format: 1 }) + '\n');
    await commit(fixture.dataDir, 'chore: back to 1');
    await expect(
      planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'too-old' }),
    ).rejects.toThrow(/run `ork migrate` first/);
  }, 60_000);
});

describe('recognizing a conversion that already happened', () => {
  it('finds the commit by its marker and its diff, above work created since', async () => {
    const fixture = await legacyRepository();
    const plan = await planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'recognize' });
    const commit = (await applyFormat3(plan)) as string;

    // A claim taken *after* the conversion — the exact thing a resume must not
    // clear a second time.
    const store = await OrkStore.open(fixture.repo);
    const node = await store.createNode({ type: 'feature', title: 'work created since' });
    await store.acquireClaim(node.fm.id, 'a-new-worker');

    const found = await findCompletedConversion(plan);
    expect(found?.commit).toBe(commit);
    expect(found?.verification.ok).toBe(true);

    // And the new claim is still there: recognizing is not re-running.
    const reloaded = await OrkStore.open(fixture.repo);
    const graph = await reloaded.load(true);
    expect(graph.nodes.get(node.fm.id)?.fm.meta?.claimed).toBe('a-new-worker');
  }, 60_000);

  it('finds nothing when the marker is another migration’s', async () => {
    const fixture = await legacyRepository();
    const plan = await planFormat3(fixture.dataDir, fixture.branch, { migrationId: 'first' });
    await applyFormat3(plan);
    const other = { ...plan, marker: 'Ork-Migration: a-different-one' };
    expect(await findCompletedConversion(other)).toBe(null);
  }, 60_000);

  it('is a no-op on a branch already at format 3', async () => {
    const fixture = await legacyRepository();
    await convertToFormat3(fixture.dataDir, fixture.branch, { migrationId: 'once' });
    const again = await convertToFormat3(fixture.dataDir, fixture.branch, { migrationId: 'twice' });
    expect(again.noop).toBe(true);
    expect(again.commit).toBe(null);
  }, 60_000);

  it('leaves a claim taken after the conversion alone — the clearing is the upgrade, not a policy', async () => {
    const fixture = await legacyRepository();
    await convertToFormat3(fixture.dataDir, fixture.branch, { migrationId: 'once' });

    // Work that happened *after* the cutover converted this branch. Its claim
    // is a format-3 claim with a real token, and it belongs to whoever holds
    // it now.
    const store = await OrkStore.open(fixture.repo);
    const fresh = await store.createNode({ type: 'feature', title: 'work since the cutover' });
    await store.acquireClaim(fresh.fm.id, 'a-new-worker');

    // A second conversion — a resume finishing a batch, or an operator running
    // the command twice — must not touch it. "Do not repeat claim clearing on
    // subsequently created work" (specification `01M21RJYQP`, decision 9): the
    // splice is part of moving a branch from format 2 to 3, and this branch is
    // already at 3.
    const again = await convertToFormat3(fixture.dataDir, fixture.branch, { migrationId: 'twice' });
    expect(again.noop).toBe(true);
    expect(again.nodes).toEqual([]);

    const reread = await OrkStore.open(fixture.repo);
    expect((await reread.getNode(fresh.fm.id)).fm.meta?.claimed).toBe('a-new-worker');
  }, 60_000);
});

describe('the splice itself', () => {
  it('cuts the named keys and nothing else, whatever the frontmatter holds', () => {
    const raw =
      '---\n' +
      'id: 01ABC\n' +
      'type: feature\n' +
      'title: "a title: with a colon"\n' +
      'status: todo\n' +
      'edges:\n' +
      '  - to: 01DEF\n' +
      '    type: blocks\n' +
      'meta:\n' +
      '  ticket: build\n' +
      '  claimed: a-worker\n' +
      `  claimToken: ${'a'.repeat(64)}\n` +
      '  note: kept\n' +
      '---\n' +
      'A body with --- inside a fence:\n\n```\n---\n```\n';
    const outcome = spliceMetaKeys(raw, ['claimed', 'claimToken']);
    expect(outcome?.removed).toEqual(['claimed', 'claimToken']);
    expect(outcome?.metaEmptied).toBe(false);
    // Every other line of the file is exactly where it was.
    expect(outcome?.text).toBe(
      raw
        .replace('  claimed: a-worker\n', '')
        .replace(`  claimToken: ${'a'.repeat(64)}\n`, ''),
    );
  });

  it('answers null when there is nothing of ours in the file', () => {
    expect(spliceMetaKeys('---\nid: 01ABC\n---\nbody\n', ['claimed', 'claimToken'])).toBe(null);
    expect(
      spliceMetaKeys('---\nid: 01ABC\nmeta:\n  other: kept\n---\nbody\n', ['claimed']),
    ).toBe(null);
  });

  it('takes `meta:` with the last key under it', () => {
    const outcome = spliceMetaKeys('---\nid: 01ABC\nmeta:\n  claimed: x\n---\nbody\n', [
      'claimed',
      'claimToken',
    ]);
    expect(outcome?.metaEmptied).toBe(true);
    expect(outcome?.text).toBe('---\nid: 01ABC\n---\nbody\n');
  });
});
