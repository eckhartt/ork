import {
  statusCategory,
  type ActivityCommit,
  type GraphSnapshot,
  type NodeSnapshot,
  type OrkConfig,
} from '@ork/core/types';
import { CATEGORY_COLOR, UNKNOWN_CATEGORY_COLOR } from './palette.js';

/**
 * The activity feed's derivation — the pure half of the drawer.
 *
 * Every graph mutation is a git commit with a parseable subject; the daemon's
 * `activityLog` RPC hands the raw recent log over, and everything the drawer
 * shows is derived here: raw log → drop `layout:` → bound the window → parse
 * subjects → resolve current titles/types from the snapshot → coalesce
 * same-node bursts → group by day. The derivation is re-run whole on new data,
 * never patched in place.
 *
 * The subject grammar this parses is the store's (`store.ts` writes every
 * subject); the presentation rules are the activity-log design handoff's, with
 * one geometry change ruled at claim time: the feed is a bottom drawer with
 * one-row entries, so a coalesced burst's secondary verbs run inline after the
 * row instead of stacking beneath it.
 */

/** The feed's window: the last 50 commits AFTER `layout:` exclusions. */
export const ENTRY_WINDOW = 50;

/**
 * Raw commits the drawer asks the daemon for. `layout:` runs are ~11% of the
 * live log but arrive in bursts, so the fetch carries several times the entry
 * window to reliably leave 50 real commits after the drop.
 */
export const RAW_WINDOW = 200;

/**
 * The burst-coalescing window, confirmed against the live log rather than
 * assumed from the prototype's "one minute": commits inside a genuine burst
 * (a lane close-out's bind → body → status → session create) land 1–3 seconds
 * apart, while separate acts on the same node sit minutes apart (the closest
 * observed pair of distinct acts was 2m05s). Sixty seconds cleanly bisects
 * the two populations.
 */
export const COALESCE_WINDOW_MS = 60_000;

export type NodeVerbKind =
  | 'create'
  | 'status'
  | 'body'
  | 'meta'
  | 'bind'
  | 'edge'
  | 'unedge'
  | 'reparent'
  | 'retitle'
  | 'retype'
  | 'archive'
  | 'restore'
  /** A folded session-node create — never parsed, only produced by coalescing. */
  | 'session';

export type ParsedSubject =
  | { kind: 'layout' }
  | { kind: 'system'; keyword: 'config' | 'migrate'; text: string }
  | {
      kind: 'node';
      verb: Exclude<NodeVerbKind, 'session'>;
      id: string;
      /** create only: the slug the subject carries (never shown as a title). */
      slug?: string;
      /** status only: the target status name. */
      status?: string;
      /** bind only. */
      fields?: string[];
      /** edge / unedge only. */
      edgeType?: string;
      target?: string;
      /** reparent only: a node id or 'root'. */
      dest?: string;
      /** retype only: the new type. */
      type?: string;
    }
  /** A subject no rule matches — counted in the window, drawn as nothing. */
  | { kind: 'unknown' };

/**
 * One subject line against the store's grammar. Every shape here is written by
 * exactly one call site in `store.ts`; `archive`/`restore` carry the
 * `(status <name>)` suffix and `retype` may carry a translated-status suffix,
 * both verified there rather than taken from the design doc.
 */
export function parseSubject(subject: string): ParsedSubject {
  if (/^layout: /.test(subject)) return { kind: 'layout' };
  const config = /^config: (.*)$/.exec(subject);
  if (config) return { kind: 'system', keyword: 'config', text: config[1]! };
  const migrate = /^(?:migrate|ork init): (.*)$/.exec(subject);
  if (migrate) return { kind: 'system', keyword: 'migrate', text: migrate[1]! };

  let m = /^node: create (\S+) (\S+)$/.exec(subject);
  if (m) return { kind: 'node', verb: 'create', id: m[1]!, slug: m[2]! };
  m = /^node: status (\S+) → (.+)$/.exec(subject);
  if (m) return { kind: 'node', verb: 'status', id: m[1]!, status: m[2]! };
  m = /^node: (body|meta|retitle) (\S+)$/.exec(subject);
  if (m) return { kind: 'node', verb: m[1] as 'body' | 'meta' | 'retitle', id: m[2]! };
  m = /^node: bind (\S+) \((.*)\)$/.exec(subject);
  if (m) return { kind: 'node', verb: 'bind', id: m[1]!, fields: m[2]!.split(',').filter(Boolean) };
  m = /^node: (un)?edge (\S+) -(.+)→ (\S+)$/.exec(subject);
  if (m) {
    return {
      kind: 'node',
      verb: m[1] ? 'unedge' : 'edge',
      id: m[2]!,
      edgeType: m[3]!,
      target: m[4]!,
    };
  }
  m = /^node: reparent (\S+) → (\S+)$/.exec(subject);
  if (m) return { kind: 'node', verb: 'reparent', id: m[1]!, dest: m[2]! };
  m = /^node: retype (\S+) → (\S+)( \(status .+ → .+\))?$/.exec(subject);
  if (m) return { kind: 'node', verb: 'retype', id: m[1]!, type: m[2]! };
  m = /^node: (archive|restore) (\S+) \(status .+\)$/.exec(subject);
  if (m) return { kind: 'node', verb: m[1] as 'archive' | 'restore', id: m[2]! };
  return { kind: 'unknown' };
}

