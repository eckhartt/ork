import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import * as YAML from 'yaml';

import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML, TAXONOMY_FORMAT } from '../src/defaults.js';
import { parseNodeFile } from '../src/fm.js';
import { git } from '../src/git.js';
import { newUlid, slugify } from '../src/ids.js';
import {
  MIGRATION_RECORD_FILE,
  archiveFallback,
  mapStatus,
  mergeConfig,
  migrateBranch,
  preArchiveStatus,
  readOverrides,
  statusTimeline,
  type MigrationResult,
  type RecoverySource,
  type StatusReason,
} from '../src/migrate.js';
import { statusNames } from '../src/status.js';
import { OrkStore, assertFormatSupported } from '../src/store.js';
import { OrkFormatError } from '../src/types.js';

/**
 * The migration is the one operation that reads the graph's past rather than
 * its present, so its fixture is a branch with a past: node files written a
 * commit at a time, under the commit subjects the store actually wrote at the
 * time. Recovering a status from history is untestable against a fixture that
 * has none.
 */

let scratch: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
  scratch = [];
});

// ── the fixture ────────────────────────────────────────────────────────

/**
 * A pre-rework config: one flat status list nobody declares, `freezeAtDone`
 * rather than `freezeAtTerminal`, and two things the seed taxonomy has never
 * heard of — this repo's own `experiment` type and its own `duplicates` edge.
 * Both have to survive the flip; `feature.owner` is here to be dropped, loudly.
 */
const LEGACY_CONFIG = `# ork taxonomy v0 — behavioral contracts per node type.
# A type exists only when the app or an agent branches on it.
edgeTypes:
  - relates
  - implements
  - supersedes
  - blocks
  - duplicates

types:
  feature:
    bindings: [pr, branch]
    worktree: true
    owner: platform
    session:
      prompt: feature.md
      closeTemplate: close.md
      permissionMode: acceptEdits
    chips: [claimed, ticket]
    traversal:
      implements: 0.8
    contextWeight: 0.7

  doc:
    contextWeight: 0.6

  research:
    worktree: false
    session:
      prompt: research.md
      closeTemplate: close.md
      permissionMode: readOnly
    contextWeight: 0.9

  session:
    humanAuthored: false
    contextWeight: 0.4

  group:
    contextWeight: 0.2

  decision:
    freezeAtDone: true
    mandatoryContext: true
    contextWeight: 1.0
    chips: [ticket, claimed, hitl]

  experiment:
    # this repo's own type; the seed taxonomy has never heard of it
    worktree: true
    contextWeight: 0.5
`;

/** One commit in a node's life: what the file said, and what the log said. */
interface Step {
  status: string;
  /**
   * `create` records no status in the subject, as `ork create` never did;
   * `status` writes the transition subject the store writes; `hand` is somebody
   * editing the markdown and committing it under a subject of their own, which
   * is what a branch of hand-editable files gets.
   */
  kind?: 'create' | 'status' | 'hand';
}

interface Spec {
  name: string;
  type: string;
  trail: Step[];
  /** A node that already carries the flag: archived by a build that had one. */
  flag?: boolean;
}

