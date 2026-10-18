import {
  DEFAULT_PROMPTS,
  ORK_NAV_REFUSED,
  ORK_NAV_TARGET_INVALID,
  OrkError,
  missingSeedTypes,
  type DeclaredStatuses,
  type NodeFrontmatter,
  type OrkConfig,
} from '@ork/core';
import {
  RemoteError,
  bindingKeyVersion,
  edgeMembershipVersion,
  metaKeyVersion,
  requireCapabilities,
  type ContractError,
  type GraphRead,
  type OperationName,
  type Receipt,
  type RemoteNode,
} from '@ork/core/remote';
import { listQueryFromFlags, searchQueryFromFlags, type Filters } from './listing.js';
import { requireWindow, sendLocalNavigation, type LocalNavDeps } from './localNav.js';
import {
  newOperationId,
  nodeAfter,
  observe,
  recordedWrite,
  remoteNodeJson,
  remoteNodeLine,
  type RemoteSession,
  type Route,
} from './remote.js';
import { printJson, shortId } from './ui.js';

/**
 * The existing graph vocabulary over RemoteClient (ticket `01M44WRK8P`;
 * specification `01M44SZ5ZZ` §4, §8, §12).
 *
 * Every command here answers a migrated graph from its service and from
 * nothing else. Each one is one of three things, and the operation matrix in
 * `REMOTE_COMMANDS` says which:
 *
 * - **a served operation** — the command sends the catalogue operation it
 *   names and prints the service's answer with the local command's human
 *   lines and JSON keys, labelled with the service, graph, generation and
 *   revision the answer describes;
 * - **a served operation plus facts from the same revision** — where the
 *   local human output shows something the served result does not carry
 *   (`ls`'s hidden-count reasons, `frontier --blocked`'s blocker titles), a
 *   second read supplies it under the first read's generation, and the two
 *   answers must name one revision or the command refuses rather than mix
 *   two states of the graph;
 * - **local or unsupported** — native, source, daemon and observation
 *   commands never reach the service with a graph key, and the deferred
 *   observation commands answer unsupported with liveness unknown.
 *
 * There is no daemon RPC behind any of it, and no local fallback: a failure
 * here is the command's answer. Writes keep the remote base's discipline —
 * validated, recorded on this device under their operation ID before they
 * are sent, an uncertain answer held unknown under that ID — and a
 * precondition names the version this invocation read. A conflict is
 * reported with what the service sent back and is never retried with a
 * freshly read version.
 */

// ── the operation matrix ─────────────────────────────────────────────

export type RemoteRouting =
  | { kind: 'operation'; operations: readonly OperationName[]; note?: string }
  | { kind: 'local'; note: string }
  | { kind: 'refused'; note: string }
  | { kind: 'unsupported'; note: string };

/**
 * Every existing command, as a migrated graph answers it. A command missing
 * here does not exist; a command here with `operation` sends only the
 * operations it names.
 */
