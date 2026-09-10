import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { MANIFEST_FORMAT } from './defaults.js';
import { parseNodeFile } from './fm.js';
import { directGit, type GitSeam } from './git.js';
import { blobId, parseLsTree, treeIdOfFiles, type FlatEntry } from './gitObjects.js';
import { spliceMetaKeys } from './splice.js';
import { CLAIM_KEY, CLAIM_TOKEN_KEY, OrkError } from './types.js';

/**
 * The format-3 graph conversion: one auditable commit that clears every legacy
 * claim, removes the presentation keys that became machine-local state, and
 * stamps format 3.
 *
 * It is a separate module from `migrate.ts` on purpose. That one is the
 * taxonomy conversion, format 1 → 2, and it "remains an ordered earlier
 * conversion, never a reinterpretation of format 1 as 3" (specification
 * `01M21RJYQP`, decision 9). Two conversions, two tools, and a format-1 branch
 * runs them in order.
 *
 * It also differs from that one in three ways that are the whole of decision
 * 9's care:
 *
 * - **The transformation is recorded before it is applied.** The plan carries
 *   the expected result tree hash, every file's before and after hash, and the
 *   marker the commit will carry. That record is what lets a resume recognize
 *   a conversion that finished while its checkpoint was being lost, "and not
 *   repeat claim clearing on subsequently created work".
 * - **The write is a splice, not a serialization.** Claims are cleared on
 *   frozen and app-authored nodes alike, so the privilege is real, and the
 *   price of it is that nothing else in those files may move — body bytes,
 *   every other frontmatter value, IDs, status and history all stay.
 * - **A failure preserves the files.** "Never reuse the existing migrator's
 *   unconditional reset/clean rollback; ambiguity preserves current files for
 *   recovery." There is no `reset --hard` in this module.
 */

/** The migrated presentation keys: what `layout/main.json` stops carrying. */
export const MIGRATED_PRESENTATION_KEYS: readonly string[] = [
  // Graph presentation: view mode and tree direction.
  'view',
  // The node panel's width — the split between canvas and panel.
  'split',
  // The activity drawer's visibility.
  'activity',
  // The terminal pane's width.
  'terminal',
  // The rail's auto/collapsed mode.
  'rail',
];

/** The one layout document that ever held preferences. */
export const LEGACY_PREFERENCES_DOCUMENT = 'layout/main.json';

/** Conversion refused because the input holds something it may not discard. */
export const ORK_MIGRATE_BLOCKED = 'ORK_MIGRATE_BLOCKED';

/** What the conversion did to one node file. */
export interface NodeConversion {
  file: string;
  id: string;
  /** The metadata keys spliced out, in file order. */
  removed: string[];
  /** SHA-256 of the file's bytes before and after. */
  before: string;
  after: string;
}

/** A layout document the conversion did not migrate, and why. */
export interface RetainedDocument {
  file: string;
  reason: string;
}

/** One file the commit writes, or removes. */
export interface Format3Write {
  file: string;
  content: string;
}

export interface Format3Plan {
  dataDir: string;
  branch: string;
  format: { from: unknown; to: number };
  /** The data-branch head this plan was computed against. */
  head: string;
  nodes: NodeConversion[];
  /** Layout documents left exactly as they are, recorded so the verifier expects them. */
  retainedUnmigrated: RetainedDocument[];
  writes: Format3Write[];
  /** Files the commit deletes: an emptied legacy preferences document. */
  removals: string[];
  /**
   * The tree the migration commit must produce, computed from the source tree
   * and the planned writes without touching anything.
   *
   * Null only where the repository's object format is not SHA-1, in which case
   * verification falls back to the exact diff and says so rather than
   * recording a hash it did not compute.
   */
  expectedTree: string | null;
  /** The trailer the migration commit carries, and a resume looks for. */
  marker: string;
  noop: boolean;
}