const FIXTURE: Spec[] = [
  // Every mechanical rule, one node each. The first step of a trail is the
  // create commit; later ones are transitions.
  { name: 'feature-idea', type: 'feature', trail: [{ status: 'idea' }] },
  { name: 'feature-active', type: 'feature', trail: [{ status: 'idea' }, { status: 'active' }] },
  { name: 'feature-done', type: 'feature', trail: [{ status: 'idea' }, { status: 'done' }] },
  { name: 'doc-idea', type: 'doc', trail: [{ status: 'idea' }] },
  { name: 'doc-active', type: 'doc', trail: [{ status: 'active' }] },
  { name: 'doc-done', type: 'doc', trail: [{ status: 'done' }] },
  // Same input as doc-done; the override table is the only difference.
  { name: 'doc-living', type: 'doc', trail: [{ status: 'done' }] },
  { name: 'decision-idea', type: 'decision', trail: [{ status: 'idea' }] },
  { name: 'decision-active', type: 'decision', trail: [{ status: 'active' }] },
  { name: 'decision-done', type: 'decision', trail: [{ status: 'done' }] },
  { name: 'session-done', type: 'session', trail: [{ status: 'done' }] },
  { name: 'group-idea', type: 'group', trail: [{ status: 'idea' }] },
  { name: 'research-active', type: 'research', trail: [{ status: 'active' }] },
  { name: 'experiment-idea', type: 'experiment', trail: [{ status: 'idea' }] },

  // Recovery path 1: the log recorded the status before the archiving did.
  {
    name: 'arch-subject',
    type: 'feature',
    trail: [{ status: 'idea' }, { status: 'active' }, { status: 'archived' }],
  },
  // Recovery path 2: archived by hand, so no subject says anything — but the
  // version of the file before that commit does.
  {
    name: 'arch-blob',
    type: 'doc',
    trail: [{ status: 'done' }, { status: 'archived', kind: 'hand' }],
  },
  // Recovery path 3: born archived in one commit. Nothing to recover, so each
  // type's fallback answers.
  { name: 'arch-fallback-feature', type: 'feature', trail: [{ status: 'archived' }] },
  { name: 'arch-fallback-decision', type: 'decision', trail: [{ status: 'archived' }] },
  { name: 'arch-fallback-doc', type: 'doc', trail: [{ status: 'archived' }] },
  { name: 'arch-fallback-session', type: 'session', trail: [{ status: 'archived' }] },
  { name: 'arch-fallback-experiment', type: 'experiment', trail: [{ status: 'archived' }] },
  // The fallback would say `dropped`; the override says otherwise.
  { name: 'arch-override', type: 'feature', trail: [{ status: 'archived' }] },
  // Already flagged by a build that had the flag, still holding a legacy status.
  { name: 'flagged-idea', type: 'feature', trail: [{ status: 'idea' }], flag: true },
  // A status no vocabulary has ever declared: somebody's typo.
  { name: 'typo', type: 'feature', trail: [{ status: 'wip' }] },
];

interface Expectation {
  status: string;
  archived: boolean;
  /** Absent when the migration rewrites nothing about this node. */
  reason?: StatusReason;
  recovery?: RecoverySource;
  /** The pre-archive status history gave back, before category mapping. */
  recovered?: string;
}

/**
 * Before is the fixture above; after is this. Pinned as one table rather than
 * asserted rule by rule, because the property that matters is that the whole
 * branch lands somewhere honest — a rule that quietly stops firing shows up
 * here as one changed line.
 */
const EXPECTED: Record<string, Expectation> = {
  'feature-idea': { status: 'todo', archived: false, reason: 'category' },
  // `active` and `done` are words the new feature vocabulary also uses, so
  // these two nodes are not touched at all. That is also why running the tool
  // twice is a no-op: every migrated node looks like these.
  'feature-active': { status: 'active', archived: false },
  'feature-done': { status: 'done', archived: false },
  'doc-idea': { status: 'planned', archived: false, reason: 'category' },
  'doc-active': { status: 'draft', archived: false, reason: 'category' },
  // Two done-category names; a doc merely marked done is the record, not the
  // living document.
  'doc-done': { status: 'filed', archived: false, reason: 'category' },
  'doc-living': { status: 'living', archived: false, reason: 'override' },
  'decision-idea': { status: 'proposed', archived: false, reason: 'category' },
  'decision-active': { status: 'deciding', archived: false, reason: 'category' },
  'decision-done': { status: 'ruled', archived: false, reason: 'category' },
  'session-done': { status: 'closed', archived: false, reason: 'category' },
  'group-idea': { status: 'todo', archived: false, reason: 'category' },
  'research-active': { status: 'active', archived: false },
  'experiment-idea': { status: 'todo', archived: false, reason: 'category' },

  'arch-subject': {
    status: 'active',
    archived: true,
    reason: 'recovered',
    recovery: 'subject',
    recovered: 'active',
  },
  'arch-blob': {
    status: 'filed',
    archived: true,
    reason: 'recovered',
    recovery: 'blob',
    recovered: 'done',
  },
  'arch-fallback-feature': { status: 'dropped', archived: true, reason: 'fallback', recovery: 'fallback' },
  'arch-fallback-decision': { status: 'moot', archived: true, reason: 'fallback', recovery: 'fallback' },
  // A filed-away document, not a repudiated one.
  'arch-fallback-doc': { status: 'filed', archived: true, reason: 'fallback', recovery: 'fallback' },
  // The only status a session record has ever had.
  'arch-fallback-session': { status: 'closed', archived: true, reason: 'fallback', recovery: 'fallback' },
  'arch-fallback-experiment': { status: 'dropped', archived: true, reason: 'fallback', recovery: 'fallback' },
  'arch-override': { status: 'done', archived: true, reason: 'override' },
  'flagged-idea': { status: 'todo', archived: true, reason: 'category' },
  // Left exactly as found: the migration does not guess, and a node it cannot
  // read is a reported problem before and after.
  typo: { status: 'wip', archived: false },
};