export const REMOTE_COMMANDS: Readonly<Record<string, RemoteRouting>> = {
  info: { kind: 'operation', operations: ['info'] },
  ls: { kind: 'operation', operations: ['list'], note: 'human hidden-count reasons: a second list, same revision, both default gates open' },
  show: { kind: 'operation', operations: ['resolve'] },
  log: { kind: 'operation', operations: ['resolve', 'nodeHistory'], note: 'every page, on the revision the first page named' },
  search: { kind: 'operation', operations: ['search'] },
  backlinks: { kind: 'operation', operations: ['resolve', 'backlinks'] },
  frontier: { kind: 'operation', operations: ['frontier'], note: '--blocked human lines: blocker titles from a snapshot of the same revision' },
  prompt: { kind: 'operation', operations: ['readPrompt'], note: 'a prompt the graph lacks is the built-in default, said on stderr — as locally' },
  export: { kind: 'operation', operations: ['export'] },
  body: { kind: 'operation', operations: ['resolve', 'setBody'], note: 'offline with a recorded base: a local draft (exit 4)' },
  create: { kind: 'operation', operations: ['resolve', 'create'] },
  status: { kind: 'operation', operations: ['resolve', 'setStatus'] },
  retitle: { kind: 'operation', operations: ['resolve', 'setTitle'] },
  retype: { kind: 'operation', operations: ['resolve', 'retype'] },
  parent: { kind: 'operation', operations: ['resolve', 'setParent'] },
  'edge add': { kind: 'operation', operations: ['resolve', 'addEdge'] },
  'edge rm': { kind: 'operation', operations: ['resolve', 'removeEdge'] },
  bind: { kind: 'operation', operations: ['resolve', 'setBindings'] },
  meta: { kind: 'operation', operations: ['resolve', 'setMeta'] },
  claim: { kind: 'operation', operations: ['resolve', 'claimInfo', 'claim'] },
  release: { kind: 'operation', operations: ['resolve', 'claimInfo', 'release', 'forceRelease'] },
  archive: { kind: 'operation', operations: ['resolve', 'archive'] },
  restore: { kind: 'operation', operations: ['resolve', 'restore'] },
  sync: { kind: 'operation', operations: ['info', 'sync'], note: 'publish-only catch-up: never pull, rebase or push' },
  'config add-type': { kind: 'operation', operations: ['info', 'addTypes'] },
  'migrate --adopt-seed-types': { kind: 'operation', operations: ['info', 'adoptSeedTypes'], note: '--dry-run reads info only' },
  'session close': { kind: 'operation', operations: ['resolve', 'readPrompt', 'closeout'] },
  'write-skill': {
    kind: 'operation',
    operations: ['info'],
    note: "renders local skill files from the graph taxonomy into the association's checkout or --dir; with neither, unavailable",
  },
  'remote op status': { kind: 'operation', operations: ['operationStatus'] },
  'remote op retry': { kind: 'operation', operations: ['operationStatus'], note: 'resends the recorded write under its original ID' },
  'remote graphs': { kind: 'operation', operations: ['listGraphs'] },
  'remote associate': { kind: 'operation', operations: ['listGraphs'] },
  'remote draft': { kind: 'operation', operations: ['resolve', 'body', 'setBody', 'operationStatus'], note: 'device drafts; sends only setBody' },
  tether: { kind: 'unsupported', note: 'observation is outside v1: unsupported, liveness unknown' },
  untether: { kind: 'unsupported', note: 'observation is outside v1: unsupported, liveness unknown' },
  tethers: { kind: 'unsupported', note: 'observation is outside v1: unsupported, liveness unknown' },
  zoom: {
    kind: 'operation',
    operations: ['resolve'],
    note: "the ref is resolved by the service; the navigation itself is owner-only local IPC to this home's window — never the daemon, never the service",
  },
  init: { kind: 'refused', note: 'would seed a local data branch for a migrated graph' },
  'migrate (format, --shared-daemon)': { kind: 'refused', note: 'local maintenance of a graph the service owns' },
  'daemon start': { kind: 'refused', note: 'would start a local graph writer for a migrated checkout' },
  'ui-credentials': { kind: 'refused', note: 'starts the local daemon; never for a migrated checkout' },
  'daemon status/stop/force-stop': { kind: 'local', note: "this device's home service; no graph key" },
  version: { kind: 'local', note: 'build identities; no graph key' },
  admin: { kind: 'local', note: 'private administrator socket with checked OS identity; never a graph key' },
  'migrate status/resume/recover/restore/prune': { kind: 'local', note: "this home's retained legacy migrations; no graph key" },
  'device-state': { kind: 'local', note: 'ClientPersistence on this device' },
  'remote profile': { kind: 'local', note: 'device records; the key stays in the OS credential store' },
};

// ── shared ───────────────────────────────────────────────────────────

interface Labels {
  serviceId: string;
  graphId: string;
  generation?: string;
  revision?: string;
}

function labelsOf(session: RemoteSession, read: { generation?: string; revision?: string }): Labels {
  return {
    serviceId: session.selection.serviceId,
    graphId: session.selection.graphId,
    ...(read.generation === undefined ? {} : { generation: read.generation }),
    ...(read.revision === undefined ? {} : { revision: read.revision }),
  };
}

async function read<T>(session: RemoteSession, name: OperationName, args: Record<string, unknown>): Promise<GraphRead<T>> {
  const answer = await session.client.read<T>(session.selection.graphId, name, args);
  observe(session, answer.generation);
  return answer;
}

/** How often a pair of reads is retried when a commit lands between them. */
const SAME_REVISION_ATTEMPTS = 3;

/**
 * Two reads that must describe one committed revision: the second names the
 * first's generation, and both answers must name the same revision. A commit
 * landing between them is retried a few times and then refused — an answer
 * stitched from two states of the graph is never printed.
 */
async function atOneRevision<A, B>(
  first: () => Promise<GraphRead<A>>,
  second: (generation: string | undefined) => Promise<GraphRead<B>>,
): Promise<[GraphRead<A>, GraphRead<B>]> {
  for (let attempt = 0; attempt < SAME_REVISION_ATTEMPTS; attempt += 1) {
    const a = await first();
    const b = await second(a.generation);
    if (a.revision !== undefined && a.revision === b.revision) return [a, b];
  }
  throw new RemoteError('the graph kept changing between the reads one answer needs; nothing was changed — run it again', 'ORK_UNAVAILABLE', {
    outcome: 'refused',
    details: { reason: 'revision-moved' },
  });
}

/** `nodeLine` for a projected node (the shared `nodeJson` shape a query result carries). */
export function projectionLine(node: Record<string, unknown>): string {
  const parts: string[] = [];
  if (node.archived === true) parts.push('📦 archived');
  if (node.blocked === true) parts.push('⛔ blocked');
  if (node.superseded === true) parts.push('↯ superseded');
  const badge = parts.length ? `  [${parts.join(', ')}]` : '';
  return `${shortId(String(node.id))}  ${String(node.status).padEnd(8)} ${String(node.type).padEnd(9)} ${String(node.title)}${badge}`;
}

