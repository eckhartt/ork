import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as YAML from 'yaml';

import { parseConfig, type OrkConfig } from './config.js';
import { DEFAULT_CONFIG_YML, DEFAULT_PROMPTS, MANIFEST_FORMAT, TAXONOMY_FORMAT } from './defaults.js';
import { parseNodeFile, serializeNodeFile } from './fm.js';
import { git, gitOk } from './git.js';
import {
  LEGACY_ARCHIVED_STATUS,
  defaultStatus,
  statusCategory,
  statusNames,
  statusesOf,
  type StatusCategory,
} from './status.js';
import { OrkError, type NodeFrontmatter } from './types.js';
import { validateFrontmatter } from './validate.js';

/**
 * The taxonomy migration: one commit that moves a data branch from the flat
 * status list — `idea | active | done | archived` for every type — to the
 * two-layer taxonomy, where each type declares its own status names and
 * `archived` is a flag beside the status rather than instead of it.
 *
 * Three things happen in that one commit, because they are one change: every
 * node's status is restated in its type's own vocabulary, config.yml starts
 * carrying that vocabulary, and the manifest's format stamp rises so an old
 * binary refuses the new data instead of silently unfreezing every decision
 * whose status word it has never heard of.
 *
 * The delicate part is archiving. It used to overwrite the status, so the
 * outcome — finished, abandoned, replaced — was destroyed at the moment a node
 * was put away. Recovering it is the whole reason this is a tool and not a
 * `sed`: the pre-archive status is reconstructed from the branch's own history,
 * and where history cannot say, a per-type fallback answers and the answer is
 * written down in the migration record rather than left to look like fact.
 */

/** Where the migration writes down what it could not decide mechanically. */
export const MIGRATION_RECORD_FILE = `migrations/format-${TAXONOMY_FORMAT}-taxonomy.yml`;

/**
 * The vocabulary a type gets when the seed taxonomy has never heard of it — a
 * type some repo added for itself. The four category names, which is the
 * faithful translation of the flat list it was speaking: its `idea` nodes were
 * todo, its `done` nodes were done. Pinned against the seed's own work types by
 * test, so the two cannot drift.
 */
const WORK_VOCABULARY_YML = `- { name: todo,    category: todo }
- { name: active,  category: active }
- { name: done,    category: done }
- { name: dropped, category: dropped }
`;

/**
 * Which name a category resolves to when a type declares more than one.
 *
 * Only `doc` needs an entry: it names both `living` (current, still being
 * edited) and `filed` (a finished record) in the done category, and a document
 * that was merely marked `done` is a record. The living ones are the exceptions
 * — named one at a time, by someone who knows which they are, in the override
 * table.
 */
const CATEGORY_DEFAULTS: Record<string, Partial<Record<StatusCategory, string>>> = {
  doc: { done: 'filed' },
};

/**
 * Where an archived node lands when its pre-archive status cannot be recovered
 * from history at all.
 *
 * A work node put away with no recorded outcome was abandoned, so `dropped` is
 * the honest reading and the default. A document is the exception: archiving a
 * doc meant filing it away, never repudiating it, so it lands in the done
 * category (`filed`) rather than at `retired`.
 *
 * A type with no dropped-category name — a session record, which has only ever
 * had one status — falls through to its done-category name.
 */
const ARCHIVE_FALLBACK_CATEGORY: Record<string, StatusCategory> = { doc: 'done' };

/** How a pre-archive status was recovered, in the order the tool tries them. */
export type RecoverySource = 'subject' | 'blob' | 'fallback';

/** Why a node's new status is what it is. */
export type StatusReason =
  /** The override table named it. */
  | 'override'
  /** The type already declares the name the node carried; nothing to do. */
  | 'kept'
  /** Mapped by category into the type's own word for it. */
  | 'category'
  /** Archived-as-status: the pre-archive status came back out of history. */
  | 'recovered'
  /** Archived-as-status and history could not say: the per-type fallback. */
  | 'fallback';

export interface NodeChange {
  id: string;
  file: string;
  type: string;
  from: { status: string; archived: boolean };
  to: { status: string; archived: boolean };
  reason: StatusReason;
  /** Set for a node that was archived-as-status: where its outcome came from. */
  recovery?: RecoverySource;
  /** The pre-archive status as history recorded it, before category mapping. */
  recovered?: string;
}

export interface PlannedWrite {
  /** Path relative to the data worktree root. */
  file: string;
  content: string;
}

