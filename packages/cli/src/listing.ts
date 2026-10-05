import {
  STATUS_CATEGORIES,
  type OrkClient,
  type StatusCategory,
} from '@ork/core';
import {
  evaluateList,
  listJson,
  normalizeListQuery,
  normalizeSearchQuery,
  type ListQuery,
  type QueryInput,
  type SearchQuery,
} from '@ork/core/remote';
import { parseSince } from './query.js';
import { nodeLine } from './ui.js';

/**
 * `ork ls` over the shared query adapter (`@ork/core/remote`).
 *
 * The listing used to filter and walk inside the command. It now maps its
 * flags onto the RemoteContract query input, lets the adapter answer — the
 * same function a server answers `list` with — and only renders here. That
 * is the whole migration: the flags, the human lines and the JSON document
 * are unchanged, and the local transport underneath is unchanged.
 */

export interface Filters {
  all?: boolean;
  archived?: boolean;
  hidden?: boolean;
  type?: string;
  status?: string;
  category?: string;
  since?: string;
}

/**
 * The two filter values that can be wrong in a way the graph cannot answer.
 *
 * `--category` is checked because the category set is closed and fixed by the
 * model: a name outside it is a typo, and silently matching nothing would hide
 * that. `--status` is deliberately NOT checked against the declared names — a
 * node carrying a status its type does not declare is a reported problem the
 * graph still loads, and refusing to filter for that name would make exactly
 * those nodes unfindable.
 *
 * `archived` is refused outright. It was a status before it became a flag, so
 * it is the one wrong answer a user is likely to have muscle memory for, and
 * every listing that used to answer it now has a flag of its own. The word is
 * spelled here rather than taken from core's transitional legacy table: this
 * guard outlives that table, which goes with the migration.
 */
export function checkFilters(opts: Filters): void {
  if (opts.status === 'archived') {
    throw new Error(
      "'archived' is not a status — it is a flag now; use --archived (or --all to include archived nodes)",
    );
  }
  if (opts.category && !STATUS_CATEGORIES.includes(opts.category as StatusCategory)) {
    throw new Error(
      `--category expects one of ${STATUS_CATEGORIES.join(' | ')}, got '${opts.category}'`,
    );
  }
  // Parsed for its throw. `--since` has a closed grammar, so a form outside it
  // is a typo, and a listing that silently matched nothing would read as an
  // answer — the same argument that checks `--category` above.
  if (opts.since !== undefined) parseSince(opts.since);
}

/** The earliest instant a `Date` can represent: -8.64e15 ms. */
const EARLIEST = -8.64e15;

/**
 * `--since` as the contract carries it: an inclusive UTC instant.
 *
 * `parseSince` keeps its CLI grammar (`<n>d` rolling from now, `YYYY-MM-DD` as
 * local midnight); the contract only ever sees the instant it resolved to. An
 * `<n>d` reaching back past the first representable date is clamped there,
 * which keeps every node with real activity — what the unbounded comparison
 * used to answer.
 */
function sinceInstant(value: string, now?: number): string {
  return new Date(Math.max(parseSince(value, now), EARLIEST)).toISOString();
}

/**
 * The axes `ls` and `search` share, as query fields. An empty flag value is
 * no filter at all, as it always was.
 */
function sharedAxes(opts: Filters, now?: number): QueryInput {
  const input: QueryInput = {
    // `--archived` asks for archived only and wins over `--all`'s include.
    archived: opts.archived ? 'only' : opts.all ? 'include' : 'exclude',
  };
  if (opts.type) input.types = [opts.type];
  if (opts.status) input.statuses = [opts.status];
  if (opts.category) input.categories = [opts.category as StatusCategory];
  if (opts.since !== undefined) input.since = sinceInstant(opts.since, now);
  return input;
}

/** `ls` flags → the normalized list query. `--all` also opens the hidden-type gate. */
export function listQueryFromFlags(
  opts: Filters & { tree?: boolean },
  now?: number,
): ListQuery {
  return normalizeListQuery({
    ...sharedAxes(opts, now),
    recursive: !!opts.tree,
    hiddenTypes: opts.all || opts.hidden ? 'include' : 'default',
  });
}

/** `search` flags → the normalized search query. Search has no hidden-type gate. */
export function searchQueryFromFlags(query: string, opts: Filters, now?: number): SearchQuery {
  return normalizeSearchQuery({ ...sharedAxes(opts, now), query });
}

/** Where a listing writes. The command passes the process streams. */
export interface Output {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const processOutput: Output = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

/**
 * The production `ork ls`, from an open client to the bytes it prints.
 *
 * The config joins the snapshot because default visibility is its call:
 * which types leave default listings is a data-branch fact, resolved by the
 * same shared helper the canvas engages its toggles from.
 */
export async function runList(
  client: Pick<OrkClient, 'info' | 'snapshot' | 'resolve'>,
  ref: string | undefined,
  opts: Filters & { tree?: boolean },
  json: boolean,
  out: Output = processOutput,
): Promise<void> {
  const query = listQueryFromFlags(opts);
  const [info, snapshot] = await Promise.all([client.info(), client.snapshot()]);
  let rootId: string | null = null;
  if (ref) rootId = (await client.resolve(ref)).fm.id;
  const result = evaluateList(snapshot, info.config, query, rootId);
  if (json) {
    // The honest count, additively: what default visibility kept out of this
    // very walk. A script that wants the nodes asks with the flags.
    out.stdout(JSON.stringify(listJson(result), null, 2) + '\n');
    return;
  }
  // Both output modes enumerate the same walk, so --tree means the same thing
  // to a script as it does on a terminal.
  const lines = result.entries.map((entry) => `${'  '.repeat(entry.depth)}${nodeLine(entry.node)}`);
  out.stdout(lines.length ? lines.join('\n') + '\n' : '(empty)\n');
  if (result.hidden > 0) {
    const parts = result.hiddenReasons.map(({ reason, count }) => `${count} ${reason}`).join(', ');
    out.stdout(`(${result.hidden} hidden — ${parts}; --all shows everything)\n`);
  }
  for (const problem of result.problems) {
    out.stderr(`warn: ${problem.file}: ${problem.message}\n`);
  }
}