/** A node read by ref: the node and the generation a write against it names. */
async function resolved(session: RemoteSession, ref: string): Promise<{ node: RemoteNode; generation: string; revision?: string }> {
  const answer = await session.client.resolve(session.selection.graphId, ref);
  observe(session, answer.generation);
  if (answer.generation === undefined) {
    throw new RemoteError('the service did not name its authority generation; nothing was sent', 'ORK_UNAVAILABLE', { outcome: 'refused' });
  }
  return { node: answer.result.node, generation: answer.generation, ...(answer.revision === undefined ? {} : { revision: answer.revision }) };
}

const fmOf = (node: RemoteNode): NodeFrontmatter => node.fm as unknown as NodeFrontmatter;

/** One write, recorded under a fresh operation ID before it is sent. */
async function send(
  session: RemoteSession,
  operation: OperationName,
  generation: string,
  args: Record<string, unknown>,
): Promise<{ operationId: string; result: Record<string, unknown>; receipt: Receipt; labels: Labels }> {
  const operationId = newOperationId(undefined);
  const written = await recordedWrite(session, operation, { operationId, expectGeneration: generation, ...args });
  return { operationId, result: written.result, receipt: written.receipt, labels: labelsOf(session, written) };
}

/** A node write's answer, printed as the local command prints the node it changed. */
async function printNodeWrite(
  session: RemoteSession,
  written: Awaited<ReturnType<typeof send>>,
  nodeId: string,
  json: boolean,
): Promise<void> {
  const node = await nodeAfter(session, written.result, nodeId);
  if (json) printJson({ ...remoteNodeJson(node, written.labels), operationId: written.operationId, receipt: written.receipt });
  else process.stdout.write(`${remoteNodeLine(node)}\n`);
}

// ── reads ─────────────────────────────────────────────────────────────