export interface MigrationPlan {
  dataDir: string;
  branch: string;
  format: { from: unknown; to: number };
  /** Every node whose file the migration rewrites. */
  changes: NodeChange[];
  /** Nodes left exactly as they are, and why — nothing here is rewritten. */
  untouched: { file: string; reason: string }[];
  /** Seed prompts the flipped config references and the branch does not have. */
  addedPrompts: string[];
  /** The override table as it was applied, after validation. */
  overrides: Record<string, string>;
  /** Every file the commit writes, content included: a dry run is this list. */
  writes: PlannedWrite[];
  configChanged: boolean;
  warnings: string[];
  /** Nothing on the branch would change — the migration has already run. */
  noop: boolean;
}

export interface MigrationResult extends MigrationPlan {
  /** The one commit, or null for a dry run and for an already-migrated branch. */
  commit: string | null;
}

export interface MigrateOptions {
  /** node id → the exact new status. Wins over everything mechanical. */
  overrides?: Record<string, string>;
  /** The seed taxonomy to flip to. Overridable so a test can pin the merge. */
  seedConfig?: string;
}

// ── the override table, as data ────────────────────────────────────────

/**
 * The override table is a file, never a branch in this module: the exceptions
 * are facts about one repo's graph, not about the taxonomy.
 *
 * Two shapes are accepted, because both are the obvious one to write: a bare
 * mapping of id to status, or the same mapping under an `overrides:` key with
 * whatever else the author wants to say beside it. JSON is YAML, so a `.json`
 * table parses here too.
 */
export async function readOverrides(path: string): Promise<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = YAML.parse(await readFile(path, 'utf8'));
  } catch (err) {
    throw new OrkError(`override table ${path}: ${(err as Error).message}`, 'ORK_MIGRATE');
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OrkError(`override table ${path} must be a mapping of node id to status`, 'ORK_MIGRATE');
  }
  const outer = parsed as Record<string, unknown>;
  const inner = outer.overrides;
  const table =
    inner !== undefined && inner !== null && typeof inner === 'object' && !Array.isArray(inner)
      ? (inner as Record<string, unknown>)
      : outer;
  const overrides: Record<string, string> = {};
  for (const [id, status] of Object.entries(table)) {
    if (table === outer && id === 'overrides') continue;
    if (typeof status !== 'string' || status.length === 0) {
      throw new OrkError(
        `override table ${path}: ${id} must name a status, got ${JSON.stringify(status)}`,
        'ORK_MIGRATE',
      );
    }
    overrides[id] = status;
  }
  return overrides;
}

// ── config: the seed taxonomy, with this repo's own additions kept ─────

interface ConfigMerge {
  text: string;
  /** Keys a seed type rule replaced outright, named so they can be reviewed. */
  dropped: string[];
  /** Types the seed has never heard of, kept and given the work vocabulary. */
  adopted: string[];
}

function typeEntries(doc: YAML.Document): YAML.YAMLMap<YAML.Scalar<string>, unknown> | null {
  const types = doc.get('types');
  return YAML.isMap(types) ? (types as YAML.YAMLMap<YAML.Scalar<string>, unknown>) : null;
}

function keyNames(entry: unknown): string[] {
  if (!YAML.isMap(entry)) return [];
  return entry.items.map((item) => String((item.key as YAML.Scalar).value));
}

/**
 * The flipped config: the seed taxonomy verbatim — comments and all, because
 * the header is where the two layers are explained — with whatever this repo
 * added that the seed has no opinion about carried across.
 *
 * A type the seed declares is replaced outright rather than merged key by key.
 * The taxonomy is the thing being migrated and a half-replaced type rule is the
 * state nobody can reason about; the keys that go are named in the result so a
 * migration never drops one silently. A type the seed has never heard of is
 * this repo's own and is kept as it stands, plus the status list it now needs.
 */