export interface ActivityVerb {
  kind: NodeVerbKind;
  /** What the row reads — 'created', 'status → done', 'bound pr, branch'. */
  text: string;
  /** status only: the target name, so the colour can be derived per node type. */
  status?: string;
}

/** One inline fragment after the row's fixed columns: `· meta changed`, `→ root`. */
export interface Secondary {
  marker: '·' | '→';
  text: string;
}

export interface NodeEntry {
  kind: 'node';
  nodeId: string;
  /** Lowercase 8-char prefix — the meta line's id. */
  shortId: string;
  /** Always the CURRENT title from the snapshot, never the subject's slug. */
  title: string;
  /** Current type from the snapshot, undefined for a node it does not hold. */
  type: string | undefined;
  archived: boolean;
  lead: ActivityVerb;
  secondary: Secondary[];
  /** Newest commit in the burst, ms epoch. */
  timestamp: number;
  hashes: string[];
}

export interface SystemEntry {
  kind: 'system';
  keyword: 'config' | 'migrate';
  text: string;
  timestamp: number;
  hash: string;
}

export type ActivityEntry = NodeEntry | SystemEntry;

const shortId = (id: string): string => id.slice(0, 8).toLowerCase();

function verbText(parsed: Extract<ParsedSubject, { kind: 'node' }>): ActivityVerb {
  switch (parsed.verb) {
    case 'create':
      return { kind: 'create', text: 'created' };
    case 'status':
      return { kind: 'status', text: `status → ${parsed.status}`, status: parsed.status };
    case 'body':
      return { kind: 'body', text: 'body edited' };
    case 'meta':
      // The honest label: the subject does not name the key, and a claim, a
      // release and a hitl flag all read identically. See the drawer's notes.
      return { kind: 'meta', text: 'meta changed' };
    case 'bind':
      return { kind: 'bind', text: `bound ${(parsed.fields ?? []).join(', ')}` };
    case 'edge':
      return { kind: 'edge', text: `${parsed.edgeType} edge added` };
    case 'unedge':
      return { kind: 'unedge', text: `${parsed.edgeType} edge removed` };
    case 'reparent':
      return { kind: 'reparent', text: 'reparented' };
    case 'retitle':
      return { kind: 'retitle', text: 'retitled' };
    case 'retype':
      return { kind: 'retype', text: `retyped → ${parsed.type}` };
    case 'archive':
      return { kind: 'archive', text: 'archived' };
    case 'restore':
      return { kind: 'restore', text: 'restored' };
  }
}

/**
 * Which verb leads a coalesced burst. The spec fixes the head of the order —
 * status leads if present, else create > status > body > bind > meta — and is
 * silent on the rest; the middle slots the remaining verbs by how much graph
 * news they carry, above the routine three. 'session' never leads: it is a
 * fold-in, not an act on the entry's node.
 */
const LEAD_RANK: readonly NodeVerbKind[] = [
  'create',
  'status',
  'archive',
  'restore',
  'retype',
  'retitle',
  'reparent',
  'edge',
  'unedge',
  'body',
  'bind',
  'meta',
];

interface BurstCommit {
  parsed: Extract<ParsedSubject, { kind: 'node' }> | { kind: 'session' };
  hash: string;
  time: number;
}

/** An open same-node run, oldest → newest as the chronological walk appends. */
interface Run {
  nodeId: string;
  commits: BurstCommit[];
  newest: number;
}

