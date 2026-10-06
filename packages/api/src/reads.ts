import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ACTIVITY_FORMAT,
  activityKeyOf,
  parseActivityLog,
  parseRecency,
  toSnapshot,
  type ActivityCommit,
  type GraphSnapshot,
  type OrkConfig,
} from '@ork/core';
import type { ManagedStateService } from '@ork/core/managed-state';
import {
  ASSET_ID_RE,
  CANVAS_ID_RE,
  PROMPT_NAME_RE,
  artifactVersion,
  backlinksOf,
  configVersionOf,
  evaluateList,
  evaluateSearch,
  exportResult,
  frontierOf,
  frontierResult,
  layoutVersionOf,
  listJson,
  present,
  searchResult,
  snapshotResult,
  backlinksResult,
  type ListQuery,
  type OperationName,
  type SearchQuery,
} from '@ork/core/remote';
import { GraphRefusal, type CommittedSnapshot } from './authority.js';

/**
 * The read catalogue over one graph's immutable committed snapshot
 * (specification `01M44SZ5ZZ` §4; ticket `01M44WR3DT`).
 *
 * Every answer here describes exactly one committed revision and says which:
 *
 * - **Graph facts** — nodes, problems, configuration, the derived facts —
 *   come from the authority's `CommittedSnapshot`, loaded inside its lane
 *   while the worktree held exactly that revision, and never re-read.
 * - **Recency** (`lastActivity`, which `since` filters on and every node
 *   projection carries) is one `git log` pass *at that revision*, so a
 *   commit landing later cannot move it.
 * - **Artifacts** — prompts, layouts, assets — are found in the revision's
 *   own tree (`diff-tree` from the empty tree to the revision), and their
 *   bytes are accepted only when their Git blob ID equals the ID that tree
 *   names. A write in flight, a half-written file or anything else in the
 *   worktree that is not that committed blob refuses; it is never served.
 * - **History** pages run `git log` at the revision the first page named,
 *   carried in an opaque cursor with the generation it was issued under.
 *
 * Everything per revision is memoized beside the snapshot it belongs to and
 * goes when the snapshot does. Every Git child runs through the graph's
 * supervised seam, whose argument allowlist is the boundary; nothing here
 * takes a path, URL, remote or revision from a caller except a cursor's
 * revision, which must be in the graph's accepted history.
 *
 * Query results are the shared builders' (`@ork/core/remote` `results.ts`)
 * over the shared adapter's answers — the very functions `ork search/
 * backlinks/frontier --json` print with.
 */

type ManagedGraph = ReturnType<ManagedStateService['graph']>;

/** What a read needs beyond its arguments. */
export interface ReadScope {
  graphId: string;
  snapshot: CommittedSnapshot;
  generation: string;
  graph: ManagedGraph;
  /** The most bytes one artifact read answers with (`limits.assetResponseBytes`). */
  artifactBytes: number;
}

/** A read's answer and the committed revision it describes. */
export interface ReadAnswer {
  result: unknown;
  revision: string;
}

/** The operations this module answers, served or held. */
export const CATALOGUE_READS = [
  'info',
  'snapshot',
  'search',
  'list',
  'frontier',
  'backlinks',
  'export',
  'nodeHistory',
  'activityLog',
  'readPrompt',
  'readLayout',
  'readAsset',
] as const satisfies readonly OperationName[];
export type CatalogueRead = (typeof CATALOGUE_READS)[number];

// ── the revision's tree ─────────────────────────────────────────────────

/** One regular-file entry of a committed tree. */
interface TreeBlob {
  mode: string;
  id: string;
}

/** Git's built-in empty tree in each object format; `diff-tree` from it lists a whole tree. */
const EMPTY_TREE = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
} as const;

const objectFormat = (revision: string): 'sha1' | 'sha256' => (revision.length === 64 ? 'sha256' : 'sha1');

/** `diff-tree -r -z` from the empty tree: `:000000 <mode> <zeros> <id> A\0<path>\0` per file. */
function parseTree(output: string): Map<string, TreeBlob> {
  const tree = new Map<string, TreeBlob>();
  const fields = output.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]{40}|[0-9a-f]{64}) A$/.exec(fields[i]!);
    if (meta === null) throw new GraphRefusal('the committed tree could not be read', 'ORK_UNAVAILABLE');
    tree.set(fields[i + 1]!, { mode: meta[1]!, id: meta[2]! });
  }
  return tree;
}