export function mergeConfig(repoText: string, seedText: string = DEFAULT_CONFIG_YML): ConfigMerge {
  const seedDoc = YAML.parseDocument(seedText);
  const repoDoc = YAML.parseDocument(repoText);
  const dropped: string[] = [];
  const adopted: string[] = [];

  const seedTypes = typeEntries(seedDoc);
  const repoTypes = typeEntries(repoDoc);
  if (!seedTypes) throw new OrkError('seed config has no types mapping', 'ORK_MIGRATE');
  /** Did anything of this repo's actually have to be carried across? */
  let grafted = false;

  if (repoTypes) {
    for (const item of repoTypes.items) {
      const name = String((item.key as YAML.Scalar).value);
      const seedEntry = seedTypes.get(name, true);
      if (seedEntry === undefined) {
        // This repo's own type. Its rule stays exactly as written; it only
        // gains the vocabulary it was speaking implicitly.
        const entry = YAML.isMap(item.value)
          ? (item.value as YAML.YAMLMap)
          : (seedDoc.createNode({}) as YAML.YAMLMap);
        if (!entry.has('statuses')) {
          entry.set('statuses', YAML.parseDocument(WORK_VOCABULARY_YML).contents);
        }
        // The deprecated spelling dies here rather than being carried onto a
        // branch whose whole point is the new model.
        if (entry.has('freezeAtDone') && !entry.has('freezeAtTerminal')) {
          entry.set('freezeAtTerminal', entry.get('freezeAtDone'));
        }
        entry.delete('freezeAtDone');
        seedTypes.set(seedDoc.createNode(name), entry);
        adopted.push(name);
        grafted = true;
        continue;
      }
      const seedKeys = new Set(keyNames(seedEntry));
      for (const key of keyNames(item.value)) {
        if (seedKeys.has(key)) continue;
        // `freezeAtDone` is not a lost setting, it is the old name of one the
        // seed entry already carries.
        if (key === 'freezeAtDone' && seedKeys.has('freezeAtTerminal')) continue;
        dropped.push(`types.${name}.${key}`);
      }
    }
  }

  // Edge types are additive: the seed's four, then whatever this repo added.
  const seedEdges = seedDoc.get('edgeTypes');
  const repoEdges = repoDoc.get('edgeTypes');
  if (YAML.isSeq(seedEdges) && YAML.isSeq(repoEdges)) {
    const have = new Set(seedEdges.items.map((item) => String((item as YAML.Scalar).value)));
    for (const item of repoEdges.items) {
      if (have.has(String((item as YAML.Scalar).value))) continue;
      seedEdges.items.push(item);
      grafted = true;
    }
  }

  // Anything else at the top level is this repo's; the seed has no opinion.
  if (YAML.isMap(repoDoc.contents) && YAML.isMap(seedDoc.contents)) {
    for (const item of repoDoc.contents.items) {
      const key = String((item.key as YAML.Scalar).value);
      if (key === 'types' || key === 'edgeTypes') continue;
      if (seedDoc.contents.has(key)) continue;
      seedDoc.contents.items.push(item);
      grafted = true;
    }
  }

  // Re-emitting a YAML document keeps its comments but not the hand alignment
  // inside flow collections, and the seed's alignment is there to be read. A
  // repo that adds nothing the seed lacks — which is every repo that never
  // edited its taxonomy, ork's own branch included — gets the seed's text
  // exactly as it is written, and only a repo with additions pays for them.
  const text = grafted ? seedDoc.toString({ lineWidth: 0 }) : seedText;
  return { text: text.endsWith('\n') ? text : text + '\n', dropped, adopted };
}

// ── recovering what archive-as-status erased ───────────────────────────

const ULID = '[0-9A-Z]{26}';
/** `node: status <id> → <name>` — the form the whole live history is in. */
const STATUS_SUBJECT = new RegExp(`^node: status (${ULID}) → (.+)$`);
/** `node: archive|restore <id> (status <name>)` — the form that kept it. */
const FLAG_SUBJECT = new RegExp(`^node: (?:archive|restore) (${ULID}) \\(status (.+)\\)$`);
/** `node: retype <id> → <type> (status <a> → <b>)` — the translated status. */
const RETYPE_SUBJECT = new RegExp(`^node: retype (${ULID}) → \\S+ \\(status .+ → (.+)\\)$`);

/**
 * Every status this branch's commit subjects ever recorded, per node, oldest
 * first. Every subject that names a status for an id counts, whichever verb
 * wrote it — the question is only what the status was at each point, and a
 * retype and an archive both say.
 */
export function statusTimeline(subjects: string[]): Map<string, string[]> {
  const timeline = new Map<string, string[]>();
  for (const subject of subjects) {
    const match =
      STATUS_SUBJECT.exec(subject) ?? FLAG_SUBJECT.exec(subject) ?? RETYPE_SUBJECT.exec(subject);
    if (!match) continue;
    const id = match[1]!;
    const status = match[2]!;
    const entries = timeline.get(id);
    if (entries) entries.push(status);
    else timeline.set(id, [status]);
  }
  return timeline;
}