interface Fixture {
  repo: string;
  dataDir: string;
  branch: string;
  ids: Map<string, string>;
  files: Map<string, string>;
}

async function commit(dataDir: string, subject: string): Promise<void> {
  await git(dataDir, 'add', '-A');
  await git(dataDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', subject);
}

function legacyNodeFile(fm: Record<string, unknown>, body: string): string {
  return `---\n${YAML.stringify(fm, { lineWidth: 0 })}---\n${body}\n`;
}

/** A data branch as it stands the moment before the migration runs. */
async function buildLegacyBranch(specs: Spec[] = FIXTURE): Promise<Fixture> {
  const repo = await tempDir('ork-migrate-');
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  const store = await OrkStore.init(repo);
  const dataDir = store.dataDir;

  // Roll the seeded branch back to what a pre-rework one looks like: the old
  // config, the old format stamp, and no prompt for a type that did not exist.
  await writeFile(join(dataDir, 'manifest.json'), JSON.stringify({ format: 1 }) + '\n');
  await writeFile(join(dataDir, 'config.yml'), LEGACY_CONFIG);
  await rm(join(dataDir, 'prompts', 'spike.md'), { force: true });
  await commit(dataDir, 'chore: a branch from before the rework');

  const ids = new Map<string, string>();
  const files = new Map<string, string>();
  for (const spec of specs) {
    const id = newUlid();
    const file = `nodes/${id}-${slugify(spec.name)}.md`;
    ids.set(spec.name, id);
    files.set(spec.name, file);
    for (const [index, step] of spec.trail.entries()) {
      const kind = step.kind ?? (index === 0 ? 'create' : 'status');
      const fm: Record<string, unknown> = {
        id,
        type: spec.type,
        title: spec.name,
        status: step.status,
      };
      if (spec.flag) fm.archived = true;
      await writeFile(
        join(dataDir, file),
        legacyNodeFile(fm, `Body of ${spec.name}. Never touched by the migration.`),
      );
      const subject =
        kind === 'create'
          ? `node: create ${id} ${slugify(spec.name)}`
          : kind === 'hand'
            ? 'chore: tidy the branch by hand'
            : `node: status ${id} → ${step.status}`;
      await commit(dataDir, subject);
    }
  }
  return { repo, dataDir, branch: store.branch, ids, files };
}

function overridesFor(fixture: Fixture): Record<string, string> {
  return {
    [fixture.ids.get('doc-living')!]: 'living',
    [fixture.ids.get('arch-override')!]: 'done',
  };
}

async function readNodes(dataDir: string): Promise<Map<string, Record<string, unknown>>> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of await readdir(join(dataDir, 'nodes'))) {
    if (!entry.endsWith('.md')) continue;
    const { fm } = parseNodeFile(await readFile(join(dataDir, 'nodes', entry), 'utf8'));
    byId.set(String(fm.id), fm);
  }
  return byId;
}

async function headSha(dataDir: string): Promise<string> {
  return git(dataDir, 'rev-parse', 'HEAD');
}

// ── the mapping, end to end ────────────────────────────────────────────