/** Git's blob ID for these bytes, in the repository's object format. */
function blobIdOf(bytes: Buffer, format: 'sha1' | 'sha256'): string {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

const REGULAR = new Set(['100644', '100755']);

/** The store's own empty-directory placeholder: never an artifact. */
const PLACEHOLDER = '.gitkeep';

// ── history cursors ─────────────────────────────────────────────────────

/**
 * A history cursor: `v1:<h|a>:<generation digest>:<revision>:<offset>[:<node ID>]`.
 * Opaque to clients. It pins the revision every later page reads, the
 * operation and node it pages, and a digest of the authority generation it
 * was issued under — so a cursor cannot drift across commits, cannot page a
 * different node, and dies with its generation.
 */
interface HistoryCursor {
  op: 'nodeHistory' | 'activityLog';
  generation: string;
  revision: string;
  offset: number;
  nodeId?: string;
}

const generationTag = (generation: string): string => createHash('sha256').update(generation).digest('hex').slice(0, 16);
const CURSOR_SHAPE = /^v1:([ha]):([0-9a-f]{16}):([0-9a-f]{40}|[0-9a-f]{64}):(\d{1,6})(?::([0-7][0-9ABCDEFGHJKMNPQRSTVWXYZ]{25}))?$/;
/** The supervised `log` allowlist's count grammar bounds `--skip`. */
const MAX_OFFSET = 999_999;

function encodeCursor(cursor: HistoryCursor): string {
  return [
    'v1',
    cursor.op === 'nodeHistory' ? 'h' : 'a',
    generationTag(cursor.generation),
    cursor.revision,
    String(cursor.offset),
    ...(cursor.nodeId === undefined ? [] : [cursor.nodeId]),
  ].join(':');
}

function badCursor(why: string): never {
  throw new GraphRefusal(`that history cursor ${why}`, 'ORK_VALIDATION', { field: 'cursor', reason: why });
}

function decodeCursor(text: string, op: HistoryCursor['op'], generation: string, nodeId?: string): HistoryCursor {
  const m = CURSOR_SHAPE.exec(text);
  if (m === null) return badCursor('is not one this service issued');
  const [, kind, tag, revision, offset, node] = m as unknown as [string, string, string, string, string, string | undefined];
  if ((kind === 'h') !== (op === 'nodeHistory')) return badCursor(`does not page ${op}`);
  if (op === 'nodeHistory' && node !== nodeId) return badCursor('pages a different node');
  if (op === 'activityLog' && node !== undefined) return badCursor('is not one this service issued');
  if (tag !== generationTag(generation)) {
    throw new GraphRefusal('that history cursor was issued under another authority generation; start again', 'ORK_STALE_GENERATION', {
      currentGeneration: generation,
    });
  }
  return { op, generation, revision, offset: Number(offset), ...(node === undefined ? {} : { nodeId: node }) };
}

// ── the reads ───────────────────────────────────────────────────────────

/** Per-revision derivations, computed on first use. */
interface Derived {
  graphSnapshot?: Promise<GraphSnapshot>;
  tree?: Promise<Map<string, TreeBlob>>;
  inventory?: Promise<Inventory>;
}

/** A revision's nameable artifacts: each read's name to the committed path it names. */
interface Inventory {
  prompts: Map<string, string>;
  layouts: Map<string, string>;
  assets: Map<string, string>;
  unaddressable: number;
}

export class GraphReads {
  /** Keyed by the snapshot object: a new commit is a new snapshot, and the old derivations go with it. */
  private readonly derived = new WeakMap<CommittedSnapshot, Derived>();
  /** Trees of earlier revisions a cursor named, a few at a time, by graph and revision: two graphs can share a commit ID. */
  private readonly trees = new Map<string, Promise<Map<string, TreeBlob>>>();

  /** Answer one catalogue read. Arguments are already contract-validated. */
  async answer(name: CatalogueRead, args: Record<string, unknown>, scope: ReadScope): Promise<ReadAnswer> {
    const { snapshot } = scope;
    const at = (result: unknown): ReadAnswer => ({ result, revision: snapshot.revision });
    switch (name) {
      case 'info':
        return at(await this.info(scope));
      case 'snapshot':
        return at(snapshotResult(await this.graphSnapshot(scope)));
      case 'export':
        return at(exportResult(configOf(scope), await this.graphSnapshot(scope)));
      case 'search': {
        const query = args as unknown as SearchQuery;
        return at(searchResult(query.query, evaluateSearch(await this.graphSnapshot(scope), query)));
      }
      case 'list': {
        const query = args as unknown as ListQuery;
        const rootId = query.rootRef === undefined ? null : resolveRef(snapshot, query.rootRef);
        return at(listJson(evaluateList(await this.graphSnapshot(scope), configOf(scope), query, rootId)));
      }
      case 'frontier': {
        const rootId = args.rootRef === undefined ? null : resolveRef(snapshot, args.rootRef as string);
        // `blocked` is `ork frontier --blocked`: the same evaluator's complement, nothing new.
        const blocked = args.blocked === true;
        const entries = frontierOf(await this.graphSnapshot(scope), rootId, configOf(scope), { tree: args.recursive === true, blocked });
        return at(frontierResult(rootId, blocked ? 'blocked' : 'frontier', entries));
      }
      case 'backlinks': {
        const nodeId = args.nodeId as string;
        if (!snapshot.graph.has(nodeId)) throw new GraphRefusal('no such node', 'ORK_NOT_FOUND');
        return at(backlinksResult(nodeId, backlinksOf(await this.graphSnapshot(scope), nodeId)));
      }
      case 'nodeHistory':
      case 'activityLog':
        return this.history(name, args, scope);
      case 'readPrompt':
        return at(await this.readPrompt(args.name as string, scope));
      case 'readLayout':
        return at(await this.readLayout(args.canvasId as string, scope));
      case 'readAsset':
        return at(await this.readAsset(args.assetId as string, scope));
    }
  }

  private memo(snapshot: CommittedSnapshot): Derived {
    let derived = this.derived.get(snapshot);
    if (derived === undefined) {
      derived = {};
      this.derived.set(snapshot, derived);
    }
    return derived;
  }

  /**
   * The snapshot as the shared adapter reads it: the committed graph with its
   * derived facts and recency at this revision. A recency pass that fails
   * fails the read rather than answering with no recency: locally a missing
   * date is an ornament, but here it would be memoized for the revision and
   * a `since` filter would silently drop every node.
   */
  private graphSnapshot(scope: ReadScope): Promise<GraphSnapshot> {
    const derived = this.memo(scope.snapshot);
    if (derived.graphSnapshot === undefined) {
      const { graph, snapshot } = scope;
      const pending = graph.seam
        .git(graph.repository, 'log', '--format=%aI', '--name-only', '--no-renames', snapshot.revision)
        .then((log) => toSnapshot(snapshot.graph, parseRecency(log)));
      derived.graphSnapshot = pending;
      pending.catch(() => {
        if (derived.graphSnapshot === pending) derived.graphSnapshot = undefined;
      });
    }
    return derived.graphSnapshot.catch((err) => {
      throw new GraphRefusal(`the graph's history could not be read (${(err as Error)?.message ?? err})`, 'ORK_UNAVAILABLE');
    });
  }

  /** The files of a committed revision's tree. */
  private treeAt(scope: ReadScope, revision: string): Promise<Map<string, TreeBlob>> {
    const read = () =>
      scope.graph.seam.git(scope.graph.repository, 'diff-tree', '-r', '-z', EMPTY_TREE[objectFormat(revision)], revision).then(parseTree);
    if (revision === scope.snapshot.revision) {
      const derived = this.memo(scope.snapshot);
      if (derived.tree === undefined) {
        const pending = read();
        derived.tree = pending;
        pending.catch(() => {
          if (derived.tree === pending) derived.tree = undefined;
        });
      }
      return derived.tree;
    }
    const key = `${scope.graphId}:${revision}`;
    let held = this.trees.get(key);
    if (held === undefined) {
      held = read();
      held.catch(() => this.trees.delete(key));
      this.trees.set(key, held);
      while (this.trees.size > 8) this.trees.delete(this.trees.keys().next().value!);
    }
    return held;
  }

  // ── info ──────────────────────────────────────────────────────────────

  /**
   * The revision's artifact inventory: every prompt, layout and asset a read
   * can name, by the committed path it names. A file under those directories
   * whose name is outside its read's grammar, or that is not a regular file
   * (a symlink, a submodule), cannot be named by any read; it is counted,
   * never silently dropped. Every artifact read looks its name up here and
   * nowhere else.
   */
  private inventory(scope: ReadScope): Promise<Inventory> {
    const derived = this.memo(scope.snapshot);
    derived.inventory ??= this.treeAt(scope, scope.snapshot.revision).then((tree) => {
      const inventory: Inventory = { prompts: new Map(), layouts: new Map(), assets: new Map(), unaddressable: 0 };
      for (const [path, blob] of [...tree].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const slash = path.indexOf('/');
        if (slash === -1) continue;
        const dir = path.slice(0, slash);
        const name = path.slice(slash + 1);
        if (dir !== 'prompts' && dir !== 'layout' && dir !== 'assets') continue;
        if (name === PLACEHOLDER) continue;
        const regular = REGULAR.has(blob.mode) && !name.includes('/');
        if (dir === 'prompts' && regular && PROMPT_NAME_RE.test(name)) inventory.prompts.set(name, path);
        else if (dir === 'layout' && regular && name.endsWith('.json') && CANVAS_ID_RE.test(name.slice(0, -5))) {
          inventory.layouts.set(name.slice(0, -5), path);
        } else if (dir === 'assets' && regular && ASSET_ID_RE.test(name)) inventory.assets.set(name, path);
        else inventory.unaddressable += 1;
      }
      return inventory;
    });
    const pending = derived.inventory;
    pending.catch(() => {
      if (derived.inventory === pending) derived.inventory = undefined;
    });
    return pending;
  }

  /** Configuration, its version, and the graph-relative artifact descriptors of this revision. */
  private async info(scope: ReadScope): Promise<Record<string, unknown>> {
    const config = configOf(scope);
    const inventory = await this.inventory(scope);
    return {
      config,
      configVersion: configVersionOf(config),
      artifacts: {
        prompts: [...inventory.prompts.keys()].map((name) => ({ name })),
        layouts: [...inventory.layouts.keys()].map((canvasId) => ({ canvasId })),
        assets: [...inventory.assets.keys()].map((assetId) => ({ assetId })),
        unaddressable: inventory.unaddressable,
      },
    };
  }

  // ── artifacts ─────────────────────────────────────────────────────────

  /**
   * The committed bytes of `path` at the snapshot's revision, or null when the
   * revision has no regular file there.
   *
   * Read from the graph's worktree — never a caller's path: `path` comes from
   * the revision's own inventory — without following a symlink, bounded
   * by `artifactBytes`, and accepted only if its blob ID is the one the
   * revision's tree names. The supervised seam returns Git's output as text,
   * so a binary blob cannot come back through it intact; the blob ID is what
   * makes the worktree bytes the committed ones.
   */
  private async committedBytes(scope: ReadScope, path: string): Promise<Buffer | null> {
    const tree = await this.treeAt(scope, scope.snapshot.revision);
    const blob = tree.get(path);
    if (blob === undefined || !REGULAR.has(blob.mode)) return null;
    const changed = (): never => {
      throw new GraphRefusal('that artifact is changing in the graph store; read it again', 'ORK_UNAVAILABLE', {
        reason: 'artifact-not-committed-state',
      });
    };
    const dir = join(scope.graph.worktree, path.slice(0, path.indexOf('/')));
    const parent = await lstat(dir).catch(() => null);
    if (parent === null || !parent.isDirectory()) return changed();
    let handle;
    try {
      handle = await open(join(scope.graph.worktree, path), constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return changed();
    }
    try {
      const stat = (await handle.stat({ bigint: true })) as BigIntStats;
      if (!stat.isFile()) return changed();
      if (stat.size > BigInt(scope.artifactBytes)) {
        throw new GraphRefusal('that artifact is larger than this service answers with', 'ORK_LIMIT', {
          limit: 'size',
          maxBytes: scope.artifactBytes,
        });
      }
      const bytes = await handle.readFile();
      if (bytes.length > scope.artifactBytes) return changed();
      if (blobIdOf(bytes, objectFormat(blob.id)) !== blob.id) return changed();
      return bytes;
    } finally {
      await handle.close();
    }
  }

  /** `readPrompt`: the committed text exactly, and its version. A missing prompt is not found, as `ork prompt` reports it. */
  private async readPrompt(name: string, scope: ReadScope): Promise<Record<string, unknown>> {
    if (!PROMPT_NAME_RE.test(name)) throw new GraphRefusal(`bad prompt name '${name}'`, 'ORK_VALIDATION', { field: 'name' });
    const path = (await this.inventory(scope)).prompts.get(name);
    const bytes = path === undefined ? null : await this.committedBytes(scope, path);
    if (bytes === null) throw new GraphRefusal(`no prompt template '${name}'`, 'ORK_NOT_FOUND');
    const body = bytes.toString('utf8');
    return { name, body, version: artifactVersion(present(body)) };
  }

  /**
   * `readLayout`: the committed layout document, or null — for a canvas with
   * no layout, as the store answers, with the absent version. A committed
   * layout that is not JSON is also null, as the store answers, but says so
   * (`problem`) rather than passing for an absent one.
   */
  private async readLayout(canvasId: string, scope: ReadScope): Promise<Record<string, unknown>> {
    if (!CANVAS_ID_RE.test(canvasId)) throw new GraphRefusal(`bad canvas id '${canvasId}'`, 'ORK_VALIDATION', { field: 'canvasId' });
    const path = (await this.inventory(scope)).layouts.get(canvasId);
    const bytes = path === undefined ? null : await this.committedBytes(scope, path);
    if (bytes === null) return { canvasId, layout: null, version: layoutVersionOf(null) };
    const text = bytes.toString('utf8');
    let layout: unknown;
    try {
      layout = JSON.parse(text);
    } catch {
      return { canvasId, layout: null, version: layoutVersionOf(text), problem: 'the committed layout is not JSON' };
    }
    // The shared function `writeLayout` compares with, so a write names exactly what this read answered.
    return { canvasId, layout, version: layoutVersionOf(text) };
  }

  /** `readAsset`: one indexed asset's committed bytes, base64, with their size and version. */
  private async readAsset(assetId: string, scope: ReadScope): Promise<Record<string, unknown>> {
    if (!ASSET_ID_RE.test(assetId)) throw new GraphRefusal('bad asset ID', 'ORK_VALIDATION', { field: 'assetId' });
    const path = (await this.inventory(scope)).assets.get(assetId);
    const bytes = path === undefined ? null : await this.committedBytes(scope, path);
    if (bytes === null) throw new GraphRefusal(`no asset '${assetId}'`, 'ORK_NOT_FOUND');
    const content = bytes.toString('base64');
    return { assetId, bytes: bytes.length, encoding: 'base64', content, version: artifactVersion(present(content)) };
  }

  // ── history ───────────────────────────────────────────────────────────

  /**
   * One page of a node's history or of the graph's activity, newest first,
   * each commit as the activity feed's `{ hash, timestamp, subject }`: the
   * full commit ID, the strict-ISO author date and the subject line — no
   * author name or e-mail. The first page reads the snapshot's revision;
   * every later page reads the revision its cursor carries, which must still
   * be in this graph's accepted history under the same generation.
   */
  private async history(name: 'nodeHistory' | 'activityLog', args: Record<string, unknown>, scope: ReadScope): Promise<ReadAnswer> {
    const limit = args.limit as number;
    const nodeId = name === 'nodeHistory' ? (args.nodeId as string) : undefined;
    const cursor = args.cursor === undefined ? null : decodeCursor(args.cursor as string, name, scope.generation, nodeId);
    const revision = cursor?.revision ?? scope.snapshot.revision;
    const offset = cursor?.offset ?? 0;
    if (cursor !== null && revision !== scope.snapshot.revision) await this.requireAccepted(scope, revision);

    let pathspec: string[] = [];
    if (nodeId !== undefined) {
      const file = revision === scope.snapshot.revision ? scope.snapshot.graph.get(nodeId)?.file : await this.nodeFileAt(scope, revision, nodeId);
      if (file === undefined) throw new GraphRefusal('no such node', 'ORK_NOT_FOUND');
      pathspec = ['--', file];
    }
    const take = Math.min(limit + 1, MAX_OFFSET + 1);
    let text: string;
    try {
      text = await scope.graph.seam.git(
        scope.graph.repository,
        'log',
        `--format=${ACTIVITY_FORMAT}`,
        '-n',
        String(take),
        '--skip',
        String(offset),
        revision,
        ...pathspec,
      );
    } catch (err) {
      throw new GraphRefusal(`the graph's history could not be read (${(err as Error)?.message ?? err})`, 'ORK_UNAVAILABLE');
    }
    const commits: ActivityCommit[] = parseActivityLog(text);
    const more = commits.length > limit;
    const page = more ? commits.slice(0, limit) : commits;
    const next = offset + page.length;
    const result: Record<string, unknown> = nodeId === undefined ? { commits: page } : { nodeId, commits: page };
    if (more && next > MAX_OFFSET) {
      // Never a last page that is not the last: past the deepest offset a cursor can carry, refuse outright.
      throw new GraphRefusal('this history is deeper than a cursor can page', 'ORK_LIMIT', { limit: 'size', reason: 'history-depth', maxOffset: MAX_OFFSET });
    }
    if (more) {
      result.nextCursor = encodeCursor({ op: name, generation: scope.generation, revision, offset: next, ...(nodeId === undefined ? {} : { nodeId }) });
    }
    return { result, revision };
  }

  /** A cursor's revision must be a commit of this graph's accepted history: the snapshot head or an ancestor of it. */
  private async requireAccepted(scope: ReadScope, revision: string): Promise<void> {
    const { seam, repository } = scope.graph;
    const contained =
      (await seam.gitOk(repository, 'cat-file', '-e', `${revision}^{commit}`)) &&
      (await seam.git(repository, 'rev-list', '-n1', `${scope.snapshot.revision}..${revision}`).catch(() => 'unknown')) === '';
    if (!contained) badCursor("names a revision outside this graph's accepted history");
  }

  /** The file a node lived in at an earlier revision: the one whose name carries its ID. */
  private async nodeFileAt(scope: ReadScope, revision: string, nodeId: string): Promise<string | undefined> {
    const tree = await this.treeAt(scope, revision);
    const files = [...tree.keys()].filter((path) => /^nodes\/.+\.md$/.test(path) && activityKeyOf(path) === nodeId);
    return files.length === 1 ? files[0] : undefined;
  }
}

/** The configuration the snapshot was loaded against, as JSON carries it. */
function configOf(scope: ReadScope): OrkConfig {
  const config = scope.snapshot.graph.taxonomy;
  if (config === undefined) throw new GraphRefusal('this graph has no readable configuration', 'ORK_UNAVAILABLE');
  return JSON.parse(JSON.stringify(config)) as OrkConfig;
}

/** `store.resolve`'s rule over the snapshot: exact ID, then unique ID prefix, then unique slug fragment. */
export function resolveRef(snapshot: CommittedSnapshot, ref: string): string {
  const { graph } = snapshot;
  if (graph.has(ref)) return ref;
  const needle = ref.toUpperCase();
  let matches = graph.all().filter((n) => n.fm.id.startsWith(needle));
  if (matches.length === 0) {
    const fragment = ref.toLowerCase();
    matches = graph.all().filter((n) => slugOf(n.file).includes(fragment));
  }
  if (matches.length === 1) return matches[0]!.fm.id;
  if (matches.length === 0) throw new GraphRefusal('no node matches that ref', 'ORK_NOT_FOUND');
  throw new GraphRefusal('that ref is ambiguous', 'ORK_AMBIGUOUS', { matches: matches.slice(0, 5).map((n) => n.fm.id) });
}

/**
 * The searchable part of a node's path, exactly as the store's `resolve`
 * reads it: `nodes/<ULID>-<slug>.md` → `<slug>`, the ULID optional for a
 * hand-named file, so `ork show <fragment>` and a remote `resolve` agree.
 */
function slugOf(file: string): string {
  return (/^nodes\/(?:[0-9A-Z]{26}-)?(.+)\.md$/.exec(file)?.[1] ?? '').toLowerCase();
}