function nodesById(snapshot: GraphSnapshot | null): Map<string, NodeSnapshot> {
  const byId = new Map<string, NodeSnapshot>();
  for (const node of snapshot?.nodes ?? []) byId.set(node.fm.id, node);
  return byId;
}

function closeRun(run: Run, byId: Map<string, NodeSnapshot>): NodeEntry {
  const verbs = run.commits.map((commit) =>
    commit.parsed.kind === 'session'
      ? { verb: { kind: 'session', text: 'session record written' } as ActivityVerb, parsed: null }
      : { verb: verbText(commit.parsed), parsed: commit.parsed },
  );

  // The status change leads if the burst holds one (the newest, though real
  // bursts never hold two); otherwise significance decides.
  let leadIndex = -1;
  for (let i = verbs.length - 1; i >= 0; i--) {
    if (verbs[i]!.verb.kind === 'status') {
      leadIndex = i;
      break;
    }
  }
  if (leadIndex === -1) {
    let best = LEAD_RANK.length;
    for (let i = verbs.length - 1; i >= 0; i--) {
      const rank = LEAD_RANK.indexOf(verbs[i]!.verb.kind);
      if (rank !== -1 && rank < best) {
        best = rank;
        leadIndex = i;
      }
    }
  }
  // A run of nothing but folded session verbs cannot occur (a fold needs a
  // preceding node commit), so leadIndex is found; guard anyway.
  if (leadIndex === -1) leadIndex = verbs.length - 1;
  const lead = verbs[leadIndex]!;

  const titleOf = (id: string): string => byId.get(id)?.fm.title ?? shortId(id);
  /** The `→ target` fragment an edge or reparent verb carries. */
  const targetOf = (parsed: Extract<ParsedSubject, { kind: 'node' }> | null): Secondary | null => {
    if (!parsed) return null;
    if (parsed.verb === 'edge' && parsed.target) {
      return { marker: '→', text: `${parsed.edgeType} ${titleOf(parsed.target)} ${shortId(parsed.target)}` };
    }
    if (parsed.verb === 'reparent' && parsed.dest) {
      return {
        marker: '→',
        text: parsed.dest === 'root' ? 'root' : `${titleOf(parsed.dest)} ${shortId(parsed.dest)}`,
      };
    }
    return null;
  };

  // Remaining verbs inline, newest first — the feed's own order — with the
  // folded session record pinned last as the burst's coda. The lead's own
  // target fragment (an edge's other end, a reparent's destination) comes
  // before any of them.
  const secondary: Secondary[] = [];
  const leadTarget = targetOf(lead.parsed);
  if (leadTarget) secondary.push(leadTarget);
  const rest: Secondary[] = [];
  let sessionCoda: Secondary | null = null;
  for (let i = verbs.length - 1; i >= 0; i--) {
    if (i === leadIndex) continue;
    const { verb, parsed } = verbs[i]!;
    if (verb.kind === 'session') {
      sessionCoda = { marker: '·', text: verb.text };
      continue;
    }
    rest.push({ marker: '·', text: verb.text });
    const target = targetOf(parsed);
    if (target) rest.push(target);
  }
  secondary.push(...rest);
  if (sessionCoda) secondary.push(sessionCoda);

  const node = byId.get(run.nodeId);
  const createSlug = run.commits.find(
    (c) => c.parsed.kind === 'node' && c.parsed.verb === 'create',
  );
  const fallbackTitle =
    createSlug && createSlug.parsed.kind === 'node' && createSlug.parsed.slug
      ? createSlug.parsed.slug
      : shortId(run.nodeId);

  return {
    kind: 'node',
    nodeId: run.nodeId,
    shortId: shortId(run.nodeId),
    title: node?.fm.title ?? fallbackTitle,
    type: node?.fm.type,
    archived: node?.derived.archived ?? false,
    lead: lead.verb,
    secondary,
    timestamp: run.newest,
    hashes: run.commits.map((c) => c.hash).reverse(),
  };
}

/**
 * The whole pipeline, minus day grouping: commits (newest first, as the RPC
 * returns them) to entries (newest first). Pure — the caller re-runs it on
 * every new log or snapshot.
 */