describe('the taxonomy migration', () => {
  it('lands every node where the table says, and nowhere else', async () => {
    const fixture = await buildLegacyBranch();
    const result = await migrateBranch(fixture.dataDir, fixture.branch, {
      overrides: overridesFor(fixture),
    });
    expect(result.commit).toBeTypeOf('string');

    const nodes = await readNodes(fixture.dataDir);
    const after: Record<string, { status: string; archived: boolean }> = {};
    for (const [name, id] of fixture.ids) {
      const fm = nodes.get(id)!;
      after[name] = { status: String(fm.status), archived: fm.archived === true };
    }
    const expected = Object.fromEntries(
      Object.entries(EXPECTED).map(([name, e]) => [name, { status: e.status, archived: e.archived }]),
    );
    expect(after).toEqual(expected);
  });

  it('says why each node moved, and by which recovery path', async () => {
    const fixture = await buildLegacyBranch();
    const result = await migrateBranch(fixture.dataDir, fixture.branch, {
      overrides: overridesFor(fixture),
    });
    const byName = new Map([...fixture.ids].map(([name, id]) => [id, name]));
    const reported: Record<string, unknown> = {};
    for (const change of result.changes) {
      reported[byName.get(change.id)!] = {
        status: change.to.status,
        archived: change.to.archived,
        reason: change.reason,
        ...(change.recovery ? { recovery: change.recovery } : {}),
        ...(change.recovered ? { recovered: change.recovered } : {}),
      };
    }
    const expected: Record<string, unknown> = {};
    for (const [name, e] of Object.entries(EXPECTED)) {
      if (!e.reason) continue; // untouched nodes are not changes
      expected[name] = {
        status: e.status,
        archived: e.archived,
        reason: e.reason,
        ...(e.recovery ? { recovery: e.recovery } : {}),
        ...(e.recovered ? { recovered: e.recovered } : {}),
      };
    }
    expect(reported).toEqual(expected);
  });

  it('leaves bodies, meta, edges and bindings exactly as it found them', async () => {
    const fixture = await buildLegacyBranch();
    const before = await readFile(join(fixture.dataDir, fixture.files.get('feature-idea')!), 'utf8');
    await migrateBranch(fixture.dataDir, fixture.branch, { overrides: overridesFor(fixture) });
    const after = await readFile(join(fixture.dataDir, fixture.files.get('feature-idea')!), 'utf8');
    expect(before).toContain('status: idea');
    expect(after).toContain('status: todo');
    // Everything below the frontmatter is byte-identical.
    expect(after.split('---\n')[2]).toBe(before.split('---\n')[2]);
  });

  it('never rewrites a node whose status its type already declares', async () => {
    const fixture = await buildLegacyBranch();
    const file = fixture.files.get('feature-active')!;
    const before = await readFile(join(fixture.dataDir, file), 'utf8');
    const result = await migrateBranch(fixture.dataDir, fixture.branch, {
      overrides: overridesFor(fixture),
    });
    expect(await readFile(join(fixture.dataDir, file), 'utf8')).toBe(before);
    const touched = await git(fixture.dataDir, 'show', '--name-only', '--format=', 'HEAD');
    expect(touched).not.toContain(file);
  });

  /**
   * The migration does not guess. A status nobody's vocabulary declares is a
   * node someone typed wrong, and it was a reported problem before the
   * migration ran; making it a plausible-looking `todo` would bury that.
   */
  it('leaves a status no vocabulary declares alone, and says so', async () => {
    const fixture = await buildLegacyBranch();
    const result = await migrateBranch(fixture.dataDir, fixture.branch, {
      overrides: overridesFor(fixture),
    });
    const file = fixture.files.get('typo')!;
    expect(result.untouched.map((entry) => entry.file)).toContain(file);
    expect(result.warnings.join('\n')).toMatch(/carries status 'wip'/);
    expect(await readFile(join(fixture.dataDir, file), 'utf8')).toContain('status: wip');
  });
});

// ── one commit, twice is nothing ───────────────────────────────────────