/** `ork ls`: the served `list` query, with the local lines, hidden count and JSON keys. */
export async function remoteList(session: RemoteSession, ref: string | undefined, opts: Filters & { tree?: boolean }, json: boolean): Promise<void> {
  const query: Record<string, unknown> = { ...listQueryFromFlags(opts), ...(ref ? { rootRef: ref } : {}) };
  type ListAnswer = { nodes: Record<string, unknown>[]; hidden: number; problems: Array<{ file: string; message: string }> };
  const shown = await read<ListAnswer>(session, 'list', query);
  if (json) {
    printJson({ ...shown.result, ...labelsOf(session, shown) });
    return;
  }
  let answer = shown;
  let reasons: Array<{ reason: string; count: number }> = [];
  if (shown.result.hidden > 0) {
    // The reasons are the local walk's: the same root/depth walk with both
    // default gates open (an archived-only filter stays one), every node it
    // adds over the shown walk counted once, archived first. Both answers
    // must describe one revision.
    const open = { ...query, hiddenTypes: 'include', archived: query.archived === 'only' ? 'only' : 'include' };
    const [a, b] = await atOneRevision(
      () => read<ListAnswer>(session, 'list', query),
      (generation) => read<ListAnswer>(session, 'list', { ...open, ...(generation === undefined ? {} : { expectGeneration: generation }) }),
    );
    answer = a;
    const seen = new Set(a.result.nodes.map((n) => n.id));
    const counts = new Map<string, number>();
    for (const node of b.result.nodes) {
      if (seen.has(node.id)) continue;
      const reason = node.archived === true ? 'archived' : String(node.type);
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
    reasons = [...counts].map(([reason, count]) => ({ reason, count }));
  }
  // Depth below the listing root, from the walk order the service answered in.
  const depth = new Map<unknown, number>();
  const lines = answer.result.nodes.map((node) => {
    const d = depth.has(node.parent) ? depth.get(node.parent)! + 1 : 0;
    depth.set(node.id, d);
    return `${'  '.repeat(d)}${projectionLine(node)}`;
  });
  process.stdout.write(lines.length ? lines.join('\n') + '\n' : '(empty)\n');
  if (answer.result.hidden > 0) {
    const parts = reasons.map(({ reason, count }) => `${count} ${reason}`).join(', ');
    process.stdout.write(`(${answer.result.hidden} hidden — ${parts}; --all shows everything)\n`);
  }
  for (const problem of answer.result.problems) process.stderr.write(`warn: ${problem.file}: ${problem.message}\n`);
}

/** `ork search`: the served `search` query. */
export async function remoteSearch(session: RemoteSession, query: string, opts: Filters, json: boolean): Promise<void> {
  if (query.trim() === '') throw new OrkError('search needs a non-empty query', 'ORK_ERROR');
  type SearchAnswer = { query: string; count: number; results: Record<string, unknown>[] };
  const answer = await read<SearchAnswer>(session, 'search', { ...searchQueryFromFlags(query, opts) });
  if (json) {
    printJson({ ...answer.result, ...labelsOf(session, answer) });
    return;
  }
  if (answer.result.results.length === 0) {
    process.stdout.write('(no matches)\n');
    return;
  }
  for (const hit of answer.result.results) {
    process.stdout.write(`${projectionLine(hit)}\n`);
    if (hit.excerpt) process.stdout.write(`    ${String(hit.excerpt)}\n`);
  }
}

/** `ork backlinks`: the ref resolved, then the served `backlinks`. */
export async function remoteBacklinks(session: RemoteSession, ref: string, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  type BacklinksAnswer = { id: string; count: number; backlinks: Record<string, unknown>[] };
  const answer = await read<BacklinksAnswer>(session, 'backlinks', { nodeId: node.fm.id, expectGeneration: generation });
  if (json) {
    printJson({ ...answer.result, ...labelsOf(session, answer) });
    return;
  }
  if (answer.result.backlinks.length === 0) {
    process.stdout.write('(none)\n');
    return;
  }
  for (const link of answer.result.backlinks) process.stdout.write(`←${String(link.edgeType).padEnd(11)} ${projectionLine(link)}\n`);
}

/** `ork frontier`: the served `frontier` under the named map. */
export async function remoteFrontier(session: RemoteSession, ref: string, opts: { tree?: boolean; blocked?: boolean }, json: boolean): Promise<void> {
  type FrontierAnswer = { map: string | null; mode: string; count: number; nodes: Record<string, unknown>[] };
  const args = { rootRef: ref, recursive: !!opts.tree, blocked: !!opts.blocked };
  const first = await read<FrontierAnswer>(session, 'frontier', args);
  if (json) {
    printJson({ ...first.result, ...labelsOf(session, first) });
    return;
  }
  let answer = first;
  let titles = new Map<string, string>();
  if (first.result.nodes.some((n) => Array.isArray(n.blockers) && n.blockers.length > 0)) {
    // Blocker titles, from the snapshot of the very revision the frontier describes.
    const [a, b] = await atOneRevision(
      () => read<FrontierAnswer>(session, 'frontier', args),
      (generation) => read<{ nodes: Array<{ fm: { id: string; title: string } }> }>(session, 'snapshot', generation === undefined ? {} : { expectGeneration: generation }),
    );
    answer = a;
    titles = new Map(b.result.nodes.map((n) => [n.fm.id, n.fm.title]));
  }
  if (answer.result.nodes.length === 0) {
    process.stdout.write('(none)\n');
    return;
  }
  for (const node of answer.result.nodes) {
    process.stdout.write(`${projectionLine(node)}\n`);
    for (const id of (node.blockers as string[] | undefined) ?? []) {
      const title = titles.get(id);
      if (title !== undefined) process.stdout.write(`    blocked by ${shortId(id)}  ${title}\n`);
    }
  }
}

/**
 * `ork log`: the node's history, every page, on the one revision the first
 * page named. Each commit keeps the local `{ sha, date, subject }` keys —
 * the abbreviated hash and the author's date — beside its full `hash` and
 * `timestamp`, and the human lines are the local `%h %ad %s` shape.
 */
export async function remoteLog(session: RemoteSession, ref: string, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  type Page = { nodeId: string; commits: Array<{ hash: string; timestamp: string; subject: string }>; nextCursor?: string };
  const commits: Page['commits'] = [];
  let revision: string | undefined;
  let cursor: string | undefined;
  do {
    const page: GraphRead<Page> = await read<Page>(session, 'nodeHistory', {
      nodeId: node.fm.id,
      limit: 500,
      expectGeneration: generation,
      ...(cursor === undefined ? {} : { cursor }),
    });
    revision ??= page.revision;
    commits.push(...page.result.commits);
    cursor = page.result.nextCursor;
  } while (cursor !== undefined);
  const entries = commits.map((c) => ({ sha: c.hash.slice(0, 7), date: c.timestamp.slice(0, 10), subject: c.subject, hash: c.hash, timestamp: c.timestamp }));
  if (json) {
    printJson({ id: node.fm.id, commits: entries, ...labelsOf(session, { generation, ...(revision === undefined ? {} : { revision }) }) });
    return;
  }
  if (entries.length > 0) process.stdout.write(entries.map((e) => `${e.sha} ${e.date} ${e.subject}`).join('\n') + '\n');
}

/** `ork prompt`: the committed template, or the built-in default when the graph has none — as locally. */
export async function remotePrompt(session: RemoteSession, name: string, json: boolean): Promise<void> {
  let body: string;
  let source: 'graph' | 'defaults' = 'graph';
  let extra: Record<string, unknown> = {};
  try {
    const answer = await read<{ name: string; body: string; version: string }>(session, 'readPrompt', { name });
    body = answer.result.body;
    extra = { version: answer.result.version, ...labelsOf(session, answer) };
  } catch (err) {
    const seed = DEFAULT_PROMPTS[name];
    if (!(err instanceof RemoteError) || err.code !== 'ORK_NOT_FOUND' || seed === undefined) throw err;
    body = seed;
    source = 'defaults';
    process.stderr.write(`note: '${name}' is not on the data branch — built-in default\n`);
  }
  if (json) printJson({ name, source, body, ...extra });
  else process.stdout.write(body + (body.endsWith('\n') ? '' : '\n'));
}

/**
 * `ork export`: the served `export` — format, configuration, every node with
 * its body, every loader problem. A checkout's `branch`, `repoRoot` and
 * `dataDir` have no counterpart on a service, which never answers with a
 * server path; the document names the service, graph, generation and
 * revision instead.
 */
export async function remoteExport(session: RemoteSession): Promise<void> {
  const answer = await read<{ format: number; config: OrkConfig; nodes: unknown[]; problems: unknown[] }>(session, 'export', {});
  const { format, ...rest } = answer.result;
  printJson({ format, ...labelsOf(session, answer), ...rest });
}

/** The graph taxonomy for `write-skill`, from the service. */
export async function remoteTaxonomy(session: RemoteSession): Promise<OrkConfig> {
  return (await read<{ config: OrkConfig }>(session, 'info', {})).result.config;
}

// ── node writes ───────────────────────────────────────────────────────

/** `ork status` / `retitle` / `retype`: one scalar field, compared against the version this invocation read. */
export async function remoteFieldWrite(
  session: RemoteSession,
  verb: 'status' | 'retitle' | 'retype',
  ref: string,
  value: string,
  json: boolean,
): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  const v = node.versions as { title: string; statusType: string; frontmatter: string };
  const id = node.fm.id;
  const written =
    verb === 'status'
      ? await send(session, 'setStatus', generation, { nodeId: id, status: value, expectVersion: v.statusType })
      : verb === 'retitle'
        ? await send(session, 'setTitle', generation, { nodeId: id, title: value, expectVersion: v.title })
        : await send(session, 'retype', generation, { nodeId: id, type: value, expectVersion: v.statusType, expectFrontmatterVersion: v.frontmatter });
  await printNodeWrite(session, written, id, json);
}