export interface Format3Result extends Format3Plan {
  /** The one commit, or null for a dry run and for a branch already at 3. */
  commit: string | null;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The commit's marker, and the reason it is a trailer rather than a subject
 * convention.
 *
 * A resume asks "did this exact conversion already commit?", and it has to
 * answer from the repository alone. A trailer naming the migration ID is a
 * fact in the commit message that no ordinary write produces and no rebase
 * rewrites away, so `git log --grep` finds it and the tree hash confirms it.
 */
export function migrationMarker(migrationId: string): string {
  return `Ork-Migration: ${migrationId}`;
}

/** The `nodes/` files, in stable order. */
async function nodeFiles(dataDir: string): Promise<string[]> {
  const entries = await readdir(join(dataDir, 'nodes'), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => `nodes/${entry.name}`)
    .sort();
}

/**
 * Is this metadata's `claimToken` a claim this build understands?
 *
 * "`claimToken` is a reserved format-3 field; legacy input already containing
 * that field without an understood claim shape blocks conversion rather than
 * silently discarding unrelated data" (decision 5).
 *
 * An understood claim is the shape this build's own `claim` writes: an owner
 * label beside a 256-bit lowercase-hex token. Anything else under that key —
 * a token with no owner, a token that is not a token, a mapping somebody used
 * the name for — is unrelated data, and discarding it is not a thing a
 * migration may decide on its own.
 */
export function understoodClaim(meta: Record<string, unknown>): boolean {
  const token = meta[CLAIM_TOKEN_KEY];
  if (token === undefined) return true;
  const owner = meta[CLAIM_KEY];
  if (typeof owner !== 'string' || owner === '') return false;
  return typeof token === 'string' && /^[0-9a-f]{64}$/.test(token);
}

/** The data branch must be clean before anything is computed from its files. */
async function assertClean(dataDir: string, seam: GitSeam): Promise<void> {
  const status = await seam.git(dataDir, 'status', '--porcelain');
  if (status.trim() !== '') {
    throw new OrkError(
      `the data worktree at ${dataDir} has uncommitted changes:\n${status}\n` +
        'the conversion stops here rather than committing work it did not plan. commit or ' +
        'discard those changes and run it again',
      ORK_MIGRATE_BLOCKED,
    );
  }
}

/**
 * Everything the conversion would do, computed without writing anything.
 *
 * The plan is the "exact permitted transformation" the fence and the backup
 * manifest record, so it is complete: every file that changes, its content,
 * its hashes, the documents deliberately left alone, and the tree the commit
 * must produce.
 */
export async function planFormat3(
  dataDir: string,
  branch: string,
  opts: { migrationId: string; seam?: GitSeam } = { migrationId: 'unknown' },
): Promise<Format3Plan> {
  const seam = opts.seam ?? directGit;
  await assertClean(dataDir, seam);
  const head = await seam.git(dataDir, 'rev-parse', 'HEAD');

  const manifestPath = join(dataDir, 'manifest.json');
  let manifestBefore: string;
  let manifest: Record<string, unknown>;
  try {
    manifestBefore = await readFile(manifestPath, 'utf8');
    manifest = JSON.parse(manifestBefore) as Record<string, unknown>;
  } catch {
    throw new OrkError(
      `${manifestPath} is missing or unreadable — this is not an ork data branch`,
      ORK_MIGRATE_BLOCKED,
    );
  }
  const fromFormat = manifest.format;
  if (typeof fromFormat !== 'number' || !Number.isInteger(fromFormat)) {
    throw new OrkError(
      `${manifestPath} carries no readable format stamp (${JSON.stringify(fromFormat)}) — ` +
        'this build will not guess what shape the data is in',
      ORK_MIGRATE_BLOCKED,
    );
  }
  if (fromFormat > MANIFEST_FORMAT) {
    throw new OrkError(
      `data branch is format ${fromFormat}, newer than this build's ${MANIFEST_FORMAT} — ` +
        'upgrade ork rather than converting backwards',
      ORK_MIGRATE_BLOCKED,
    );
  }
  if (fromFormat < 2) {
    throw new OrkError(
      `data branch is format ${fromFormat}: the taxonomy conversion has not run on it yet. ` +
        'run `ork migrate` first — format 1 goes to 2 and then to 3, in that order',
      ORK_MIGRATE_BLOCKED,
    );
  }

  // Already there: nothing to convert, and nothing that may be touched.
  //
  // This is a guard and not an optimization. The transformation below —
  // splicing every `claimed`/`claimToken` pair out of node frontmatter — is
  // *part of the format upgrade*: "clearing all legacy claimed metadata" is
  // what makes a format-2 branch's ownership records stop being mistaken for
  // format-3 ones. It is not an ongoing policy. Planning it against a branch
  // that is already at format 3 would clear live claims taken since the
  // conversion, which is exactly what decision 9 forbids a resume from doing:
  // "do not repeat claim clearing on subsequently created work".
  //
  // A resume that is genuinely mid-conversion never reaches here with a
  // format-3 branch. Before the graph commit the branch is still at its old
  // stamp; after it, the resume rebuilds its plan from the immutable
  // inventory and never re-plans from disk at all.
  if (fromFormat === MANIFEST_FORMAT) {
    return {
      dataDir,
      branch,
      format: { from: fromFormat, to: MANIFEST_FORMAT },
      head,
      nodes: [],
      retainedUnmigrated: [],
      writes: [],
      removals: [],
      expectedTree: await treeOf(dataDir, head, seam),
      marker: migrationMarker(opts.migrationId),
      noop: true,
    };
  }

  const writes: Format3Write[] = [];
  const removals: string[] = [];
  const nodes: NodeConversion[] = [];
  const blocked: string[] = [];

  for (const file of await nodeFiles(dataDir)) {
    const raw = await readFile(join(dataDir, file), 'utf8');
    let parsed;
    try {
      parsed = parseNodeFile(raw);
    } catch (err) {
      // A node file this build cannot parse is not one it may rewrite, and it
      // is not one it may skip either: the graph it is about to publish would
      // contain it.
      blocked.push(`${file} does not parse (${(err as Error).message})`);
      continue;
    }
    const meta = (parsed.fm.meta ?? {}) as Record<string, unknown>;
    if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) continue;
    if (!understoodClaim(meta)) {
      blocked.push(
        `${file} carries a '${CLAIM_TOKEN_KEY}' this build does not recognize as a claim ` +
          `(${JSON.stringify(meta[CLAIM_TOKEN_KEY])}). ${CLAIM_TOKEN_KEY} is a reserved ` +
          'format-3 field and unrelated data under that name is not the conversion\'s to discard',
      );
      continue;
    }
    const outcome = spliceMetaKeys(raw, [CLAIM_KEY, CLAIM_TOKEN_KEY]);
    if (outcome === null) continue;

    // The splice, checked against its own promise. Every value but the removed
    // keys must come back identical, and the body must come back byte for
    // byte — proven here, per file, before any of it is written.
    const after = parseNodeFile(outcome.text);
    if (after.body !== parsed.body) {
      blocked.push(`${file}: the splice would have changed the body — refusing to write it`);
      continue;
    }
    const expected: Record<string, unknown> = { ...parsed.fm };
    const expectedMeta = { ...meta };
    for (const key of outcome.removed) delete expectedMeta[key];
    if (Object.keys(expectedMeta).length === 0) delete expected.meta;
    else expected.meta = expectedMeta;
    if (JSON.stringify(after.fm) !== JSON.stringify(expected)) {
      blocked.push(`${file}: the splice would have changed frontmatter it was not asked to touch`);
      continue;
    }

    writes.push({ file, content: outcome.text });
    nodes.push({
      file,
      id: String(parsed.fm.id ?? ''),
      removed: [...outcome.removed],
      before: sha256(raw),
      after: sha256(outcome.text),
    });
  }