describe('the migration commit', () => {
  it('is exactly one commit', async () => {
    const fixture = await buildLegacyBranch();
    const before = Number(await git(fixture.dataDir, 'rev-list', '--count', 'HEAD'));
    const result = await migrateBranch(fixture.dataDir, fixture.branch, {
      overrides: overridesFor(fixture),
    });
    const after = Number(await git(fixture.dataDir, 'rev-list', '--count', 'HEAD'));
    expect(after - before).toBe(1);
    expect(await headSha(fixture.dataDir)).toBe(result.commit);
    const subject = await git(fixture.dataDir, 'log', '-1', '--format=%s');
    expect(subject).toMatch(/^migrate: two-layer taxonomy, archived as a flag \(format 1 → 2\)$/);
    // Config, nodes and the stamp move together or not at all.
    const touched = (await git(fixture.dataDir, 'show', '--name-only', '--format=', 'HEAD')).split('\n');
    expect(touched).toContain('config.yml');
    expect(touched).toContain('manifest.json');
    expect(touched).toContain(MIGRATION_RECORD_FILE);
    expect(touched.filter((file) => file.startsWith('nodes/')).length).toBe(result.changes.length);
  });

  it('running it twice does nothing at all', async () => {
    const fixture = await buildLegacyBranch();
    const overrides = overridesFor(fixture);
    await migrateBranch(fixture.dataDir, fixture.branch, { overrides });
    const sha = await headSha(fixture.dataDir);

    const again = await migrateBranch(fixture.dataDir, fixture.branch, { overrides });
    expect(again.noop).toBe(true);
    expect(again.commit).toBeNull();
    expect(again.changes).toEqual([]);
    expect(await headSha(fixture.dataDir)).toBe(sha);
    expect(await git(fixture.dataDir, 'status', '--porcelain')).toBe('');
  });

  /**
   * The second run must be a no-op even with no override table, or the cutover
   * has a footgun: `living` would fall back to the mechanical `filed` and the
   * living documents would be quietly re-filed by anyone who re-ran the tool.
   */
  it('is a no-op on a migrated branch even without the override table', async () => {
    const fixture = await buildLegacyBranch();
    await migrateBranch(fixture.dataDir, fixture.branch, { overrides: overridesFor(fixture) });
    const sha = await headSha(fixture.dataDir);
    const again = await migrateBranch(fixture.dataDir, fixture.branch);
    expect(again.noop).toBe(true);
    expect(await headSha(fixture.dataDir)).toBe(sha);
    const nodes = await readNodes(fixture.dataDir);
    expect(nodes.get(fixture.ids.get('doc-living')!)!.status).toBe('living');
  });

  it('a dry run writes nothing and reports what the real one would do', async () => {
    const fixture = await buildLegacyBranch();
    const overrides = overridesFor(fixture);
    const sha = await headSha(fixture.dataDir);
    const dry = await migrateBranch(fixture.dataDir, fixture.branch, { overrides, dryRun: true });
    expect(dry.commit).toBeNull();
    expect(dry.noop).toBe(false);
    expect(await headSha(fixture.dataDir)).toBe(sha);
    expect(await git(fixture.dataDir, 'status', '--porcelain')).toBe('');

    const real = await migrateBranch(fixture.dataDir, fixture.branch, { overrides });
    expect(real.changes).toEqual(dry.changes);
  });

  it('refuses to start on a worktree with uncommitted edits', async () => {
    const fixture = await buildLegacyBranch();
    await writeFile(join(fixture.dataDir, 'nodes', 'stray.md'), 'not a node');
    await expect(migrateBranch(fixture.dataDir, fixture.branch)).rejects.toThrow(
      /uncommitted changes/,
    );
  });
});

// ── the override table ─────────────────────────────────────────────────

describe('the override table', () => {
  it('is data, and it wins over both the mechanical default and the fallback', async () => {
    const fixture = await buildLegacyBranch();
    // Written as a file, parsed as data — nothing about these two nodes is
    // known to the tool's code.
    const path = join(await tempDir('ork-overrides-'), 'overrides.yml');
    await writeFile(
      path,
      `# the living documents\noverrides:\n  ${fixture.ids.get('doc-living')}: living\n  ${fixture.ids.get('arch-override')}: done\n`,
    );
    const overrides = await readOverrides(path);
    const result = await migrateBranch(fixture.dataDir, fixture.branch, { overrides });

    const nodes = await readNodes(fixture.dataDir);
    // doc-living and doc-done arrive identically; only the table separates them.
    expect(nodes.get(fixture.ids.get('doc-living')!)!.status).toBe('living');
    expect(nodes.get(fixture.ids.get('doc-done')!)!.status).toBe('filed');
    // arch-override would have taken the feature fallback, `dropped`.
    expect(nodes.get(fixture.ids.get('arch-override')!)!.status).toBe('done');
    expect(nodes.get(fixture.ids.get('arch-fallback-feature')!)!.status).toBe('dropped');
    // And the flag is still set: an override names a status, not visibility.
    expect(nodes.get(fixture.ids.get('arch-override')!)!.archived).toBe(true);
    expect(result.overrides).toEqual(overrides);
  });

  it('reads a bare mapping too, and JSON, since JSON is YAML', async () => {
    const dir = await tempDir('ork-overrides-');
    const bare = join(dir, 'bare.yml');
    await writeFile(bare, '01JZZZZZZZZZZZZZZZZZZZZZZZ: living\n');
    expect(await readOverrides(bare)).toEqual({ '01JZZZZZZZZZZZZZZZZZZZZZZZ': 'living' });
    const json = join(dir, 'table.json');
    await writeFile(json, '{"overrides":{"01JZZZZZZZZZZZZZZZZZZZZZZZ":"filed"}}');
    expect(await readOverrides(json)).toEqual({ '01JZZZZZZZZZZZZZZZZZZZZZZZ': 'filed' });
  });

  /**
   * A hand-written table's one failure mode is a mistyped id that silently
   * does nothing — and it would do nothing on the run that matters, against
   * the branch that only gets migrated once.
   */
  it('refuses an id that is not on the branch, before writing anything', async () => {
    const fixture = await buildLegacyBranch();
    const sha = await headSha(fixture.dataDir);
    await expect(
      migrateBranch(fixture.dataDir, fixture.branch, {
        overrides: { '01JZZZZZZZZZZZZZZZZZZZZZZZ': 'living' },
      }),
    ).rejects.toThrow(/no such node/);
    expect(await headSha(fixture.dataDir)).toBe(sha);
  });

  it('refuses a status the node’s type does not declare, and lists the legal ones', async () => {
    const fixture = await buildLegacyBranch();
    await expect(
      migrateBranch(fixture.dataDir, fixture.branch, {
        overrides: { [fixture.ids.get('doc-done')!]: 'ruled' },
      }),
    ).rejects.toThrow(/'ruled' is not a status of type 'doc' — one of planned \| draft \| living \| filed \| retired/);
  });

  it('writes down what it inferred, beside the table it was given', async () => {
    const fixture = await buildLegacyBranch();
    await migrateBranch(fixture.dataDir, fixture.branch, { overrides: overridesFor(fixture) });
    const record = YAML.parse(await readFile(join(fixture.dataDir, MIGRATION_RECORD_FILE), 'utf8'));
    expect(record.format).toEqual({ from: 1, to: TAXONOMY_FORMAT });
    expect(record.overrides).toEqual(overridesFor(fixture));
    // Every archived node, with the path its status came back by — the part of
    // the result that is inference rather than fact.
    const sources = Object.values(record.recovered as Record<string, { source: string }>).map(
      (entry) => entry.source,
    );
    expect(sources.filter((source) => source === 'subject')).toHaveLength(1);
    expect(sources.filter((source) => source === 'blob')).toHaveLength(1);
    expect(sources.filter((source) => source === 'fallback')).toHaveLength(5);
    expect(record.recovered[fixture.ids.get('arch-blob')!]).toEqual({
      type: 'doc',
      source: 'blob',
      was: 'done',
      status: 'filed',
    });
  });
});

