import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ActivityCommit } from './protocol.js';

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