export async function remoteParent(session: RemoteSession, ref: string, newParent: string | undefined, root: boolean, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  if (!root && !newParent) throw new OrkError('pass a new parent ref or --root', 'ORK_ERROR');
  const parent = root ? null : (await resolved(session, newParent!)).node.fm.id;
  const v = node.versions as { parent: string };
  const written = await send(session, 'setParent', generation, { nodeId: node.fm.id, parent, expectVersion: v.parent });
  await printNodeWrite(session, written, node.fm.id, json);
}

export async function remoteEdge(session: RemoteSession, verb: 'add' | 'rm', ref: string, type: string, target: string, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  const to = (await resolved(session, target)).node.fm.id;
  // Membership of exactly this (type, to) tuple, from the frontmatter this invocation read.
  const expectVersion = edgeMembershipVersion(fmOf(node), type, to);
  const written = await send(session, verb === 'add' ? 'addEdge' : 'removeEdge', generation, { nodeId: node.fm.id, edgeType: type, to, expectVersion });
  await printNodeWrite(session, written, node.fm.id, json);
}

export async function remoteBind(session: RemoteSession, ref: string, patch: Record<string, number | string | null>, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  const expectVersions = Object.fromEntries(Object.keys(patch).map((key) => [key, bindingKeyVersion(fmOf(node), key)]));
  const written = await send(session, 'setBindings', generation, { nodeId: node.fm.id, patch, expectVersions });
  await printNodeWrite(session, written, node.fm.id, json);
}

export async function remoteMeta(session: RemoteSession, ref: string, patch: Record<string, unknown>, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  const expectVersions = Object.fromEntries(Object.keys(patch).map((key) => [key, metaKeyVersion(fmOf(node), key)]));
  const written = await send(session, 'setMeta', generation, { nodeId: node.fm.id, patch, expectVersions });
  await printNodeWrite(session, written, node.fm.id, json);
}

export async function remoteArchive(session: RemoteSession, verb: 'archive' | 'restore', ref: string, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  const v = node.versions as { archived: string };
  const written = await send(session, verb, generation, { nodeId: node.fm.id, expectVersion: v.archived });
  await printNodeWrite(session, written, node.fm.id, json);
}

// ── claims ────────────────────────────────────────────────────────────

type ClaimInfo = { nodeId: string; claim: { owner: string; token: string | null } | null; claimVersion: string; node: RemoteNode };

async function claimInfo(session: RemoteSession, nodeId: string, generation?: string): Promise<GraphRead<ClaimInfo>> {
  return read<ClaimInfo>(session, 'claimInfo', { nodeId, ...(generation === undefined ? {} : { expectGeneration: generation }) });
}

