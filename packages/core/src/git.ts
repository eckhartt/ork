import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ActivityCommit } from './protocol.js';
import { activityKeyOf } from './snapshot.js';

const execFileP = promisify(execFile);

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly exitCode: number | null,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(`git ${args.join(' ')} failed (${exitCode}): ${stderr.trim() || stdout.trim()}`);
    this.name = 'GitError';
  }
}

/**
 * Vars git exports to hooks, which would point a child git at the hook's
 * repository instead of the cwd we asked for. Dropping them is what husky
 * and lint-staged do: an ork mutation run from inside a commit hook would
 * otherwise reach for that hook's index rather than the data worktree's.
 */
const HOOK_ENV_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'] as const;

/** Shell out to system git. The library never links a git implementation. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  for (const name of HOOK_ENV_VARS) delete env[name];
  try {
    const { stdout } = await execFileP('git', args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      env,
    });
    return stdout.replace(/\n$/, '');
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: unknown };
    throw new GitError(
      args,
      typeof e.code === 'number' ? e.code : null,
      e.stdout ?? '',
      e.stderr ?? String(err),
    );
  }
}

export async function gitOk(cwd: string, ...args: string[]): Promise<boolean> {
  try {
    await git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
}

/** `git log` format for node history. parseNodeHistory below is its inverse. */
export const HISTORY_FORMAT = '%h %ad %s';

export interface HistoryEntry {
  sha: string;
  date: string;
  subject: string;
}

/**
 * Structured form of `nodeHistory()` output. Lives next to the format string
 * it parses so the two can never drift apart across a package boundary.
 * Abbreviated sha and `--date=short` are both space-free, so the subject is
 * everything after the second space — including subjects containing spaces.
 */
export function parseNodeHistory(text: string): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  for (const line of text.split('\n')) {
    const match = /^(\S+) (\S+) ?(.*)$/.exec(line);
    if (match) entries.push({ sha: match[1]!, date: match[2]!, subject: match[3]! });
  }
  return entries;
}

/** `git log` format for the activity feed. parseActivityLog below is its inverse. */
export const ACTIVITY_FORMAT = '%H %aI %s';

/**
 * Structured form of `activityLog()` output, following `parseNodeHistory`
 * exactly: the full hash and the strict-ISO author date are both space-free,
 * so the subject is everything after the second space — arrows, parens and
 * spaces included.
 */
export function parseActivityLog(text: string): ActivityCommit[] {
  const commits: ActivityCommit[] = [];
  for (const line of text.split('\n')) {
    const match = /^(\S+) (\S+) ?(.*)$/.exec(line);
    if (match) commits.push({ hash: match[1]!, timestamp: match[2]!, subject: match[3]! });
  }
  return commits;
}

/**
 * `git log` format for the recency pass: the author date, alone on its line.
 * `parseRecency` below is its inverse, and the two live together for the same
 * reason the history and activity formats do.
 */
export const RECENCY_FORMAT = '%aI';

/** A `%aI` line. Strict enough that no path could be mistaken for one. */
const RECENCY_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

/** Every node lives under `nodes/`; the rest of the branch is not a node. */
const NODE_PATH_RE = /^nodes\/.+\.md$/;

/**
 * Newest commit per node, out of one `git log --name-only` stream.
 *
 * The stream alternates a `%aI` line with the paths that commit touched, so
 * the parse is a small state machine: a date line arms the current commit,
 * every path line after it belongs to that commit, and blank lines separate
 * the two. Paths outside `nodes/` are dropped here rather than filtered by a
 * pathspec — measured on this repo's branch, `-- nodes/` made git nearly four
 * times slower than throwing the extra lines away.
 *
 * The **maximum** author date wins rather than the first one seen. `git log`
 * is newest-first by commit date, and `ork sync` rebases — which rewrites
 * commit dates and preserves author ones — so the two orders can disagree, and
 * "when was this last touched" is a question about author dates.
 */
export function parseRecency(text: string): Map<string, string> {
  const newest = new Map<string, { ms: number; iso: string }>();
  let iso = '';
  let ms = Number.NaN;
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    if (RECENCY_DATE_RE.test(line)) {
      iso = line;
      ms = Date.parse(line);
      continue;
    }
    if (Number.isNaN(ms) || !NODE_PATH_RE.test(line)) continue;
    const key = activityKeyOf(line);
    const held = newest.get(key);
    if (held === undefined || ms > held.ms) newest.set(key, { ms, iso });
  }
  return new Map([...newest].map(([key, { iso: at }]) => [key, at]));
}

/**
 * When each node was last touched, in ONE pass over the whole data branch.
 *
 * One `git log` per load, not one per node: `nodeHistory` costs a process per
 * node it is asked about, which is fine for a panel showing one node's history
 * and hopeless as a field on every node in the snapshot. Keyed by
 * `activityKeyOf`, so a slug rename keeps the history behind it.
 *
 * `--no-renames` because the key already survives renames: rename detection
 * would only change which of two identical keys the line arrives under, and it
 * is work git does not need to do.
 */
export async function lastActivityByNode(cwd: string): Promise<Map<string, string>> {
  return parseRecency(
    await git(cwd, 'log', `--format=${RECENCY_FORMAT}`, '--name-only', '--no-renames'),
  );
}