/**
 * The status a node held immediately before the commit that archived it: the
 * last thing the log said about it that was not `archived`, searching back from
 * the archiving itself. Undefined when the log never said.
 */
export function preArchiveStatus(entries: readonly string[] | undefined): string | undefined {
  if (!entries) return undefined;
  let archivedAt = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i] === LEGACY_ARCHIVED_STATUS) {
      archivedAt = i;
      break;
    }
  }
  if (archivedAt < 1) return undefined;
  for (let i = archivedAt - 1; i >= 0; i--) {
    const status = entries[i]!;
    if (status !== LEGACY_ARCHIVED_STATUS) return status;
  }
  return undefined;
}

/**
 * The same question asked of the file rather than the log: the newest version
 * of this node that was not archived. Slower and consulted second, but it
 * answers for a node archived by hand — a branch of markdown files gets edited
 * by hand, and those commits carry whatever subject the editor felt like.
 */
async function statusFromBlobs(dataDir: string, file: string): Promise<string | undefined> {
  const log = await git(dataDir, 'log', '--format=%H', '--', file).catch(() => '');
  for (const sha of log.split('\n').filter(Boolean)) {
    const blob = await git(dataDir, 'show', `${sha}:${file}`).catch(() => null);
    if (blob === null) continue;
    let status: unknown;
    try {
      status = parseNodeFile(blob + '\n').fm.status;
    } catch {
      continue;
    }
    if (typeof status === 'string' && status !== LEGACY_ARCHIVED_STATUS) return status;
  }
  return undefined;
}

// ── the mapping ────────────────────────────────────────────────────────

/** The name a type gives this category, honoring the multi-name defaults. */
function categoryName(
  type: string,
  category: StatusCategory,
  config: OrkConfig,
): string | undefined {
  const explicit = CATEGORY_DEFAULTS[type]?.[category];
  if (explicit) return explicit;
  return statusesOf(type, config).find((entry) => entry.category === category)?.name;
}

/**
 * One old status name, said the type's way. A name the type already declares is
 * left alone — which is both the correct answer (a feature that was `active`
 * still is) and the reason running the tool twice changes nothing.
 *
 * A type that cannot express the category at all takes its default, which is
 * the rule `retype` already uses for the same problem: a session record holds
 * `closed` and nothing else, so a session that somehow sat at `idea` has one
 * place to go and no information is lost by sending it there.
 *
 * Undefined only for a name no vocabulary knows: a node someone hand-wrote a
 * typo into. The migration refuses to guess and leaves it exactly as found.
 */
export function mapStatus(type: string, status: string, config: OrkConfig): string | undefined {
  if (statusNames(type, config).includes(status)) return status;
  const category = statusCategory(type, status, config);
  if (!category) return undefined;
  return categoryName(type, category, config) ?? defaultStatus(type, config);
}

/** Where an archived node lands when nothing in history recovers its status. */
export function archiveFallback(type: string, config: OrkConfig): string {
  const category = ARCHIVE_FALLBACK_CATEGORY[type] ?? 'dropped';
  return (
    categoryName(type, category, config) ??
    categoryName(type, 'done', config) ??
    defaultStatus(type, config)
  );
}

// ── planning ───────────────────────────────────────────────────────────

interface RawNode {
  file: string;
  fm: Record<string, unknown>;
  body: string;
}

async function readNodes(
  dataDir: string,
): Promise<{ nodes: RawNode[]; unreadable: { file: string; reason: string }[] }> {
  const nodesDir = join(dataDir, 'nodes');
  const nodes: RawNode[] = [];
  const unreadable: { file: string; reason: string }[] = [];
  for (const entry of (await readdir(nodesDir).catch(() => [] as string[])).sort()) {
    if (!entry.endsWith('.md')) continue;
    const file = `nodes/${entry}`;
    try {
      const { fm, body } = parseNodeFile(await readFile(join(nodesDir, entry), 'utf8'));
      nodes.push({ file, fm, body });
    } catch (err) {
      unreadable.push({ file, reason: (err as Error).message });
    }
  }
  return { nodes, unreadable };
}

/**
 * A migration that half-ran would leave a branch speaking two vocabularies, so
 * every write is computed and validated before any of them happens — and a
 * worktree with edits already in it is refused outright, because the recovery
 * from a failed write is to throw the worktree away.
 */
