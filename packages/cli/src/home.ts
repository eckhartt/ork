/**
 * What the machine ork is installed on looks like from the CLI's side: the
 * home directory the shim resolves through, and the two prerequisites ork
 * deliberately does not ship, Bun and git.
 *
 * The app owns `~/.ork` — it copies each build into `versions/<build>/` and
 * points `current` at the one that launched last (decision `01M1WGV04P`). The
 * CLI only ever reads it, and reads it for one reason: `ork version` has to be
 * able to say which build the `ork` on PATH would actually run, which is not
 * necessarily the build of the file currently executing. Someone running a
 * CLI out of a checkout, or a stale symlink into an old bundle, is exactly the
 * situation this whole layout exists to make legible.
 *
 * Everything here answers rather than throws: a version check that dies on a
 * missing home cannot report a missing home.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BUILD_MANIFEST_FILE, parseBuildManifest, type BuildManifest } from '@ork/core';

export interface HomeReport {
  /** The home directory itself, whether or not anything is installed in it. */
  path: string;
  /** What `current` resolves to, or null when nothing is installed yet. */
  current: string | null;
  /** The build ID of that version, or null when it carries no manifest. */
  build: string | null;
  /** That version's whole manifest, for the revision and the label. */
  manifest: BuildManifest | null;
}

export interface ToolReport {
  path: string | null;
  version: string | null;
}

/** `ORK_HOME` wins, exactly as it does in the shim and in the chassis. */
export function orkHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.ORK_HOME && env.ORK_HOME !== '' ? env.ORK_HOME : join(home, '.ork');
}

/** What is installed in `path`, as far as it can be read. */
export function readHome(path: string): HomeReport {
  const link = join(path, 'current');
  let current: string | null = null;
  try {
    // realpath, not readlink: the pointer is written relative to the home so
    // the directory stays movable, and a relative target is not an answer.
    current = existsSync(link) ? realpathSync(link) : null;
  } catch {
    current = null;
  }
  let manifest: BuildManifest | null = null;
  if (current !== null) {
    try {
      manifest = parseBuildManifest(readFileSync(join(current, BUILD_MANIFEST_FILE), 'utf8'));
    } catch {
      manifest = null;
    }
  }
  return { path, current, build: manifest?.id ?? null, manifest };
}

/**
 * The Bun running this process. No probing and no subprocess: the shim runs
 * the CLI with the Bun it resolved, so the interpreter executing this code is
 * by definition the one the shim found.
 *
 * `process.versions.bun`, never `process.version` — under Bun that reports a
 * Node release Bun has never run (26.3.0 at the time of writing), which is
 * exactly the trap the runtime preflight exists for, and `ork version` must
 * not print it as though it were the runtime. Null there means this CLI is
 * being run on something that is not Bun at all, which the preflight in
 * `main.ts` refuses before the CLI ever loads.
 */
export function probeBun(): ToolReport {
  return { path: process.execPath, version: process.versions.bun ?? null };
}

/** The git on this PATH, if there is one. */
export function probeGit(): ToolReport {
  const run = (file: string, args: string[]): string | null => {
    try {
      return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n')[0]
        ?.trim() || null;
    } catch {
      return null;
    }
  };
  // `git --version` says "git version 2.51.0"; the number is what a reader
  // compares against a prerequisite.
  const reported = run('git', ['--version']);
  const version = reported?.match(/\d+\.\d+(\.\d+)?/)?.[0] ?? reported;
  return {
    path: version === null ? null : (run(process.platform === 'win32' ? 'where' : 'which', ['git'])),
    version,
  };
}

/**
 * The verdict on the two builds `ork version` can compare without a daemon
 * being involved at all: what the shim on PATH would run, and what is actually
 * serving this repo. Null when there is nothing to compare or they agree.
 */
export function homeVersusDaemon(home: string | null, daemon: string | null): string | null {
  if (home === null || daemon === null || home === daemon) return null;
  return (
    `the ork on PATH runs ${home}, the daemon serving this repo is ${daemon} — ` +
    'quit and relaunch the ork app to bring the daemon up from the installed build'
  );
}