  // The layout directory: one document is migrated, every other is retained
  // unchanged and recorded, so the exact-diff verifier expects it rather than
  // reading it as unrecognized partial state.
  const retainedUnmigrated: RetainedDocument[] = [];
  const layoutEntries = await readdir(join(dataDir, 'layout'), { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of layoutEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue;
    const file = `layout/${entry.name}`;
    if (file === LEGACY_PREFERENCES_DOCUMENT) continue;
    if (entry.name === '.gitkeep') continue;
    retainedUnmigrated.push({
      file,
      reason:
        'a stale per-canvas position document from a build that predates computed layout. no ' +
        'current writer reads or writes it and no node positions are imported',
    });
  }

  const prefsPath = join(dataDir, LEGACY_PREFERENCES_DOCUMENT);
  const prefsRaw = await readFile(prefsPath, 'utf8').catch(() => null);
  if (prefsRaw !== null) {
    let document: unknown;
    try {
      document = JSON.parse(prefsRaw);
    } catch {
      blocked.push(
        `${LEGACY_PREFERENCES_DOCUMENT} is not readable JSON: malformed present input fails ` +
          'conversion rather than being discarded',
      );
      document = null;
    }
    if (typeof document === 'object' && document !== null && !Array.isArray(document)) {
      const kept: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(document as Record<string, unknown>)) {
        if (MIGRATED_PRESENTATION_KEYS.includes(key)) continue;
        kept[key] = value;
      }
      if (Object.keys(kept).length === 0) {
        // "Remove an empty legacy layout document."
        removals.push(LEGACY_PREFERENCES_DOCUMENT);
      } else {
        const next = JSON.stringify(kept, null, 2) + '\n';
        if (next !== prefsRaw) writes.push({ file: LEGACY_PREFERENCES_DOCUMENT, content: next });
        retainedUnmigrated.push({
          file: LEGACY_PREFERENCES_DOCUMENT,
          reason: `unknown layout keys retained unchanged: ${Object.keys(kept).join(', ')}`,
        });
      }
    }
  }