/** `ork claim <ref>` inspects; `--owner` acquires. A conflict names the holder, as locally. */
export async function remoteClaim(session: RemoteSession, ref: string, owner: string | undefined, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  if (owner === undefined) {
    const info = await claimInfo(session, node.fm.id, generation);
    const held = info.result.claim;
    const labels = labelsOf(session, info);
    if (json) {
      printJson({
        id: info.result.nodeId,
        claimed: held !== null,
        owner: held?.owner ?? null,
        token: held?.token ?? null,
        node: remoteNodeJson(info.result.node, labels),
        claimVersion: info.result.claimVersion,
        ...labels,
      });
      return;
    }
    process.stdout.write(`${remoteNodeLine(info.result.node)}\n`);
    if (held === null) process.stdout.write('unclaimed\n');
    else {
      process.stdout.write(`claimed by ${held.owner}\n`);
      process.stdout.write(`node    ${info.result.nodeId}\n`);
      process.stdout.write(
        held.token === null
          ? 'token   none — a claim from before tokens; `ork release <ref> --force` is its only exit\n'
          : `token   ${held.token}\n`,
      );
    }
    return;
  }
  let written: Awaited<ReturnType<typeof send>>;
  try {
    written = await send(session, 'claim', generation, { nodeId: node.fm.id, owner });
  } catch (err) {
    if (err instanceof RemoteError && err.code === 'ORK_CLAIM_CONFLICT' && json) {
      printJson({ error: err.toJSON(), id: node.fm.id, owner: (err.details as { owner?: unknown }).owner ?? null });
      process.exit(1);
    }
    throw err;
  }
  const after = await nodeAfter(session, written.result, node.fm.id);
  const token = written.result.token as string;
  const holder = written.result.owner as string;
  if (json) {
    printJson({
      id: node.fm.id,
      claimed: true,
      owner: holder,
      token,
      node: remoteNodeJson(after, written.labels),
      claimVersion: written.result.claimVersion,
      ...written.labels,
      operationId: written.operationId,
      receipt: written.receipt,
    });
    return;
  }
  process.stdout.write(`${remoteNodeLine(after)}\n`);
  process.stdout.write(`claimed by ${holder}\n`);
  process.stdout.write(`node    ${node.fm.id}\n`);
  process.stdout.write(`token   ${token}\n`);
}

/**
 * `ork release --token` gives back the claim the token names; `--force`
 * breaks the claim this invocation inspected and only that one, so a claim
 * taken in between is never broken by accident.
 */
export async function remoteRelease(session: RemoteSession, ref: string, opts: { token?: string; force?: boolean }, json: boolean): Promise<void> {
  const { node, generation } = await resolved(session, ref);
  const inspected = await claimInfo(session, node.fm.id, generation);
  const owner = inspected.result.claim?.owner ?? null;
  const written =
    opts.force === true
      ? await send(session, 'forceRelease', generation, { nodeId: node.fm.id, expectClaimVersion: inspected.result.claimVersion })
      : await send(session, 'release', generation, { nodeId: node.fm.id, token: opts.token as string });
  const after = await nodeAfter(session, written.result, node.fm.id);
  const forced = opts.force === true;
  if (json) {
    printJson({
      id: node.fm.id,
      released: true,
      owner,
      forced,
      node: remoteNodeJson(after, written.labels),
      ...written.labels,
      operationId: written.operationId,
      receipt: written.receipt,
    });
    return;
  }
  process.stdout.write(`${remoteNodeLine(after)}\n`);
  process.stdout.write(
    owner === null ? 'nothing was claimed\n' : `released ${owner}'s claim${forced ? ' (forced — its token was not checked)' : ''}\n`,
  );
}

// ── closeout ──────────────────────────────────────────────────────────

/**
 * `ork session close`: the local command's checks, then the sanctioned
 * `closeout` — an immutable session record under the parent. It starts no
 * execution session and is not a generic create.
 */
export async function remoteCloseout(session: RemoteSession, ref: string, summaryText: string, title: string | undefined, json: boolean): Promise<void> {
  const { node: target, generation } = await resolved(session, ref);
  const summary = summaryText.trim();
  if (summary === '') throw new OrkError('a close-out summary is required — pass --stdin or --file (blank refused)', 'ORK_ERROR');
  const template = await read<{ body: string }>(session, 'readPrompt', { name: 'close.md' })
    .then((answer) => answer.result.body)
    .catch(() => null);
  if (template && summary === template.trim()) throw new OrkError('summary is the untouched template — fill it in', 'ORK_ERROR');
  if (summary.replace(/\s/g, '').length < 40) throw new OrkError('summary is too thin to be a durable artifact — say what changed', 'ORK_ERROR');
  const written = await send(session, 'closeout', generation, {
    parentId: target.fm.id,
    markdown: summary,
    title: title ?? `session: ${target.fm.title}`,
  });
  const node = await nodeAfter(session, written.result, written.result.nodeId as string);
  if (json) printJson({ ...remoteNodeJson(node, written.labels, true), operationId: written.operationId, receipt: written.receipt });
  else process.stdout.write(`closed → ${node.fm.id}  ${session.selection.serviceId}/${session.selection.graphId}\n`);
}