async function assertClean(dataDir: string): Promise<void> {
  const status = await git(dataDir, 'status', '--porcelain');
  if (status !== '') {
    throw new OrkError(
      `data worktree ${dataDir} has uncommitted changes — commit or discard them first:\n${status}`,
      'ORK_MIGRATE',
    );
  }
}

function recordText(plan: {
  format: { from: unknown; to: number };
  overrides: Record<string, string>;
  changes: NodeChange[];
}): string {
  const recovered: Record<string, unknown> = {};
  for (const change of plan.changes) {
    if (!change.recovery) continue;
    recovered[change.id] = {
      type: change.type,
      source: change.recovery,
      ...(change.recovered ? { was: change.recovered } : {}),
      status: change.to.status,
    };
  }
  const document = {
    format: { from: plan.format.from ?? null, to: plan.format.to },
    overrides: plan.overrides,
    recovered,
  };
  return (
    `# Written by \`ork migrate\`. What this migration could not read off the\n` +
    `# nodes themselves: the statuses a human named as exceptions, and the\n` +
    `# pre-archive outcomes reconstructed from the branch's own history. Kept\n` +
    `# because after the commit the node files look equally confident about\n` +
    `# every status, and these are the ones that were inferred.\n` +
    `#\n` +
    `#   source: subject  — a commit subject recorded the status\n` +
    `#   source: blob     — an older version of the node file carried it\n` +
    `#   source: fallback — history did not say; the per-type fallback answered\n` +
    YAML.stringify(document, { lineWidth: 0 })
  );
}

/**
 * Everything the migration would do, computed without writing anything. The
 * plan carries the full content of every file, so a dry run and the real thing
 * differ by exactly one step.
 */