  if (blocked.length > 0) {
    throw new OrkError(
      `this repository cannot be converted to format ${MANIFEST_FORMAT} as it stands:\n` +
        blocked.map((line) => `  - ${line}`).join('\n') +
        '\nnothing was written. resolve these and run the conversion again',
      ORK_MIGRATE_BLOCKED,
    );
  }

  // Every key the manifest carries is somebody's; only the stamp is ours.
  const manifestText = JSON.stringify({ ...manifest, format: MANIFEST_FORMAT }) + '\n';
  if (manifestText !== manifestBefore) {
    writes.push({ file: 'manifest.json', content: manifestText });
  }

  const noop = writes.length === 0 && removals.length === 0;
  const expectedTree = noop
    ? await treeOf(dataDir, head, seam)
    : await expectedTreeOf(dataDir, head, writes, removals, seam);

  return {
    dataDir,
    branch,
    format: { from: fromFormat, to: MANIFEST_FORMAT },
    head,
    nodes,
    retainedUnmigrated,
    writes,
    removals,
    expectedTree,
    marker: migrationMarker(opts.migrationId),
    noop,
  };
}

/** The tree a commit points at, or null when the object format is not SHA-1. */
async function treeOf(dataDir: string, commit: string, seam: GitSeam): Promise<string | null> {
  if (!(await isSha1(dataDir, seam))) return null;
  return seam.git(dataDir, 'rev-parse', `${commit}^{tree}`);
}

async function isSha1(dataDir: string, seam: GitSeam): Promise<boolean> {
  // Older Git has no `--show-object-format`; its default was always SHA-1.
  const format = await seam.git(dataDir, 'rev-parse', '--show-object-format').catch(() => 'sha1');
  return format.trim() === 'sha1';
}

/**
 * The tree the migration commit will produce, computed from the source tree
 * and the planned writes.
 *
 * No index, no staging, no worktree mutation — see `gitObjects.ts` for why
 * that matters. What comes back is a hash a later `git rev-parse HEAD^{tree}`
 * either equals or does not, which is the strongest form the "exact permitted
 * transformation" record can take.
 */