// ── taxonomy ──────────────────────────────────────────────────────────

type Info = { config: OrkConfig; configVersion: string };

async function info(session: RemoteSession): Promise<{ read: GraphRead<Info>; generation: string }> {
  const answer = await read<Info>(session, 'info', {});
  if (answer.generation === undefined) {
    throw new RemoteError('the service did not name its authority generation; nothing was sent', 'ORK_UNAVAILABLE', { outcome: 'refused' });
  }
  return { read: answer, generation: answer.generation };
}

/** What a taxonomy write answered: the names it added; everything else it was asked for was already there. */
export interface RemoteTypeAdditions {
  added: string[];
  present: string[];
}

/**
 * A declaration is sent only to a service that says it reads one
 * (`typeStatuses`): an older service would refuse the field, and a request
 * that names only types still goes to any service that serves `addTypes`.
 */
async function requireTypeStatuses(session: RemoteSession): Promise<void> {
  try {
    requireCapabilities(await session.client.capabilities(), { operations: ['addTypes'], features: ['typeStatuses'] });
  } catch (err) {
    if (err instanceof RemoteError) throw err;
    const e = err as ContractError;
    throw new RemoteError(`${e.message}; the service cannot add a type with declared statuses, so nothing was sent`, e.code ?? 'ORK_CAPABILITY_UNSUPPORTED', {
      outcome: 'refused',
      details: e.details,
    });
  }
}

export async function remoteAddTypes(
  session: RemoteSession,
  names: string[] | 'seed',
  json: boolean,
  render: (result: RemoteTypeAdditions) => void,
  statuses?: DeclaredStatuses,
): Promise<void> {
  const declared = statuses !== undefined && Object.keys(statuses).length > 0 ? statuses : undefined;
  if (declared !== undefined) await requireTypeStatuses(session);
  const { read: current, generation } = await info(session);
  const written =
    names === 'seed'
      ? await send(session, 'adoptSeedTypes', generation, { expectConfigVersion: current.result.configVersion })
      : await send(session, 'addTypes', generation, { names, ...(declared === undefined ? {} : { statuses: declared }), expectConfigVersion: current.result.configVersion });
  const added = (written.result.added as string[] | undefined) ?? [];
  const asked = names === 'seed' ? [] : names;
  const result = { added, present: asked.filter((name) => !added.includes(name)) };
  if (json) {
    printJson({ ...result, configVersion: written.result.configVersion, ...written.labels, operationId: written.operationId, receipt: written.receipt });
  } else render(result);
}

/** `migrate --adopt-seed-types --dry-run`: the seed types the graph's live taxonomy lacks. Reads only. */
export async function remoteMissingSeedTypes(session: RemoteSession): Promise<{ missing: string[]; labels: Labels }> {
  const { read: current } = await info(session);
  return { missing: missingSeedTypes(Object.keys(current.result.config.types)), labels: labelsOf(session, current) };
}

// ── sync ──────────────────────────────────────────────────────────────

/**
 * `ork sync` for a migrated graph: a durable publication catch-up request,
 * never a pull, rebase or push. Its receipt acknowledges the obligation; the
 * answer reports three different facts separately — the accepted revision,
 * what is published to GitHub, and what a recovery checkpoint covers — and
 * says unknown where the service reports none.
 */
export async function remoteSync(session: RemoteSession, json: boolean): Promise<void> {
  const { generation } = await info(session);
  const written = await send(session, 'sync', generation, {});
  const r = written.result as {
    acceptedRevision?: string;
    scheduledTarget?: string;
    publication?: Record<string, unknown>;
    recovery?: Record<string, unknown>;
  };
  const published = r.publication ?? { state: 'unknown' };
  const recoverable = r.recovery ?? { state: 'unknown' };
  if (json) {
    printJson({
      ...written.labels,
      operationId: written.operationId,
      receipt: written.receipt,
      accepted: { revision: r.acceptedRevision ?? null, scheduledTarget: r.scheduledTarget ?? null },
      published,
      recoverable,
    });
    return;
  }
  const short = (rev: unknown) => (typeof rev === 'string' ? rev.slice(0, 12) : 'none');
  const state = (s: Record<string, unknown>) => (s.state === 'unavailable' ? 'unknown (the service reports no status)' : String(s.state));
  const why = (s: Record<string, unknown>) => (typeof s.reason === 'string' ? ` — ${s.reason}` : '');
  const out = process.stdout;
  out.write(`accepted     ${short(r.acceptedRevision)}  catch-up requested (operation ${written.operationId})\n`);
  out.write(
    `published    ${short(published.publishedRevision)}  ${state(published)}` +
      `${published.upToDate === true ? ', up to date' : published.upToDate === false ? ', behind' : ''}${why(published)}\n`,
  );
  const last = recoverable.lastRecoverable as { revision?: string } | undefined;
  out.write(
    `recoverable  ${short(last?.revision)}  ${state(recoverable)}` +
      `${recoverable.upToDate === true ? ', up to date' : recoverable.upToDate === false ? ', behind' : ''}${why(recoverable)}\n`,
  );
}