export async function planMigration(
  dataDir: string,
  branch: string,
  opts: MigrateOptions = {},
): Promise<MigrationPlan> {
  await assertClean(dataDir);

  const manifestPath = join(dataDir, 'manifest.json');
  let manifestBefore: string;
  let manifest: Record<string, unknown>;
  try {
    manifestBefore = await readFile(manifestPath, 'utf8');
    manifest = JSON.parse(manifestBefore) as Record<string, unknown>;
  } catch {
    throw new OrkError(
      `${manifestPath} is missing or unreadable — this is not an ork data branch`,
      'ORK_MIGRATE',
    );
  }
  const fromFormat = manifest.format;
  // Migration only ever goes forward. A branch stamped past this build was
  // written by a newer ork, and rewriting it to an older shape would be the
  // one thing the format stamp exists to prevent, done by the tool that reads
  // the stamp.
  if (typeof fromFormat === 'number' && fromFormat > MANIFEST_FORMAT) {
    throw new OrkError(
      `data branch is format ${fromFormat}, newer than this build's ${MANIFEST_FORMAT} — ` +
        'upgrade ork rather than migrating backwards',
      'ORK_MIGRATE',
    );
  }
  // And *this* migration goes exactly as far as format 2. A branch already at
  // or past that stamp has had this conversion; saying so is the whole answer,
  // because the tool that takes it the rest of the way is a different one
  // (`ork migrate --shared-daemon`) and stamping 2 over a 3 here would be a
  // downgrade performed by the tool that reads the stamp.
  if (typeof fromFormat === 'number' && fromFormat >= TAXONOMY_FORMAT) {
    return {
      dataDir,
      branch,
      format: { from: fromFormat, to: fromFormat },
      changes: [],
      untouched: [],
      addedPrompts: [],
      overrides: {},
      writes: [],
      configChanged: false,
      warnings: [],
      noop: true,
    };
  }

  const configPath = join(dataDir, 'config.yml');
  const repoConfigText = await readFile(configPath, 'utf8').catch(() => {
    throw new OrkError(`${configPath} is missing — this is not an ork data branch`, 'ORK_MIGRATE');
  });
  const merged = mergeConfig(repoConfigText, opts.seedConfig);
  const config = parseConfig(merged.text);

  const warnings: string[] = [];
  for (const key of merged.dropped) {
    warnings.push(`config: ${key} replaced by the seed taxonomy's own rule`);
  }
  for (const name of merged.adopted) {
    warnings.push(
      `config: types.${name} is not part of the seed taxonomy — given the work vocabulary ` +
        `(todo | active | done | dropped); edit config.yml afterwards if it needs other words`,
    );
  }

  const { nodes, unreadable } = await readNodes(dataDir);
  const untouched: { file: string; reason: string }[] = [...unreadable];
  for (const entry of unreadable) {
    warnings.push(`${entry.file} does not parse and was left alone: ${entry.reason}`);
  }

  // Overrides are checked against the graph before anything is computed from
  // them: a mistyped id that silently did nothing is the one failure mode a
  // hand-written table has.
  const byId = new Map<string, RawNode>();
  for (const node of nodes) {
    if (typeof node.fm.id === 'string') byId.set(node.fm.id, node);
  }
  const overrides = opts.overrides ?? {};
  const overrideProblems: string[] = [];
  for (const [id, status] of Object.entries(overrides)) {
    const node = byId.get(id);
    if (!node) {
      overrideProblems.push(`${id}: no such node on this branch`);
      continue;
    }
    const type = String(node.fm.type);
    const legal = statusNames(type, config);
    if (!legal.includes(status)) {
      overrideProblems.push(
        `${id}: '${status}' is not a status of type '${type}' — one of ${legal.join(' | ')}`,
      );
    }
  }
  if (overrideProblems.length > 0) {
    throw new OrkError(
      `override table rejected:\n  - ${overrideProblems.join('\n  - ')}`,
      'ORK_MIGRATE',
    );
  }

  const timeline = statusTimeline(
    (await git(dataDir, 'log', '--reverse', '--format=%s')).split('\n'),
  );

  const changes: NodeChange[] = [];
  const writes: PlannedWrite[] = [];
  for (const node of nodes) {
    const id = node.fm.id;
    const type = node.fm.type;
    const status = node.fm.status;
    if (typeof id !== 'string' || typeof type !== 'string' || typeof status !== 'string') {
      untouched.push({ file: node.file, reason: 'id, type or status is missing' });
      warnings.push(`${node.file} has no id, type or status and was left alone`);
      continue;
    }

    const wasArchived = node.fm.archived === true || status === LEGACY_ARCHIVED_STATUS;
    let reason: StatusReason;
    let recovery: RecoverySource | undefined;
    let recovered: string | undefined;
    let next: string | undefined;

    const override = overrides[id];
    if (override !== undefined) {
      next = override;
      reason = 'override';
    } else if (status === LEGACY_ARCHIVED_STATUS) {
      // Archiving overwrote the outcome. Ask the log, then the file's own
      // older versions, then give up and say so.
      recovered = preArchiveStatus(timeline.get(id));
      recovery = 'subject';
      if (recovered === undefined) {
        recovered = await statusFromBlobs(dataDir, node.file);
        recovery = 'blob';
      }
      const mapped = recovered === undefined ? undefined : mapStatus(type, recovered, config);
      if (mapped === undefined) {
        recovered = undefined;
        recovery = 'fallback';
        next = archiveFallback(type, config);
        reason = 'fallback';
      } else {
        next = mapped;
        reason = 'recovered';
      }
    } else {
      next = mapStatus(type, status, config);
      reason = next === status ? 'kept' : 'category';
    }

    if (next === undefined) {
      untouched.push({ file: node.file, reason: `no vocabulary declares status '${status}'` });
      warnings.push(
        `${node.file} carries status '${status}', which neither the old nor the new ` +
          'vocabulary declares — left alone, and still a reported problem afterwards',
      );
      continue;
    }

    const change: NodeChange = {
      id,
      file: node.file,
      type,
      from: { status, archived: node.fm.archived === true },
      to: { status: next, archived: wasArchived },
      reason,
      ...(recovery ? { recovery } : {}),
      ...(recovered ? { recovered } : {}),
    };
    if (change.from.status === change.to.status && change.from.archived === change.to.archived) {
      continue;
    }

    const raw: Record<string, unknown> = { ...node.fm, status: next };
    if (wasArchived) raw.archived = true;
    else delete raw.archived;
    let fm: NodeFrontmatter;
    try {
      fm = validateFrontmatter(raw, config);
    } catch (err) {
      throw new OrkError(
        `${node.file} would not be valid after migration: ${(err as Error).message}`,
        'ORK_MIGRATE',
      );
    }
    changes.push(change);
    writes.push({ file: node.file, content: serializeNodeFile(fm, node.body) });
  }

  // A type the flipped config sends sessions to needs its prompt on the branch.
  // `spike` is new, so every existing repo is missing one.
  const addedPrompts: string[] = [];
  for (const rule of Object.values(config.types)) {
    for (const name of [rule.session?.prompt, rule.session?.closeTemplate]) {
      if (!name || addedPrompts.includes(name)) continue;
      if (existsSync(join(dataDir, 'prompts', name))) continue;
      const seed = DEFAULT_PROMPTS[name];
      if (seed === undefined) {
        warnings.push(`config references prompts/${name}, which is neither on the branch nor seeded`);
        continue;
      }
      addedPrompts.push(name);
      writes.push({ file: `prompts/${name}`, content: seed });
    }
  }

  const configChanged = merged.text !== repoConfigText;
  if (configChanged) writes.push({ file: 'config.yml', content: merged.text });

  // Every key the manifest carries is somebody's; only the stamp is ours.
  const manifestText = JSON.stringify({ ...manifest, format: TAXONOMY_FORMAT }) + '\n';
  if (manifestText !== manifestBefore) {
    writes.push({ file: 'manifest.json', content: manifestText });
  }

  const format = { from: fromFormat, to: TAXONOMY_FORMAT };
  // The record is the migration's own account of itself, so it exists only
  // where there is a migration: written on a second run, it would turn the
  // no-op into a commit.
  const noop = writes.length === 0;
  if (!noop) {
    writes.push({
      file: MIGRATION_RECORD_FILE,
      content: recordText({ format, overrides, changes }),
    });
  }
  return {
    dataDir,
    branch,
    format,
    changes,
    untouched,
    addedPrompts,
    overrides,
    writes,
    configChanged,
    warnings,
    noop,
  };
}