async function expectedTreeOf(
  dataDir: string,
  head: string,
  writes: readonly Format3Write[],
  removals: readonly string[],
  seam: GitSeam,
): Promise<string | null> {
  if (!(await isSha1(dataDir, seam))) return null;
  const listing = await seam.git(dataDir, 'ls-tree', '-r', '-z', head);
  const files: Map<string, FlatEntry> = parseLsTree(listing);
  for (const write of writes) {
    const existing = files.get(write.file);
    files.set(write.file, { mode: existing?.mode ?? '100644', id: blobId(write.content) });
  }
  for (const file of removals) files.delete(file);
  return treeIdOfFiles(files);
}

/** The subject and body of the one auditable migration commit. */
export function format3CommitMessage(plan: Format3Plan): [string, string] {
  const cleared = plan.nodes.length;
  const tokens = plan.nodes.filter((node) => node.removed.includes(CLAIM_TOKEN_KEY)).length;
  const subject = `migrate: graph format ${plan.format.from} → ${plan.format.to} (claims cleared, presentation moved to local state)`;
  const body = [
    `${cleared} nodes had a legacy claim cleared, ${tokens} of them carrying a claim token.`,
    'Each was a narrow frontmatter splice: body bytes, node IDs, status, history and every',
    'other frontmatter value are unchanged.',
    '',
    plan.removals.includes(LEGACY_PREFERENCES_DOCUMENT)
      ? `${LEGACY_PREFERENCES_DOCUMENT} held only migrated presentation keys and was removed;`
      : `${LEGACY_PREFERENCES_DOCUMENT}'s migrated presentation keys were removed;`,
    'the window arrangement is machine-local state from format 3 onward.',
    `${plan.retainedUnmigrated.length} layout documents are retained unmigrated, byte-identical.`,
    '',
    `Source head ${plan.head}.`,
    plan.expectedTree === null
      ? 'Expected result tree: not recorded (this repository is not on SHA-1 objects).'
      : `Expected result tree ${plan.expectedTree}.`,
    '',
    plan.marker,
  ].join('\n');
  return [subject, body];
}

/**
 * Apply the plan: write every file, remove what the plan removes, commit once.
 *
 * The head and the worktree are revalidated immediately before the write —
 * "revalidate the captured head, fingerprint, manifest, and clean worktree
 * immediately before applying the durably recorded expected transformation" —
 * because a plan is computed under the repository lock and applied under it,
 * and the one thing a lock does not exclude is the operator's own `git`.
 *
 * There is no rollback. A failure here leaves the worktree exactly as the
 * failure left it, for an operator to look at: "ambiguity preserves current
 * files for recovery".
 */
export async function applyFormat3(
  plan: Format3Plan,
  opts: { seam?: GitSeam } = {},
): Promise<string | null> {
  if (plan.noop) return null;
  const seam = opts.seam ?? directGit;
  const { dataDir } = plan;
  await assertClean(dataDir, seam);
  const head = await seam.git(dataDir, 'rev-parse', 'HEAD');
  if (head !== plan.head) {
    throw new OrkError(
      `the data branch moved while this conversion was being prepared: it was planned against ` +
        `${plan.head} and is now at ${head}. nothing was written — plan it again`,
      ORK_MIGRATE_BLOCKED,
    );
  }

  for (const write of plan.writes) {
    const path = join(dataDir, write.file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, write.content, 'utf8');
  }
  for (const file of plan.removals) {
    await rm(join(dataDir, file), { force: true });
  }
  const identity = (await seam.gitOk(dataDir, 'config', 'user.email'))
    ? []
    : ['-c', 'user.name=ork', '-c', 'user.email=ork@localhost'];
  const [subject, body] = format3CommitMessage(plan);
  await seam.git(dataDir, 'add', '-A');
  await seam.git(dataDir, ...identity, 'commit', '--quiet', '--no-verify', '-m', subject, '-m', body);
  return seam.git(dataDir, 'rev-parse', 'HEAD');
}

/** What the verifier found: the commit is the planned one, or it is not. */
export interface Format3Verification {
  ok: boolean;
  /** The commit that was verified. */
  commit: string;
  /** The tree it produced. */
  tree: string | null;
  /** Every way the result differs from the plan; empty when `ok`. */
  problems: string[];
}