// ── unsupported and local-only ────────────────────────────────────────

/**
 * `ork zoom` for a migrated graph: point this home's open window at a node,
 * locally, with no daemon (ticket `01M44WRW8H`; specification `01M44SZ5ZZ`
 * §4 and §8).
 *
 * In this order, so the cheap local answer comes first and nothing leaves the
 * device for a window that is not there:
 *
 * 1. **A window.** No compatible window holding this home is `ORK_NO_UI`,
 *    before anything is read or written — no window and no daemon is
 *    started, and the service hears nothing.
 * 2. **The node.** The ref is resolved by the graph's service, exactly as
 *    `ork show` resolves it, so a typo is `ORK_NOT_FOUND` and the window is
 *    only ever handed a full node ID.
 * 3. **The navigation.** Service, graph and node IDs and a navigation ID go
 *    to the window over owner-only local IPC (`localNav.ts`). Its answer is
 *    reported as the daemon's always was: navigated; `ORK_NAV_REFUSED` and
 *    `ORK_NAV_TARGET_INVALID` with its reason; `ORK_UNKNOWN_DELIVERY` (exit
 *    3) when it took the request and did not answer.
 *
 * Nothing in it writes the graph, starts or signals a process, or touches
 * ATC; the window opens the graph through this device's own profile for that
 * service, and no path is carried either way.
 */
export async function remoteZoom(
  session: RemoteSession,
  ref: string,
  opts: { newTab: boolean; json: boolean; home: string },
  deps: LocalNavDeps = {},
): Promise<void> {
  const home = requireWindow(opts.home);
  const answer = await session.client.resolve(session.selection.graphId, ref);
  observe(session, answer.generation);
  const fm = answer.result.node.fm as Record<string, unknown>;
  const id = String(fm.id);
  const labels = labelsOf(session, answer);
  const result = await sendLocalNavigation(
    home,
    { serviceId: session.selection.serviceId, graphId: session.selection.graphId, nodeId: id, form: opts.newTab ? 'new-tab' : 'plain' },
    deps,
  );
  // The window's three answers, and only the first is a success — reported
  // before anything is printed, so `--json` is one document.
  if (result.outcome === 'refused') {
    throw Object.assign(
      new OrkError(`the ork window would not navigate to ${shortId(id)}: ${result.reason ?? 'it did not say why'}`, ORK_NAV_REFUSED),
      { details: { ...labels, id, navigation: result.navigation } },
    );
  }
  if (result.outcome === 'invalid') {
    throw Object.assign(
      new OrkError(
        `the ork window reached that graph and could not navigate to ${shortId(id)}: ${result.reason ?? 'the node is not there'}`,
        ORK_NAV_TARGET_INVALID,
      ),
      { details: { ...labels, id, navigation: result.navigation } },
    );
  }
  if (opts.json) printJson({ id, newTab: opts.newTab, navigation: result.navigation, outcome: result.outcome, reason: result.reason, ...labels });
  else process.stdout.write(`zoomed ${shortId(id)}${opts.newTab ? ' in a new tab' : ''} — ${String(fm.title)}\n`);
}

/**
 * The observation commands for a migrated graph: tethers are machine-local
 * daemon liveness, and v1 has none to report. The answer is unsupported with
 * liveness unknown — never a fabricated "untethered", "no tethers" or
 * "connected" — and nothing is sent anywhere.
 */
export function deferredObservation(route: Extract<Route, { kind: 'remote' }>, command: string): OrkError {
  return Object.assign(
    new OrkError(
      `${command} is not supported for a migrated graph in v1 (service ${route.selection.serviceId}, graph ${route.selection.graphId}): ` +
        'tethers and presence are not provided, so liveness is unknown. nothing was sent and no local service was started',
      'ORK_CAPABILITY_UNSUPPORTED',
    ),
    { details: { liveness: 'unknown', command } },
  );
}

/** A native or source-checkout action this device cannot perform for a migrated graph without an explicit checkout. */
export const ORK_NATIVE_UNAVAILABLE = 'ORK_NATIVE_UNAVAILABLE';

/** A local action that must not run for a migrated graph: it would start or write a local graph authority. */
export function localRefusal(route: Extract<Route, { kind: 'remote' }>, command: string, why: string): OrkError {
  return new OrkError(
    `${command} is refused for a migrated graph (service ${route.selection.serviceId}, graph ${route.selection.graphId}): ${why}. ` +
      'nothing was sent and no local service was started',
    'ORK_CAPABILITY_UNSUPPORTED',
  );
}