export function deriveEntries(
  commits: readonly ActivityCommit[],
  snapshot: GraphSnapshot | null,
  limit: number = ENTRY_WINDOW,
): ActivityEntry[] {
  const byId = nodesById(snapshot);

  // Drop layout: entirely, then bound the window — the "last 50" the header
  // names is 50 commits AFTER exclusions.
  const bounded: { parsed: ParsedSubject; hash: string; time: number }[] = [];
  for (const commit of commits) {
    const parsed = parseSubject(commit.subject);
    if (parsed.kind === 'layout') continue;
    bounded.push({ parsed, hash: commit.hash, time: Date.parse(commit.timestamp) });
    if (bounded.length === limit) break;
  }

  // Walk chronologically (oldest first) so "a following session-node create
  // folds in" reads the way time ran, then flip the result back.
  const chronological: ActivityEntry[] = [];
  let run: Run | null = null;
  const flush = () => {
    if (run) chronological.push(closeRun(run, byId));
    run = null;
  };

  for (let i = bounded.length - 1; i >= 0; i--) {
    const { parsed, hash, time } = bounded[i]!;
    if (parsed.kind === 'system') {
      // System entries are never grouped or coalesced, and they interrupt a
      // run: commits either side of one are no longer consecutive.
      flush();
      chronological.push({ kind: 'system', keyword: parsed.keyword, text: parsed.text, timestamp: time, hash });
      continue;
    }
    if (parsed.kind === 'unknown') {
      // A subject this grammar does not know draws nothing, and conservatively
      // breaks the run it interrupted.
      flush();
      continue;
    }
    if (parsed.kind !== 'node') continue;

    const withinWindow = run !== null && time - run.newest <= COALESCE_WINDOW_MS;
    if (run && parsed.id === run.nodeId && withinWindow) {
      run.commits.push({ parsed, hash, time });
      run.newest = time;
      continue;
    }
    // The session close-out signal: a create of a session node right after a
    // burst on another node folds into that burst as "session record written"
    // rather than standing as its own created entry.
    if (
      run &&
      withinWindow &&
      parsed.verb === 'create' &&
      parsed.slug?.startsWith('session-') === true &&
      parsed.id !== run.nodeId
    ) {
      run.commits.push({ parsed: { kind: 'session' }, hash, time });
      run.newest = time;
      continue;
    }
    flush();
    run = { nodeId: parsed.id, commits: [{ parsed, hash, time }], newest: time };
  }
  flush();

  return chronological.reverse();
}

// ── presentation helpers ─────────────────────────────────────────────────

/** `4m`, `22m`, `1h`, `19h`, `2d` — and `now` under a minute. */
export function relativeTime(timestamp: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export interface DayGroup {
  label: string;
  entries: ActivityEntry[];
}

const startOfDay = (ms: number): number => {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** `today`, `yesterday`, then `12 aug` style — the sticky divider labels. */
export function dayLabel(timestamp: number, now: number): string {
  const day = startOfDay(timestamp);
  const today = startOfDay(now);
  if (day === today) return 'today';
  const date = new Date(timestamp);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === yesterday.getTime()) return 'yesterday';
  return `${date.getDate()} ${MONTHS[date.getMonth()]}`;
}

/** Entries (newest first) under their day dividers, newest day first. */
export function groupByDay(entries: readonly ActivityEntry[], now: number): DayGroup[] {
  const groups: DayGroup[] = [];
  for (const entry of entries) {
    const label = dayLabel(entry.timestamp, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.entries.push(entry);
    else groups.push({ label, entries: [entry] });
  }
  return groups;
}

/**
 * The lead verb's colour. Carried by category tokens, never by status name:
 * a status target's colour is derived from what the name means to the node's
 * type in the live config, so a repo's renamed vocabulary keeps its colours.
 */
export function verbColor(
  verb: ActivityVerb,
  nodeType: string | undefined,
  config: OrkConfig | null,
): string {
  switch (verb.kind) {
    case 'create':
      return CATEGORY_COLOR.active;
    case 'status': {
      const category =
        nodeType !== undefined && verb.status !== undefined
          ? statusCategory(nodeType, verb.status, config ?? undefined)
          : undefined;
      return category ? CATEGORY_COLOR[category] : UNKNOWN_CATEGORY_COLOR;
    }
    case 'archive':
      return CATEGORY_COLOR.dropped;
    default:
      return 'var(--color-ink-400)';
  }
}

/** CONFIG interrupts in the needs-me accent, MIGRATE in danger. */
export function keywordColor(keyword: 'config' | 'migrate'): string {
  return keyword === 'config' ? 'var(--color-needs-me)' : 'var(--color-danger)';
}