// ── the format stamp ───────────────────────────────────────────────────

describe('the format gate', () => {
  /**
   * This conversion's target is 2 and stays 2, whatever the current format
   * becomes: "the existing format-1 to format-2 conversion remains an ordered
   * earlier conversion, never a reinterpretation of format 1 as 3"
   * (specification `01M21RJYQP`, decision 9). The bounds asserted here are
   * therefore the *taxonomy* build's, not this build's.
   */
  it('refuses an unmigrated branch under the taxonomy bounds, and accepts it after', async () => {
    const fixture = await buildLegacyBranch();
    const stampOf = async (): Promise<unknown> =>
      JSON.parse(await readFile(join(fixture.dataDir, 'manifest.json'), 'utf8')).format;

    expect(await stampOf()).toBe(1);
    expect(() => assertFormatSupported(1, 2, 2)).toThrow(OrkFormatError);
    expect(() => assertFormatSupported(1, 2, 2)).toThrow(
      'data branch format is 1, this build expects 2 — migrate first',
    );

    await migrateBranch(fixture.dataDir, fixture.branch, { overrides: overridesFor(fixture) });

    const stamp = await stampOf();
    expect(stamp).toBe(TAXONOMY_FORMAT);
    expect(() => assertFormatSupported(stamp, 2, 2)).not.toThrow();
  });

  it('opens a branch through the door the gate cannot close', async () => {
    // `openUnchecked` is what makes `ork migrate` runnable at all once the
    // floor rises past the branch's stamp.
    const fixture = await buildLegacyBranch();
    const store = await OrkStore.openUnchecked(fixture.repo);
    expect(store.format).toBe(1);
    expect(store.dataDir).toBe(fixture.dataDir);
  });

  it('keeps any other key the manifest carries', async () => {
    const fixture = await buildLegacyBranch();
    await writeFile(
      join(fixture.dataDir, 'manifest.json'),
      JSON.stringify({ format: 1, repo: 'somebody else’s note' }) + '\n',
    );
    await commit(fixture.dataDir, 'chore: a manifest with more in it');
    await migrateBranch(fixture.dataDir, fixture.branch, { overrides: overridesFor(fixture) });
    const manifest = JSON.parse(await readFile(join(fixture.dataDir, 'manifest.json'), 'utf8'));
    expect(manifest).toEqual({ format: TAXONOMY_FORMAT, repo: 'somebody else’s note' });
  });
});