// ── applying ───────────────────────────────────────────────────────────

function commitMessage(plan: MigrationPlan): [string, string] {
  const counts = { subject: 0, blob: 0, fallback: 0 };
  for (const change of plan.changes) {
    if (change.recovery) counts[change.recovery] += 1;
  }
  const overrides = plan.changes.filter((change) => change.reason === 'override').length;
  const archived = plan.changes.filter((change) => change.to.archived).length;
  const subject = `migrate: two-layer taxonomy, archived as a flag (format ${plan.format.from} → ${plan.format.to})`;
  const body = [
    `${plan.changes.length} nodes restated in their own type's vocabulary.`,
    '',
    `${archived} archived, of which ${counts.subject} recovered their pre-archive status from`,
    `commit subjects, ${counts.blob} from earlier versions of the node file, and ${counts.fallback}`,
    `from the per-type fallback. ${overrides} statuses came from the override table.`,
    '',
    `config.yml now carries the seed taxonomy; manifest format ${plan.format.from} → ${plan.format.to}.`,
    `What was inferred rather than read is written down in ${MIGRATION_RECORD_FILE}.`,
  ].join('\n');
  return [subject, body];
}

/**
 * The one commit. Every write is already computed, so this is a loop, an `add`
 * and a `commit` — and if any of it fails, the worktree goes back to where it
 * started rather than being left speaking two vocabularies.
 */
export async function applyMigration(plan: MigrationPlan): Promise<string | null> {
  if (plan.noop) return null;
  const { dataDir } = plan;
  await assertClean(dataDir);
  try {
    for (const write of plan.writes) {
      const path = join(dataDir, write.file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, write.content, 'utf8');
    }
    const identity = (await gitOk(dataDir, 'config', 'user.email'))
      ? []
      : ['-c', 'user.name=ork', '-c', 'user.email=ork@localhost'];
    const [subject, body] = commitMessage(plan);
    await git(dataDir, 'add', '-A');
    await git(dataDir, ...identity, 'commit', '--quiet', '--no-verify', '-m', subject, '-m', body);
    return await git(dataDir, 'rev-parse', 'HEAD');
  } catch (err) {
    await gitOk(dataDir, 'reset', '--hard', '--quiet', 'HEAD');
    await gitOk(dataDir, 'clean', '-fdq');
    throw err;
  }
}

/**
 * Plan and apply, which is what `ork migrate` is. `dryRun` stops after the
 * plan; the result is the same shape either way, so what a dry run prints is
 * what the commit does.
 */
export async function migrateBranch(
  dataDir: string,
  branch: string,
  opts: MigrateOptions & { dryRun?: boolean } = {},
): Promise<MigrationResult> {
  const plan = await planMigration(dataDir, branch, opts);
  const commit = opts.dryRun ? null : await applyMigration(plan);
  return { ...plan, commit };
}