/**
 * Exact-diff verification: does this commit hold exactly the transformation
 * the plan recorded, and nothing else?
 *
 * Two independent checks, because they fail differently. The **tree hash** is
 * the whole result in one comparison and catches anything at all that moved.
 * The **name-status diff** is what says *which* file moved when the hash
 * disagrees, and it is also the check that still works on a repository whose
 * object format this build cannot hash.
 */
export async function verifyFormat3(
  plan: Format3Plan,
  commit: string,
  opts: { seam?: GitSeam } = {},
): Promise<Format3Verification> {
  const seam = opts.seam ?? directGit;
  const { dataDir } = plan;
  const problems: string[] = [];
  const tree = await seam.git(dataDir, 'rev-parse', `${commit}^{tree}`).catch(() => null);
  if (plan.expectedTree !== null && tree !== plan.expectedTree) {
    problems.push(`result tree ${tree} is not the recorded ${plan.expectedTree}`);
  }
  const raw = await seam.git(dataDir, 'diff', '--name-status', '-z', plan.head, commit);
  const changed = new Map<string, string>();
  const fields = raw.split('\0').filter((field) => field !== '');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changed.set(fields[i + 1] as string, (fields[i] as string)[0] as string);
  }
  const expected = new Map<string, string>();
  for (const write of plan.writes) expected.set(write.file, 'M');
  for (const file of plan.removals) expected.set(file, 'D');
  for (const [file, status] of changed) {
    const want = expected.get(file);
    if (want === undefined) {
      problems.push(`${file} changed and the plan did not name it`);
    } else if (want !== status && !(want === 'M' && status === 'A')) {
      problems.push(`${file} is '${status}' and the plan expected '${want}'`);
    }
  }
  for (const [file, want] of expected) {
    if (!changed.has(file)) problems.push(`${file} was expected to be '${want}' and did not change`);
  }
  for (const retained of plan.retainedUnmigrated) {
    if (plan.writes.some((write) => write.file === retained.file)) continue;
    if (changed.has(retained.file)) {
      problems.push(`${retained.file} is recorded retained-unmigrated and it changed`);
    }
  }
  return { ok: problems.length === 0, commit, tree, problems };
}

/**
 * Has this exact conversion already committed?
 *
 * The resume question, and the reason the plan records a marker and a tree.
 * "If a graph commit completed before its journal update, verify its migration
 * marker and exact expected diff and record it; do not repeat claim clearing
 * on subsequently created work."
 *
 * So this looks for the marker in the history above the planned source head —
 * not only at `HEAD`, because work may have been committed on top of a
 * conversion whose journal entry was lost — and confirms the candidate by its
 * own recorded diff before believing it. Answering "no" wrongly would clear
 * claims a second time, over nodes created since; answering "yes" wrongly
 * would publish a conversion that never happened.
 */
export async function findCompletedConversion(
  plan: Format3Plan,
  opts: { seam?: GitSeam } = {},
): Promise<{ commit: string; verification: Format3Verification } | null> {
  const seam = opts.seam ?? directGit;
  const found = await seam
    .git(plan.dataDir, 'log', '--format=%H', `--grep=${plan.marker}`, '--fixed-strings', 'HEAD')
    .catch(() => '');
  for (const commit of found.split('\n').filter((line) => line !== '')) {
    const parent = await seam.git(plan.dataDir, 'rev-parse', `${commit}^`).catch(() => null);
    if (parent !== plan.head) continue;
    const verification = await verifyFormat3(plan, commit, { seam });
    if (verification.ok) return { commit, verification };
  }
  return null;
}

/** Plan and apply, which is what one repository's conversion is. */
export async function convertToFormat3(
  dataDir: string,
  branch: string,
  opts: { migrationId: string; seam?: GitSeam; dryRun?: boolean },
): Promise<Format3Result> {
  const plan = await planFormat3(dataDir, branch, opts);
  const commit = opts.dryRun ? null : await applyFormat3(plan, opts);
  return { ...plan, commit };
}