// ── the config flip ────────────────────────────────────────────────────

describe('the config flip', () => {
  it('replaces the type rules with the seed taxonomy', async () => {
    const fixture = await buildLegacyBranch();
    await migrateBranch(fixture.dataDir, fixture.branch, { overrides: overridesFor(fixture) });
    const config = parseConfig(await readFile(join(fixture.dataDir, 'config.yml'), 'utf8'));
    const seed = parseConfig(DEFAULT_CONFIG_YML);
    for (const type of Object.keys(seed.types)) {
      expect(statusNames(type, config), type).toEqual(statusNames(type, seed));
    }
    // The two new types arrive with the flip; nothing on the branch had them.
    expect(config.types.bug).toBeDefined();
    expect(config.types.spike).toBeDefined();
    expect(config.types.decision?.freezeAtTerminal).toBe(true);
    expect(config.types.feature?.actionable).toBe(true);
  });

  it('keeps the chips lists and the repo’s own type and edge', async () => {
    const fixture = await buildLegacyBranch();
    const result = await migrateBranch(fixture.dataDir, fixture.branch, {
      overrides: overridesFor(fixture),
    });
    const text = await readFile(join(fixture.dataDir, 'config.yml'), 'utf8');
    const config = parseConfig(text);
    expect(config.types.feature?.chips).toEqual(['claimed', 'ticket']);
    expect(config.types.decision?.chips).toEqual(['ticket', 'claimed', 'hitl']);
    expect(config.edgeTypes).toEqual(['relates', 'implements', 'supersedes', 'blocks', 'duplicates']);
    // The repo's own type survives with its own keys, plus the vocabulary it
    // was speaking implicitly all along.
    expect(config.types.experiment?.worktree).toBe(true);
    expect(config.types.experiment?.contextWeight).toBe(0.5);
    expect(statusNames('experiment', config)).toEqual(['todo', 'active', 'done', 'dropped']);
    expect(result.warnings.join('\n')).toMatch(/types\.experiment is not part of the seed taxonomy/);
    // And the seed's own explanation of the two layers comes with it.
    expect(text).toContain('todo | active | done | dropped');
  });

  it('names every key it replaced, so none goes silently', async () => {
    const fixture = await buildLegacyBranch();
    const result = await migrateBranch(fixture.dataDir, fixture.branch, {
      overrides: overridesFor(fixture),
    });
    expect(result.warnings.join('\n')).toContain('types.feature.owner');
    // `freezeAtDone` is not a lost setting — it is `freezeAtTerminal` under its
    // old name, and the seed's decision entry already carries it.
    expect(result.warnings.join('\n')).not.toContain('freezeAtDone');
  });

  it('writes the prompt a newly configured type would otherwise not find', async () => {
    const fixture = await buildLegacyBranch();
    const result = await migrateBranch(fixture.dataDir, fixture.branch, {
      overrides: overridesFor(fixture),
    });
    // `spike` arrives with the flip and its session profile names spike.md.
    expect(result.addedPrompts).toEqual(['spike.md']);
    const prompt = await readFile(join(fixture.dataDir, 'prompts', 'spike.md'), 'utf8');
    expect(prompt).toContain('thrown away');
  });

  it('never overwrites a prompt the repo has edited', async () => {
    const fixture = await buildLegacyBranch();
    await writeFile(join(fixture.dataDir, 'prompts', 'feature.md'), 'our own feature prompt\n');
    await commit(fixture.dataDir, 'chore: our own prompt');
    await migrateBranch(fixture.dataDir, fixture.branch, { overrides: overridesFor(fixture) });
    expect(await readFile(join(fixture.dataDir, 'prompts', 'feature.md'), 'utf8')).toBe(
      'our own feature prompt\n',
    );
  });
});

// ── the pieces, on their own ───────────────────────────────────────────

describe('mergeConfig', () => {
  it('is a fixpoint: merging the seed into itself changes nothing', () => {
    const merged = mergeConfig(DEFAULT_CONFIG_YML);
    expect(merged.text).toBe(DEFAULT_CONFIG_YML);
    expect(merged.dropped).toEqual([]);
    expect(merged.adopted).toEqual([]);
  });

  it('is a fixpoint on its own output, which is what makes a second run free', () => {
    const once = mergeConfig(LEGACY_CONFIG);
    const twice = mergeConfig(once.text);
    expect(twice.text).toBe(once.text);
  });

  it('gives a repo-local type the same vocabulary the seed gives its work types', () => {
    const config = parseConfig(mergeConfig(LEGACY_CONFIG).text);
    const seed = parseConfig(DEFAULT_CONFIG_YML);
    expect(config.types.experiment?.statuses).toEqual(seed.types.feature?.statuses);
  });

  it('translates the deprecated freeze key on a repo-local type', () => {
    const local = LEGACY_CONFIG.replace(
      '  experiment:\n',
      '  experiment:\n    freezeAtDone: true\n',
    );
    const text = mergeConfig(local).text;
    expect(text).toContain('freezeAtTerminal');
    expect(text.split('experiment:')[1]).not.toContain('freezeAtDone');
  });
});

describe('reading a status out of history', () => {
  const id = '01KZZ2271J5T4VTD1K1TCH4WJY';
  const other = '01KZZ225AQ1JSV7XCSVFR80W06';

  it('reads the transition subjects the store has always written', () => {
    const timeline = statusTimeline([
      `node: create ${id} some-ticket`,
      `node: status ${id} → active`,
      `node: status ${other} → done`,
      `node: status ${id} → done`,
      `node: status ${id} → archived`,
    ]);
    expect(timeline.get(id)).toEqual(['active', 'done', 'archived']);
    expect(preArchiveStatus(timeline.get(id))).toBe('done');
  });

  /** The form the archived-as-a-flag build writes, which keeps the status. */
  it('reads the newer archive and restore subjects', () => {
    const timeline = statusTimeline([
      `node: archive ${id} (status ruled)`,
      `node: restore ${id} (status ruled)`,
      `node: status ${id} → archived`,
    ]);
    expect(preArchiveStatus(timeline.get(id))).toBe('ruled');
  });

  it('reads the status a retype translated', () => {
    const timeline = statusTimeline([
      `node: retype ${id} → doc (status active → draft)`,
      `node: status ${id} → archived`,
    ]);
    expect(preArchiveStatus(timeline.get(id))).toBe('draft');
  });

  it('answers nothing when the log never said, and skips a re-archiving', () => {
    expect(preArchiveStatus(undefined)).toBeUndefined();
    expect(preArchiveStatus(['archived'])).toBeUndefined();
    expect(preArchiveStatus(['active', 'archived', 'archived'])).toBe('active');
  });
});

describe('the mapping rules on their own', () => {
  const config = parseConfig(DEFAULT_CONFIG_YML);

  it('maps every old name into every type’s own vocabulary', () => {
    const table: Record<string, [string, string, string]> = {
      // type: [idea, active, done]
      feature: ['todo', 'active', 'done'],
      bug: ['todo', 'active', 'done'],
      spike: ['todo', 'active', 'done'],
      research: ['todo', 'active', 'done'],
      group: ['todo', 'active', 'done'],
      decision: ['proposed', 'deciding', 'ruled'],
      doc: ['planned', 'draft', 'filed'],
      session: ['closed', 'closed', 'closed'],
    };
    for (const [type, expected] of Object.entries(table)) {
      expect(
        ['idea', 'active', 'done'].map((status) => mapStatus(type, status, config)),
        type,
      ).toEqual(expected);
    }
  });

  it('leaves a name the type already declares exactly as it is', () => {
    for (const type of Object.keys(config.types)) {
      for (const name of statusNames(type, config)) {
        expect(mapStatus(type, name, config), `${type}/${name}`).toBe(name);
      }
    }
  });

  it('declines to map a name no vocabulary knows', () => {
    expect(mapStatus('feature', 'wip', config)).toBeUndefined();
  });

  it('falls back per type when history cannot say what was archived', () => {
    const fallbacks = Object.fromEntries(
      Object.keys(config.types).map((type) => [type, archiveFallback(type, config)]),
    );
    expect(fallbacks).toEqual({
      feature: 'dropped',
      bug: 'dropped',
      spike: 'dropped',
      research: 'dropped',
      group: 'dropped',
      decision: 'moot',
      // Filed away, not repudiated.
      doc: 'filed',
      diagram: 'retired',
      // The only status it has ever had.
      session: 'closed',
    });
  });

  it('only ever produces a status the type declares', () => {
    for (const type of Object.keys(config.types)) {
      const legal = statusNames(type, config);
      expect(legal, type).toContain(archiveFallback(type, config));
      for (const status of ['idea', 'active', 'done']) {
        expect(legal, `${type}/${status}`).toContain(mapStatus(type, status, config));
      }
    }
  });
});
