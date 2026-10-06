import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { gitSeam, type GitInvocation, type GitResult, type GitSeam, type GitSpawn } from '../git.js';
import { isUlid } from '../ids.js';
import { DATA_BRANCH, OrkStore } from '../store.js';
import type { ServerAuthority } from '../format.js';
import { OrkError } from '../types.js';
import { acquirePermanentLock, heldInThisProcess, type PermanentLock } from './lock.js';
import { describeHolders, scanHolders, type HolderScan } from './procfs.js';
import { supervisedRunner, type SupervisedRunner, type Supervision, type SurvivorRecord } from './runner.js';

/**
 * ManagedStore ownership and the supervised Git runner, as the additive API
 * service uses them (specification `01M44SZ5ZZ` §1 module table, §9).
 *
 * The narrow interface between the service and every Git process it starts:
 *
 * - **Permanent locks.** An exclusive `flock` on `<home>/service.lock` for
 *   the whole service, and one on `<home>/graphs/<graph>/graph.lock` per
 *   open graph. Lock files are created once, never unlinked, never truncated,
 *   never written and never explicitly unlocked: the descriptor is the lock,
 *   and closing it is the only release. A held lock refuses with the holders
 *   named from `/proc` (`ORK_SERVICE_HELD`, `ORK_REPO_HELD`) — never a wait,
 *   never a timeout, never a takeover.
 * - **Inherited ownership.** Every Git child runs under the native runner with
 *   both descriptors inherited (slots 3 and 4), so Git and anything Git leaves
 *   behind hold the same open file descriptions; the runner is a Linux child
 *   subreaper and its lifetime is the whole subtree's.
 * - **Fail-closed admission.** A runner that is absent, cannot run, or is
 *   killed closes admission for the whole service (`ORK_ADMISSION_CLOSED`).
 *   There is no direct-Git fallback anywhere in this module — it imports no
 *   direct spawner at all (`test/supervised.test.ts` holds that by source).
 * - **Constrained invocations.** Only allowlisted verbs, options and
 *   positional shapes reach Git; every path argument must be one of this
 *   graph's own service-owned paths; the environment is built from nothing,
 *   with global/system configuration, user hooks, signing, credential helpers,
 *   pagers, editors, replace objects and in-tree attributes (and so content
 *   filters and `working-tree-encoding`) all switched off. Maintenance is a
 *   method of its own, explicitly supervised, and no client-shaped invocation
 *   can reach it.
 * - **Drain, not kill.** `close()`/`stop()` close admission, wait for every
 *   runner — and so every descendant — to exit, then report survivors and any
 *   process still holding a lock before closing their own descriptors.
 *
 * What it deliberately does not do: no shared checkout registry, no
 * repository incarnation handles, no daemon dispatcher, and no claim about
 * physical continuity after descriptors close (§9; ext4 identity is
 * separately owned). Protected-root enrollment, witness files and SQLite
 * belong to `managedState/`, which passes its held-root checks in as each
 * graph's `boundary`; this module's own root checks are only the minimum it
 * needs to refuse an obviously foreign directory.
 *
 * **Local-configuration recheck.** Configuration is validated in full when a
 * graph opens. After that, every invocation — at the admission boundary,
 * before the runner starts anything — re-reads the repository's `config`
 * file and compares its SHA-256 with the validated one, re-checks that none
 * of the files the service never writes has appeared, and re-checks the Git
 * link state (`checkGitLinks`). Any difference is reported as tampering:
 * the graph's admission closes (`ORK_GIT_CONFIG`) and stays closed until the
 * graph is reopened and validated again. That closure is an **integrity
 * hold** (`ManagedGraph.hold`), as is a replaced lock file or a failed root
 * boundary: unlike a planned close (drain, stop, a maintenance swap), it
 * means the graph is no longer what was validated, and the service reports
 * it as needing recovery everywhere, not merely as closed to Git. The
 * enforced arguments and environment still neutralize what a change could
 * do in the window between a check and Git reading the file; the recheck is
 * what *reports* it.
 */

/** The oldest Git the managed service runs (§9: the orphan-worktree path, and `GIT_ATTR_SOURCE`). */
export const MANAGED_GIT_MINIMUM = { major: 2, minor: 42 } as const;

/** The service home's lock is held by another owner or a survivor of one. */
export const ORK_SERVICE_HELD = 'ORK_SERVICE_HELD';
/** A graph's lock is held — by a survivor of this home, or anything else (ruling `01M433BGE8` §6). */
export const ORK_REPO_HELD = 'ORK_REPO_HELD';
/** The native runner is absent, not executable, failed, or was killed. */
export const ORK_RUNNER_UNAVAILABLE = 'ORK_RUNNER_UNAVAILABLE';
/** Admission is closed; no Git child is started. */
export const ORK_ADMISSION_CLOSED = 'ORK_ADMISSION_CLOSED';
/** An invocation outside the allowlist. */
export const ORK_GIT_REFUSED = 'ORK_GIT_REFUSED';
/** The configured Git is older than `MANAGED_GIT_MINIMUM`, or would not say. */
export const ORK_GIT_UNSUPPORTED = 'ORK_GIT_UNSUPPORTED';
/** The managed repository carries configuration or files this service never writes. */
export const ORK_GIT_CONFIG = 'ORK_GIT_CONFIG';
/** A service-owned root is missing, foreign, a symlink, or not owner-only. */
export const ORK_MANAGED_ROOT = 'ORK_MANAGED_ROOT';

/** A refusal that names who holds the lock. */
export class OrkHeldError extends OrkError {
  constructor(
    message: string,
    code: string,
    readonly lockPath: string,
    readonly holders: HolderScan,
  ) {
    super(message, code);
    this.name = 'OrkHeldError';
  }
}

/** The author/committer identity every managed commit carries. */
export interface ManagedGitIdentity {
  name: string;
  email: string;
}

export interface ManagedServiceOptions {
  /** The service home: absolute, existing, owner-only, this user's, no symlink. */
  home: string;
  /** The native runner (`ork-service-host`) by absolute path. Never PATH. */
  runner: string;
  /** The Git executable by absolute path. Never PATH. */
  git: string;
  identity: ManagedGitIdentity;
  /**
   * Told, once per graph, when a graph's admission closes on an integrity
   * hold (never on a planned close). Called synchronously at detection;
   * whatever it throws is ignored.
   */
  onGraphHeld?: (graphId: string, hold: IntegrityHold) => void;
}

/** What a drain found: who Git left behind, and who still holds the lock. */
export interface DrainReport {
  /** Every survivor the runners named while this owner held the lock. */
  survivors: SurvivorRecord[];
  /** Processes other than this one holding the lock file after the drain. */
  holders: HolderScan;
}

export interface StopReport {
  graphs: Record<string, DrainReport>;
  home: DrainReport;
}

/** Why admission closed, once it has. */
export interface Admission {
  open: boolean;
  reason: string | null;
}

/**
 * A detected integrity failure that holds a graph until it is reopened and
 * validated again: its configuration or Git link state changed after
 * validation (`ORK_GIT_CONFIG`), or its lock file or root is no longer the
 * one held (`ORK_MANAGED_ROOT`, or the boundary's own code). A planned close
 * — drain, stop, a maintenance swap — is never a hold.
 */
export interface IntegrityHold {
  code: string;
  reason: string;
}

// ── the policy, pure ────────────────────────────────────────────────────

/** The empty tree, by object format: what in-tree attributes are read from. */
const EMPTY_TREE = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
} as const;

/** A signing/verification program path that names nothing: running it fails, closed. */
export const NO_PROGRAM = '/nonexistent/ork-managed-git-runs-no-signing-program';

/**
 * Configuration every managed Git child runs with, after anything else on its
 * command line (the last `-c` wins). Each line closes one way a Git child
 * could run something, reach somewhere or transform content the service did
 * not decide on.
 */
export function enforcedConfig(identity: ManagedGitIdentity): string[] {
  const pairs = [
    'core.hooksPath=/dev/null', // no hook of any kind
    'core.fsmonitor=false', // no fsmonitor hook process
    'core.attributesFile=/dev/null', // no user attributes file
    'core.excludesFile=/dev/null', // no user ignore file
    'core.askPass=', // no askpass program
    'credential.helper=', // empty resets the helper list: none runs
    'protocol.allow=never', // no transport of any kind in this slice
    'commit.gpgSign=false', // no signing command
    'tag.gpgSign=false',
    'log.showSignature=false', // no verification command
    // And should anything still ask for a signature or its verification, the
    // program it would run is one that cannot exist: Git's start of it fails,
    // and nothing executes (`/nonexistent` is never created by the service).
    `gpg.program=${NO_PROGRAM}`,
    `gpg.ssh.program=${NO_PROGRAM}`,
    `gpg.x509.program=${NO_PROGRAM}`,
    'gpg.ssh.allowedSignersFile=/dev/null',
    'core.autocrlf=false', // bytes in are bytes committed
    'core.safecrlf=false',
    'core.useReplaceRefs=false', // no replace-object indirection
    'submodule.recurse=false',
    'core.pager=cat',
    'maintenance.autoDetach=false', // ruling 01M433BGE8 §2 (the runner adds these too)
    'gc.autoDetach=false',
    `user.name=${identity.name}`,
    `user.email=${identity.email}`,
  ];
  return pairs.flatMap((pair) => ['-c', pair]);
}

/**
 * The whole environment of a managed Git child, built from nothing.
 *
 * No inherited variable reaches Git: not HOME (so no `~/.gitconfig`), not
 * XDG_CONFIG_HOME, not GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE, not
 * GIT_EXEC_PATH, GIT_SSH*, GIT_ASKPASS, GIT_TRACE*, GIT_ALTERNATE_OBJECT_
 * DIRECTORIES, GIT_CONFIG_PARAMETERS or anything a client could have set.
 */
export function managedEnv(input: {
  git: string;
  scratchHome: string;
  identity: ManagedGitIdentity;
  objectFormat?: 'sha1' | 'sha256';
}): NodeJS.ProcessEnv {
  return {
    PATH: `${dirname(input.git)}:/usr/bin:/bin`,
    HOME: input.scratchHome,
    XDG_CONFIG_HOME: join(input.scratchHome, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    // In-tree `.gitattributes` are read from the empty tree, not the
    // worktree or index: no `filter=`, `working-tree-encoding=`, `eol`,
    // `ident` or diff driver from graph content ever applies (Git >= 2.40).
    GIT_ATTR_SOURCE: EMPTY_TREE[input.objectFormat ?? 'sha1'],
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'false',
    // No keyring directory under the scratch HOME, whatever might ask for one.
    GNUPGHOME: NO_PROGRAM,
    GIT_AUTHOR_NAME: input.identity.name,
    GIT_AUTHOR_EMAIL: input.identity.email,
    GIT_COMMITTER_NAME: input.identity.name,
    GIT_COMMITTER_EMAIL: input.identity.email,
    LC_ALL: 'C',
    LANG: 'C',
    TZ: 'UTC',
  };
}

/** What a graph's invocations may name. */
export interface InvocationScope {
  /** Directories Git may run in: the repository and its data worktree. */
  cwds: readonly string[];
  /** Absolute paths that may appear as arguments: the data worktree. */
  paths: readonly string[];
}

/** A revision, ref or `rev:path` the store names. Never an option, never a URL. */
const REVISION = /^(?![-.\/])(?!.*(?:\/\/|\\|\s|\.\.\/|:\/\/))[A-Za-z0-9._\/^{}:@~+-]{1,400}$/;
/** A pathspec after `--`: relative, inside the tree, no magic, no NUL. */
const PATHSPEC = /^(?![\/:])(?!.*(?:^|\/)\.\.(?:\/|$))[^\0\n]{1,400}$/;
const COUNT = /^\d{1,6}$/;

type Flag = 'bare' | { value: RegExp };

interface VerbRule {
  flags: Record<string, Flag>;
  /** Positional (non-option) arguments before any `--`. */
  positional: 'none' | 'revision' | 'HEAD' | 'user.email';
  /** Whether `--` and pathspecs may follow. */
  pathspecs: boolean;
}

const bare: Flag = 'bare';

/**
 * Every verb a store needs, with every option it uses. Anything else —
 * another verb, another option, a path, a URL, a remote, `-C`, `--git-dir`,
 * `--exec-path`, `--output`, `--upload-pack` — refuses. `fetch`, `push`,
 * `pull`, `clone`, `remote`, `config` writes, `branch` from a remote and the
 * maintenance verbs are absent on purpose: publication is its own supervised
 * operation, and maintenance is `ManagedGraph.maintain()`.
 */
const VERBS: Record<string, VerbRule> = {
  'rev-parse': {
    flags: {
      '--show-toplevel': bare,
      '--git-common-dir': bare,
      '--verify': bare,
      '--quiet': bare,
      '--abbrev-ref': bare,
      '--git-path': { value: /^[A-Za-z_-]{1,40}$/ },
    },
    positional: 'revision',
    pathspecs: false,
  },
  'symbolic-ref': { flags: { '--short': bare, '-q': bare }, positional: 'HEAD', pathspecs: false },
  'cat-file': { flags: { '-e': bare }, positional: 'revision', pathspecs: false },
  status: {
    flags: {
      '--porcelain': bare,
      '--porcelain=v1': bare,
      '-z': bare,
      '--untracked-files=all': bare,
      '--ignored=matching': bare,
    },
    positional: 'none',
    pathspecs: false,
  },
  'ls-files': { flags: { '-v': bare, '-z': bare }, positional: 'none', pathspecs: false },
  add: { flags: { '-A': bare }, positional: 'none', pathspecs: true },
  reset: { flags: { '--quiet': bare }, positional: 'none', pathspecs: true },
  diff: { flags: { '--cached': bare, '--name-only': bare, '-z': bare }, positional: 'none', pathspecs: false },
  'diff-tree': {
    flags: { '--root': bare, '--no-commit-id': bare, '--name-only': bare, '-r': bare, '-z': bare },
    positional: 'revision',
    pathspecs: false,
  },
  'rev-list': { flags: { '--parents': bare, '-n1': bare }, positional: 'revision', pathspecs: false },
  log: {
    flags: {
      '-1': bare,
      '-n': { value: COUNT },
      // Paging a history read: a count, like -n.
      '--skip': { value: COUNT },
      '--date=short': bare,
      '--name-only': bare,
      '--no-renames': bare,
      '--reverse': bare,
    },
    positional: 'revision',
    pathspecs: true,
  },
  commit: {
    flags: {
      '--quiet': bare,
      '--no-verify': bare,
      '--cleanup=verbatim': bare,
      '-m': { value: /^[^\0]{0,65536}$/ },
    },
    positional: 'none',
    pathspecs: false,
  },
  config: { flags: {}, positional: 'user.email', pathspecs: false },
};

/** `--format=` is the one option family with a free value. Its placeholders are checked by `formatOk`. */
const FORMAT = /^--format=([^\0\n]{0,200})$/;

/**
 * The `log` placeholders a managed caller may use: commit identity, parents,
 * author/committer names, emails and dates, subject and body, newline and a
 * literal `%`. Each reads the commit object and nothing else.
 *
 * Everything else refuses — above all the signature family (`%G?`, `%GS`,
 * `%GK`, `%GG`, `%GF`, `%GP`, `%GT`), which makes Git run a verification
 * program (gpg, ssh-keygen, gpgsm) on any signed commit in the history, and
 * which would let imported history start a program and write into the
 * service's scratch HOME. Also refused: `%(…)` atoms, colours, padding and
 * notes, none of which a store needs.
 */
const FORMAT_PLACEHOLDER = /%(?:%|n|H|h|T|t|P|p|s|b|B|a[nNeEdDrtiIsh]|c[nNeEdDrtiIsh])/y;

function formatOk(format: string): boolean {
  for (let i = 0; i < format.length; i += 1) {
    if (format[i] !== '%') continue;
    FORMAT_PLACEHOLDER.lastIndex = i;
    const match = FORMAT_PLACEHOLDER.exec(format);
    if (match === null) return false;
    i += match[0].length - 1;
  }
  return true;
}

/** The `-c` pairs a store may put in front of a verb; all are superseded by `enforcedConfig`. */
const CALLER_CONFIG = /^(?:core\.hooksPath=\/dev\/null|commit\.gpgSign=false|user\.name=[^\0\n]{0,200}|user\.email=[^\0\n]{0,200})$/;

/**
 * Check one invocation against the allowlist and return the arguments Git
 * will actually see: the enforced configuration, then the verb and its
 * arguments. Throws `ORK_GIT_REFUSED` naming what was refused.
 */
export function constrainArgs(
  args: readonly string[],
  cwd: string,
  scope: InvocationScope,
  identity: ManagedGitIdentity,
): string[] {
  const refuse = (why: string): never => {
    throw new OrkError(`managed git refused ${JSON.stringify(args)}: ${why}`, ORK_GIT_REFUSED);
  };
  if (!isAbsolute(cwd) || !scope.cwds.includes(resolve(cwd))) {
    refuse(`${cwd} is not one of this graph's own directories`);
  }
  let i = 0;
  while (args[i] === '-c') {
    const pair = args[i + 1];
    if (pair === undefined || !CALLER_CONFIG.test(pair)) refuse(`configuration ${pair ?? '(missing)'}`);
    i += 2;
  }
  const verb = args[i];
  const rest = args.slice(i + 1);
  if (verb === '--version' && rest.length === 0) return [...enforcedConfig(identity), '--version'];
  if (verb === 'worktree') return [...enforcedConfig(identity), 'worktree', ...worktreeArgs(rest, scope, refuse)];
  const rule = verb === undefined ? undefined : VERBS[verb];
  if (rule === undefined) return refuse(`verb ${verb ?? '(none)'} is not allowlisted`);
  const out: string[] = [];
  let positionals = 0;
  for (let j = 0; j < rest.length; j += 1) {
    const arg = rest[j]!;
    if (arg === '--') {
      if (!rule.pathspecs) refuse(`${verb} takes no pathspecs`);
      const specs = rest.slice(j + 1);
      for (const spec of specs) if (!PATHSPEC.test(spec)) refuse(`pathspec ${JSON.stringify(spec)}`);
      out.push('--', ...specs);
      break;
    }
    const flag = rule.flags[arg];
    if (flag === 'bare') {
      out.push(arg);
      continue;
    }
    if (flag !== undefined) {
      const value = rest[j + 1];
      if (value === undefined || !flag.value.test(value)) refuse(`value for ${arg}`);
      out.push(arg, value!);
      j += 1;
      continue;
    }
    if (verb === 'log' && arg.startsWith('--format=')) {
      const format = FORMAT.exec(arg);
      if (format === null || !formatOk(format[1]!)) refuse(`log format ${JSON.stringify(arg)}`);
      out.push(arg);
      continue;
    }
    if (arg.startsWith('-')) refuse(`option ${arg}`);
    positionals += 1;
    const ok =
      rule.positional === 'revision'
        ? REVISION.test(arg)
        : rule.positional === 'HEAD'
          ? arg === 'HEAD'
          : rule.positional === 'user.email'
            ? arg === 'user.email' && positionals === 1
            : false;
    if (!ok) refuse(`argument ${JSON.stringify(arg)}`);
    out.push(arg);
  }
  if (rule.positional === 'user.email' && positionals !== 1) refuse('config reads user.email only');
  return [...enforcedConfig(identity), verb!, ...out];
}

/** `worktree prune | add --orphan -b B P | add P B | remove --force P`, P being this graph's worktree. */
function worktreeArgs(
  rest: readonly string[],
  scope: InvocationScope,
  refuse: (why: string) => never,
): string[] {
  const path = (p: string | undefined): string => {
    if (p === undefined || !isAbsolute(p) || !scope.paths.includes(resolve(p))) {
      return refuse(`worktree path ${p ?? '(missing)'} is not this graph's own`);
    }
    return p;
  };
  const branch = (b: string | undefined): string =>
    b !== undefined && REVISION.test(b) && !b.includes(':') ? b : refuse(`branch ${b ?? '(missing)'}`);
  const [sub, ...more] = rest;
  if (sub === 'prune' && more.length === 0) return ['prune'];
  if (sub === 'add' && more[0] === '--orphan' && more[1] === '-b' && more.length === 4) {
    return ['add', '--orphan', '-b', branch(more[2]), path(more[3])];
  }
  if (sub === 'add' && more.length === 2) return ['add', path(more[0]), branch(more[1])];
  if (sub === 'remove' && more[0] === '--force' && more.length === 2) return ['remove', '--force', path(more[1])];
  return refuse(`worktree ${sub ?? ''} in this form`);
}

// ── publication ─────────────────────────────────────────────────────────

/**
 * The administrator-configured publication transport (specification
 * `01M44SZ5ZZ` §9, §11): production `https` to exactly one host, or
 * disposable `file` fixture remotes under exactly one root. Trusted service
 * configuration, never a graph operation's argument.
 */
export type PublicationTransport = { scheme: 'https'; host: string } | { scheme: 'file'; root: string };

/** Where one graph publishes: the configured transport, the stable repository's current location, the configured graph ref. */
export interface PublicationTarget {
  transport: PublicationTransport;
  /** `https`: `owner/name` as the provider currently names the stable repository. `file`: one directory name under the root. */
  repository: string;
  /** The configured graph publication ref, `refs/heads/…`. */
  ref: string;
}

/** A short-lived connector credential. It reaches one child through its environment only — never its arguments or a URL. */
export interface PublicationCredential {
  username: string;
  secret: string;
}

/** Inspect the configured remote ref, or fast-forward it to one pinned commit. */
export type PublicationRequest =
  | { kind: 'inspect'; target: PublicationTarget; credential?: PublicationCredential }
  | { kind: 'push'; target: PublicationTarget; revision: string; credential?: PublicationCredential };

/** A graph-storage branch ref: safe components, never a URL, path, refspec or wildcard. */
const PUBLICATION_REF = /^refs\/heads\/(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)))[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}(?<![./])$/;
/** A DNS host name: no user information, port, path or IP literal syntax. */
const PUBLICATION_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PUBLICATION_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const PUBLICATION_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
/** A fixture root: absolute, plain characters only, so the `file://` URL needs no escaping. */
const PUBLICATION_ROOT = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+)+$/;
const PUBLICATION_DIR = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CREDENTIAL_USER = /^[A-Za-z0-9._-]{1,100}$/;
const CREDENTIAL_SECRET = /^[\x21-\x7e]{1,4096}$/;

/**
 * The configuration a publication child adds after `enforcedConfig`. Only
 * the configured scheme is allowed (`protocol.allow=never` stays the default
 * for every other); no redirect can move it to another host; credentials in
 * a URL are refused by Git itself; nothing follows tags or submodules.
 */
function publicationConfig(transport: PublicationTransport): string[] {
  const pairs = [
    `protocol.${transport.scheme}.allow=always`,
    'http.followRedirects=false',
    'http.sslVerify=true',
    'http.lowSpeedLimit=1000',
    'http.lowSpeedTime=60',
    'transfer.credentialsInUrl=die',
    'push.followTags=false',
    'push.recurseSubmodules=no',
    'push.gpgSign=false',
    'push.negotiate=false',
    'push.useForceIfIncludes=false',
  ];
  return pairs.flatMap((pair) => ['-c', pair]);
}

/**
 * Check one publication request and return what its child runs with.
 *
 * This is the whole of publication's Git surface: `ls-remote --refs` of the
 * configured ref, and a plain `push` of one full commit ID to that ref. The
 * URL is built here from the validated trusted target — no caller URL, path
 * or remote name; the refspec is built here too — never `+`, never a
 * deletion, never a wildcard, `--force`, `--mirror`, `--all`, `--tags` or
 * `--delete`. A push that is not a fast-forward is refused by Git, and stays
 * refused. Throws `ORK_GIT_REFUSED`.
 */
export function publicationArgs(
  request: PublicationRequest,
  identity: ManagedGitIdentity,
): { args: string[]; env: NodeJS.ProcessEnv; url: string } {
  const refuse = (why: string): never => {
    throw new OrkError(`managed git refused publication: ${why}`, ORK_GIT_REFUSED);
  };
  const { target } = request;
  if (typeof target?.ref !== 'string' || !PUBLICATION_REF.test(target.ref)) refuse('the ref must be a configured refs/heads/ branch');
  const { url, env, base } = remoteOf(target, request.credential, identity, refuse);
  if (request.kind === 'inspect') return { args: [...base, 'ls-remote', '--refs', url, target.ref], env, url };
  if (request.kind !== 'push') return refuse('the request must be inspect or push');
  if (typeof request.revision !== 'string' || !FULL_COMMIT.test(request.revision)) refuse('push names one full commit ID');
  return {
    args: [...base, 'push', '--porcelain', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--no-signed', url, `${request.revision}:${target.ref}`],
    env,
    url,
  };
}

/**
 * The validated remote of a publication or checkpoint child: its URL, built
 * here from the trusted transport and repository; its private credential
 * environment; and the enforced plus transport configuration it runs with.
 */
function remoteOf(
  target: { transport: PublicationTransport; repository: string },
  credential: PublicationCredential | undefined,
  identity: ManagedGitIdentity,
  refuse: (why: string) => never,
): { url: string; env: NodeJS.ProcessEnv; base: string[] } {
  const transport = target?.transport;
  let url: string;
  if (transport?.scheme === 'https') {
    if (typeof transport.host !== 'string' || !PUBLICATION_HOST.test(transport.host)) refuse('the configured host is not a host name');
    const [owner, name, ...more] = typeof target.repository === 'string' ? target.repository.split('/') : [];
    if (more.length !== 0 || !PUBLICATION_OWNER.test(owner ?? '') || !PUBLICATION_NAME.test(name ?? '')) {
      refuse('the repository must be owner/name');
    }
    url = `https://${transport.host}/${owner}/${name}.git`;
  } else if (transport?.scheme === 'file') {
    if (typeof transport.root !== 'string' || !PUBLICATION_ROOT.test(transport.root) || resolve(transport.root) !== transport.root) {
      refuse('the configured fixture root is not a plain absolute path');
    }
    if (typeof target.repository !== 'string' || !PUBLICATION_DIR.test(target.repository)) refuse('the fixture repository must be one directory name');
    const path = join(transport.root, target.repository);
    try {
      if (lstatSync(transport.root).isSymbolicLink() || lstatSync(path).isSymbolicLink() || !statSync(path).isDirectory()) {
        refuse('the fixture repository is not a plain directory');
      }
    } catch (err) {
      if (err instanceof OrkError) throw err;
      refuse('the fixture repository does not exist');
    }
    url = `file://${path}`;
  } else {
    return refuse('the transport must be https or file');
  }
  const env: NodeJS.ProcessEnv = {};
  if (credential !== undefined) {
    const { username, secret } = credential;
    if (!CREDENTIAL_USER.test(username ?? '') || !CREDENTIAL_SECRET.test(secret ?? '')) refuse('the credential is malformed');
    if (transport.scheme === 'https') {
      // Environment-supplied configuration, scoped to the one configured host: not on the command line, not in a URL.
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = `http.https://${transport.host}/.extraHeader`;
      env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`${username}:${secret}`).toString('base64')}`;
    }
  }
  return { url, env, base: [...enforcedConfig(identity), ...publicationConfig(transport)] };
}

// ── recovery checkpoints ────────────────────────────────────────────────

/**
 * The recovery checkpoint worker's own supervised capability (specification
 * `01M44SZ5ZZ` §11): pin a captured graph revision under a create-only local
 * checkpoint ref, store the service-written export and manifest files as
 * blobs, build their commits with a fixed date, and inspect and push the
 * immutable checkpoint refs and the configured private recovery branch.
 *
 * A closed set of fixed invocations built here from validated values: refs
 * are only `refs/ork-recovery/checkpoints/<checkpoint ID>/…` (local:
 * `graph`, `export`, `manifest`; remote: `<graph ID>/graph|export|manifest`)
 * and the configured `refs/heads/…` recovery branch; files only the graph's
 * own owner-only `checkpoints/<checkpoint ID>.export.json|manifest.json`;
 * the URL comes from the trusted transport and the repository the connector
 * named, the credential only through the child's environment. Never a
 * caller URL, path, refspec, `+`, bare `--force`, deletion or wildcard: a
 * local pin is created against the all-zero old value and never moves, and
 * every remote update carries a lease built here from its validated ref and
 * expected value — absent for an immutable checkpoint ref (create only),
 * the observed commit for the recovery branch (compare-and-swap) — so a ref
 * a racer wrote between inspection and push is refused, never moved. A
 * `refs/heads/` update with an expected commit is also checked here, before
 * the push, to be a fast-forward of it (`merge-base --is-ancestor` in the
 * graph's own repository): the lease alone would let a matching branch be
 * rewound to an unrelated commit, so the boundary does not rely on its
 * caller for that. The commit's private index file is the caller's to
 * remove: this module never unlinks.
 */
export type CheckpointRequest =
  /** This checkpoint's local pins: `for-each-ref` under its prefix. */
  | { kind: 'local-refs'; checkpointId: string }
  /** Create `refs/ork-recovery/checkpoints/<checkpoint ID>/<name>` at one full object ID; never moves an existing ref. */
  | { kind: 'pin'; checkpointId: string; name: 'graph' | 'export' | 'manifest'; revision: string }
  /** `hash-object -w` of one service-written checkpoint file: its blob ID. */
  | { kind: 'store-file'; file: string }
  /** A commit of `export.json` (and `manifest.json`) blobs, with a fixed date and an optional parent: its commit ID. */
  | {
      kind: 'commit';
      checkpointId: string;
      entries: Array<{ name: 'export.json' | 'manifest.json'; blob: string }>;
      parent?: string;
      message: string;
      date: string;
    }
  /** `ls-remote --refs` of named checkpoint refs and the recovery branch. */
  | { kind: 'inspect'; target: CheckpointTarget; refs: string[]; credential?: PublicationCredential }
  /**
   * One atomic push of full object IDs to named checkpoint refs and the
   * recovery branch, each under a lease: `expect` null means the ref must
   * be absent; a full object ID means the ref must still be exactly that.
   */
  | {
      kind: 'push';
      target: CheckpointTarget;
      updates: Array<{ revision: string; ref: string; expect: string | null }>;
      credential?: PublicationCredential;
    };

/** The private recovery repository: the configured transport and the repository the connector named. */
export interface CheckpointTarget {
  transport: PublicationTransport;
  /** `https`: `owner/name`. `file`: one directory name under the fixture root. */
  repository: string;
}

const CHECKPOINT_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** A remote checkpoint ref: per checkpoint, per graph, one of three artifacts. */
const CHECKPOINT_REMOTE_REF = /^refs\/ork-recovery\/checkpoints\/[0-7][0-9A-HJKMNP-TV-Z]{25}\/[0-7][0-9A-HJKMNP-TV-Z]{25}\/(?:graph|export|manifest)$/;
const CHECKPOINT_FILE = /^([0-7][0-9A-HJKMNP-TV-Z]{25})\.(?:export|manifest)\.json$/;
const CHECKPOINT_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/** The directory checkpoint files live in: the graph root's own, beside `repo/`. */
export function checkpointDirectory(graphRoot: string): string {
  return join(graphRoot, 'checkpoints');
}

/**
 * Check one checkpoint request and return the invocations its children run
 * (several only for `commit`, through a private index file), each with any
 * extra environment. Throws `ORK_GIT_REFUSED`.
 */
export function checkpointArgs(
  request: CheckpointRequest,
  graphRoot: string,
  identity: ManagedGitIdentity,
): Array<{ args: string[]; env: NodeJS.ProcessEnv; remote: boolean; guard?: string }> {
  const refuse = (why: string): never => {
    throw new OrkError(`managed git refused checkpoint: ${why}`, ORK_GIT_REFUSED);
  };
  const id = (value: unknown): string => (typeof value === 'string' && CHECKPOINT_ID.test(value) ? value : refuse('a checkpoint ID is one ULID'));
  const full = (rev: unknown): string => (typeof rev === 'string' && FULL_COMMIT.test(rev) ? rev : refuse('a revision is one full object ID'));
  const remoteRef = (ref: unknown): string =>
    typeof ref === 'string' && (CHECKPOINT_REMOTE_REF.test(ref) || PUBLICATION_REF.test(ref)) ? ref : refuse(`ref ${String(ref)} is not a checkpoint ref or a refs/heads/ recovery branch`);
  const local = [...enforcedConfig(identity)];
  switch (request?.kind) {
    case 'local-refs':
      return [{ args: [...local, 'for-each-ref', '--format=%(refname) %(objectname)', `refs/ork-recovery/checkpoints/${id(request.checkpointId)}/`], env: {}, remote: false }];
    case 'pin': {
      if (!['graph', 'export', 'manifest'].includes(request.name)) refuse('a pin is graph, export or manifest');
      const revision = full(request.revision);
      const ref = `refs/ork-recovery/checkpoints/${id(request.checkpointId)}/${request.name}`;
      return [{ args: [...local, 'update-ref', '--no-deref', ref, revision, '0'.repeat(revision.length)], env: {}, remote: false }];
    }
    case 'store-file': {
      const dir = checkpointDirectory(graphRoot);
      const file = request.file;
      if (typeof file !== 'string' || resolve(file) !== file || dirname(file) !== dir || !CHECKPOINT_FILE.test(basename(file))) {
        refuse('the file must be the graph\'s own checkpoints/<checkpoint ID>.export.json or .manifest.json');
      }
      try {
        const d = lstatSync(dir);
        const f = lstatSync(file);
        if (!d.isDirectory() || (d.mode & 0o077) !== 0 || !f.isFile() || (f.mode & 0o077) !== 0) refuse('the checkpoint directory and file must be owner-only plain entries');
      } catch (err) {
        if (err instanceof OrkError) throw err;
        refuse('the checkpoint file is not there');
      }
      return [{ args: [...local, 'hash-object', '-w', '--no-filters', '-t', 'blob', '--', file], env: {}, remote: false }];
    }
    case 'commit': {
      const cp = id(request.checkpointId);
      const entries = Array.isArray(request.entries) ? request.entries : refuse('a commit names its entries');
      const names = entries.map((e) => e?.name);
      if (entries.length === 0 || entries.length > 2 || new Set(names).size !== names.length || !names.every((n) => n === 'export.json' || n === 'manifest.json')) {
        refuse('a checkpoint commit holds export.json and optionally manifest.json');
      }
      if (typeof request.message !== 'string' || request.message.length === 0 || request.message.length > 4096 || request.message.includes('\0')) refuse('a commit message is plain text');
      if (typeof request.date !== 'string' || !CHECKPOINT_DATE.test(request.date)) refuse('a commit date is an ISO 8601 UTC time');
      const index = join(checkpointDirectory(graphRoot), `${cp}.index`);
      const env = { GIT_INDEX_FILE: index };
      const dated = { GIT_AUTHOR_DATE: request.date, GIT_COMMITTER_DATE: request.date };
      return [
        { args: [...local, 'read-tree', '--empty'], env, remote: false },
        ...entries.map((e) => ({ args: [...local, 'update-index', '--add', '--cacheinfo', `100644,${full(e.blob)},${e.name}`], env, remote: false })),
        { args: [...local, 'write-tree'], env, remote: false },
        // The tree ID the previous step printed is appended by `ManagedGraph.checkpoint`.
        { args: [...local, 'commit-tree', ...(request.parent === undefined ? [] : ['-p', full(request.parent)]), '-m', request.message], env: dated, remote: false },
      ];
    }
    case 'inspect': {
      const refs = Array.isArray(request.refs) && request.refs.length > 0 && request.refs.length <= 8 ? request.refs.map(remoteRef) : refuse('inspect names 1 to 8 refs');
      const { url, env, base } = remoteOf(request.target, request.credential, identity, refuse);
      return [{ args: [...base, 'ls-remote', '--refs', url, ...refs], env, remote: true }];
    }
    case 'push': {
      const updates = Array.isArray(request.updates) && request.updates.length > 0 && request.updates.length <= 4 ? request.updates : refuse('a push names 1 to 4 updates');
      const refs = updates.map((u) => remoteRef(u?.ref));
      if (new Set(refs).size !== refs.length) refuse('a push names each ref once');
      const refspecs = updates.map((u, i) => `${full(u.revision)}:${refs[i]}`);
      if (!updates.every((u) => u.expect === null || (typeof u.expect === 'string' && FULL_COMMIT.test(u.expect)))) refuse('a lease expects absence or one full object ID');
      // The lease is built here, per validated ref: empty (absent) or one full object ID. Never a caller option.
      const leases = updates.map((u, i) => `--force-with-lease=${refs[i]}:${u.expect === null ? '' : full(u.expect)}`);
      // A branch update with an expected commit must fast-forward it: proven locally before anything reaches the remote.
      const ancestry = updates
        .filter((u, i) => u.expect !== null && PUBLICATION_REF.test(refs[i]!))
        .map((u) => ({
          args: [...local, 'merge-base', '--is-ancestor', full(u.expect), full(u.revision)],
          env: {},
          remote: false,
          guard: 'a recovery branch update must fast-forward its expected commit',
        }));
      const { url, env, base } = remoteOf(request.target, request.credential, identity, refuse);
      return [
        ...ancestry,
        {
          args: [...base, 'push', '--porcelain', '--atomic', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--no-signed', ...leases, url, ...refspecs],
          env,
          remote: true,
        },
      ];
    }
    default:
      return refuse('unknown checkpoint request');
  }
}

// ── checkpoint restore ──────────────────────────────────────────────────

/**
 * The administrator restore procedure's own supervised capability
 * (specification `01M44SZ5ZZ` §11: "retrieve and verify every referenced
 * graph object/ref plus metadata hash, restore into inactive managed
 * stores"). A closed set of fixed invocations built here from validated
 * values, for a graph root that is not yet enrolled:
 *
 * - `fetch` copies exactly one checkpoint's three immutable remote refs —
 *   `refs/ork-recovery/checkpoints/<checkpoint ID>/<graph ID>/graph|export|manifest`
 *   — from the trusted transport and the repository the connector named into
 *   create-only local refs `refs/ork/restore/<checkpoint ID>/graph|export|manifest`.
 *   No `+`, no wildcard, no tags, no submodules, no FETCH_HEAD, no automatic
 *   maintenance; every received object is checked (`fetch.fsckObjects`). The
 *   credential reaches the child only through its environment.
 * - `fetch-branch` copies the configured recovery branch — a chain of
 *   manifest commits holding only export and manifest blobs — into
 *   `refs/ork/restore/recovery-branch`, so its manifests can name the
 *   checkpoint to select; `local-branch` reads where it is.
 * - `blob` reads one of a checkpoint commit's two fixed files,
 *   `export.json` or `manifest.json`, at a full commit ID.
 * - `local-refs` lists this checkpoint's local restore refs.
 *
 * Inventory, object integrity and the data branch use the import capability
 * (`importArgs`: `tree`, `commits`, `fsck`, `create-ref`), which already
 * names nothing but the graph's own repository.
 */
export type RestoreRequest =
  | { kind: 'fetch'; target: CheckpointTarget; checkpointId: string; graphId: string; credential?: PublicationCredential }
  /** The configured recovery branch — its chain of manifest commits — into `refs/ork/restore/recovery-branch`. */
  | { kind: 'fetch-branch'; target: CheckpointTarget; ref: string; credential?: PublicationCredential }
  /** Where the fetched recovery branch is. */
  | { kind: 'local-branch' }
  | { kind: 'blob'; revision: string; name: 'export.json' | 'manifest.json' }
  | { kind: 'local-refs'; checkpointId: string };

/** A local restore ref: per checkpoint, one of three artifacts. */
export function restoreRef(checkpointId: string, artifact: 'graph' | 'export' | 'manifest'): string {
  return `refs/ork/restore/${checkpointId}/${artifact}`;
}

/** Where `fetch-branch` puts the recovery branch. */
export const RESTORE_BRANCH_REF = 'refs/ork/restore/recovery-branch';

/** Check one restore request and return what its child runs with. Throws `ORK_GIT_REFUSED`. */
export function restoreArgs(request: RestoreRequest, identity: ManagedGitIdentity): { args: string[]; env: NodeJS.ProcessEnv; remote: boolean } {
  const refuse = (why: string): never => {
    throw new OrkError(`managed git refused restore: ${why}`, ORK_GIT_REFUSED);
  };
  const id = (value: unknown, what: string): string => (typeof value === 'string' && CHECKPOINT_ID.test(value) ? value : refuse(`${what} is one ULID`));
  const local = [...enforcedConfig(identity)];
  const fetchConfig = [
    'fetch.fsckObjects=true',
    'transfer.fsckObjects=true',
    'fetch.recurseSubmodules=false',
    'fetch.writeCommitGraph=false',
    'fetch.prune=false',
    'fetch.pruneTags=false',
  ].flatMap((pair) => ['-c', pair]);
  const fetch = ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', '--no-auto-gc', '--refmap='];
  switch (request?.kind) {
    case 'fetch': {
      const checkpointId = id(request.checkpointId, 'a checkpoint ID');
      const graphId = id(request.graphId, 'a graph ID');
      const { url, env, base } = remoteOf(request.target, request.credential, identity, refuse);
      const refspecs = (['graph', 'export', 'manifest'] as const).map(
        (artifact) => `refs/ork-recovery/checkpoints/${checkpointId}/${graphId}/${artifact}:${restoreRef(checkpointId, artifact)}`,
      );
      return { args: [...base, ...fetchConfig, ...fetch, url, ...refspecs], env, remote: true };
    }
    case 'fetch-branch': {
      const ref = typeof request.ref === 'string' && PUBLICATION_REF.test(request.ref) ? request.ref : refuse('the recovery branch is a configured refs/heads/ branch');
      const { url, env, base } = remoteOf(request.target, request.credential, identity, refuse);
      return { args: [...base, ...fetchConfig, ...fetch, url, `${ref}:${RESTORE_BRANCH_REF}`], env, remote: true };
    }
    case 'local-branch':
      return { args: [...local, 'rev-parse', '--verify', '--quiet', RESTORE_BRANCH_REF], env: {}, remote: false };
    case 'blob': {
      const revision = typeof request.revision === 'string' && FULL_COMMIT.test(request.revision) ? request.revision : refuse('a revision is one full commit ID');
      if (request.name !== 'export.json' && request.name !== 'manifest.json') refuse('a checkpoint file is export.json or manifest.json');
      return { args: [...local, 'cat-file', 'blob', `${revision}:${request.name}`], env: {}, remote: false };
    }
    case 'local-refs':
      return { args: [...local, 'for-each-ref', '--format=%(refname) %(objectname)', `refs/ork/restore/${id(request.checkpointId, 'a checkpoint ID')}/`], env: {}, remote: false };
    default:
      return refuse('unknown restore request');
  }
}

// ── initial history import ──────────────────────────────────────────────

/**
 * The initial history import's own supervised capability (specification
 * `01M44SZ5ZZ` §9, §10): read a captured Git bundle that the service has
 * already copied into the graph's own `imports/` directory, bring its objects
 * into the managed repository, create its refs without moving any, and read
 * back the inventory verification compares. A closed set of fixed
 * invocations built here — no caller path, URL, remote, refspec or option.
 * The bundle is a file of objects and refs: no source configuration, hook or
 * alternates file can arrive through it, and the staged repository keeps the
 * same configuration and link checks as every managed repository.
 */
export type ImportRequest =
  | { kind: 'bundle-verify'; bundle: string }
  | { kind: 'bundle-heads'; bundle: string }
  | { kind: 'unbundle'; bundle: string }
  /** Create a ref that does not exist yet (never moves one): an import provenance ref, or the data branch. */
  | { kind: 'create-ref'; ref: string; revision: string }
  | { kind: 'refs' }
  | { kind: 'commits'; revisions: string[] }
  | { kind: 'reachable'; revisions: string[] }
  | { kind: 'sizes' }
  | { kind: 'tree'; revision: string }
  | { kind: 'fsck' };

/** `refs/ork/import/<import ULID>/<source ref without refs/>`, for the graph refs a capture copies. */
const IMPORT_REF = /^refs\/ork\/import\/[0-7][0-9A-HJKMNP-TV-Z]{25}\/(?:heads|ork|ork-recovery)\/(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)))[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}(?<![./])$/;
const IMPORT_BUNDLE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}\.bundle$/;

/** Check one import request against the graph's own root and return the arguments its child runs. Throws `ORK_GIT_REFUSED`. */
export function importArgs(request: ImportRequest, graphRoot: string, dataBranch: string): string[] {
  const refuse = (why: string): never => {
    throw new OrkError(`managed git refused import: ${why}`, ORK_GIT_REFUSED);
  };
  const full = (rev: unknown): string => (typeof rev === 'string' && FULL_COMMIT.test(rev) ? rev : refuse('a revision is one full object ID'));
  const bundle = (path: unknown): string => {
    const dir = join(graphRoot, 'imports');
    if (typeof path !== 'string' || resolve(path) !== path || dirname(path) !== dir || !IMPORT_BUNDLE.test(basename(path))) {
      return refuse('the bundle must be the graph\'s own imports/<import ID>.bundle');
    }
    try {
      const d = lstatSync(dir);
      const f = lstatSync(path);
      if (!d.isDirectory() || (d.mode & 0o077) !== 0 || !f.isFile() || (f.mode & 0o077) !== 0) refuse('the import directory and bundle must be owner-only plain entries');
    } catch (err) {
      if (err instanceof OrkError) throw err;
      refuse('the bundle is not there');
    }
    return path;
  };
  const revisions = (list: unknown): string[] =>
    Array.isArray(list) && list.length > 0 && list.length <= 1000 ? list.map(full) : refuse('name 1 to 1000 revisions');
  switch (request?.kind) {
    case 'bundle-verify':
      return ['bundle', 'verify', '--quiet', bundle(request.bundle)];
    case 'bundle-heads':
      return ['bundle', 'list-heads', bundle(request.bundle)];
    case 'unbundle':
      return ['bundle', 'unbundle', bundle(request.bundle)];
    case 'create-ref': {
      const ref = request.ref;
      if (typeof ref !== 'string' || (!IMPORT_REF.test(ref) && ref !== `refs/heads/${dataBranch}`)) refuse(`ref ${String(ref)} is not an import ref or the data branch`);
      const revision = full(request.revision);
      return ['update-ref', '--no-deref', ref, revision, '0'.repeat(revision.length)];
    }
    case 'refs':
      return ['for-each-ref', '--format=%(refname) %(objectname)'];
    case 'commits':
      return ['rev-list', '--parents', ...revisions(request.revisions)];
    case 'reachable':
      return ['rev-list', '--objects', '--no-object-names', ...revisions(request.revisions)];
    case 'sizes':
      return ['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)'];
    case 'tree':
      return ['ls-tree', '-r', '-l', '-z', '--full-tree', full(request.revision)];
    case 'fsck':
      return ['fsck', '--full', '--no-dangling', '--no-progress'];
    default:
      return refuse('unknown import request');
  }
}

/** Configuration keys a managed repository may carry: what `git init` writes, nothing else. */
const LOCAL_CONFIG = new Set([
  'core.repositoryformatversion',
  'core.filemode',
  'core.bare',
  'core.logallrefupdates',
  'core.ignorecase',
  'core.precomposeunicode',
  'extensions.objectformat',
]);

/**
 * Refuse a repository carrying configuration or files this service never
 * writes: includes, filters, hooks paths, alternates, grafts, an attributes
 * file in the repository, per-worktree config — anything an imported or
 * tampered repository could use to run or redirect something.
 */
export function checkLocalConfig(listing: string, commonDir: string): 'sha1' | 'sha256' {
  let format: 'sha1' | 'sha256' = 'sha1';
  for (const entry of listing.split('\0')) {
    if (entry === '') continue;
    const newline = entry.indexOf('\n');
    const key = (newline < 0 ? entry : entry.slice(0, newline)).toLowerCase();
    const value = newline < 0 ? '' : entry.slice(newline + 1);
    if (!LOCAL_CONFIG.has(key)) {
      throw new OrkError(`the managed repository's configuration sets ${key}, which this service never writes`, ORK_GIT_CONFIG);
    }
    if (key === 'extensions.objectformat') {
      if (value !== 'sha1' && value !== 'sha256') {
        throw new OrkError(`unknown object format ${value}`, ORK_GIT_CONFIG);
      }
      format = value;
    }
  }
  for (const file of ['info/attributes', 'objects/info/alternates', 'info/grafts', 'config.worktree']) {
    if (existsSync(join(commonDir, file))) {
      throw new OrkError(`the managed repository holds ${file}, which this service never writes`, ORK_GIT_CONFIG);
    }
  }
  return format;
}

/** Files whose presence the service never causes, in a repository's common directory. */
const FOREIGN_FILES = ['info/attributes', 'objects/info/alternates', 'info/grafts', 'config.worktree', 'commondir', 'modules'];

/**
 * Refuse unexpected Git link state: the repository's `.git` must be a real
 * directory, not a gitfile or symlink, with no `commondir` of its own; its
 * only linked worktree, when there is one, must be the data worktree, linked
 * both ways exactly as `git worktree add` writes it (`gitdir` and `commondir`
 * in the administrative directory, a `gitdir:` file in the worktree).
 * Anything else — a second worktree, a worktree whose `.git` points
 * elsewhere, a gitfile redirecting the repository — could make a managed
 * invocation read or write a directory the service does not own.
 */
export function checkGitLinks(repository: string, worktree: string): void {
  const fail = (why: string): never => {
    throw new OrkError(`the managed repository ${repository} has unexpected Git link state: ${why}`, ORK_GIT_CONFIG);
  };
  const git = join(repository, '.git');
  const kind = (path: string): 'dir' | 'file' | 'other' | null => {
    try {
      const stats = lstatSync(path);
      return stats.isDirectory() ? 'dir' : stats.isFile() ? 'file' : 'other';
    } catch {
      return null;
    }
  };
  if (kind(git) !== 'dir') fail(`${git} is not a directory`);
  for (const file of FOREIGN_FILES) if (kind(join(git, file)) !== null) fail(`${join(git, file)} exists`);
  const name = basename(worktree);
  const admin = join(git, 'worktrees');
  const entries = kind(admin) === null ? [] : kind(admin) === 'dir' ? readdirSync(admin) : fail(`${admin} is not a directory`);
  const linked = kind(worktree) !== null;
  if (entries.length > 1 || (entries.length === 1 && entries[0] !== name)) {
    fail(`linked worktrees ${entries.join(', ')} — only ${name} is the service's`);
  }
  if (entries.length === 0 && !linked) return;
  if (entries.length === 0) return fail(`${worktree} exists with no administrative entry`);
  if (!linked) return fail(`${join(admin, name)} names a worktree that is not there`);
  const read = (path: string): string => (kind(path) === 'file' ? readFileSync(path, 'utf8') : fail(`${path} is not a regular file`));
  if (read(join(admin, name, 'gitdir')) !== `${join(worktree, '.git')}\n`) fail(`${join(admin, name, 'gitdir')} points elsewhere`);
  if (read(join(admin, name, 'commondir')) !== '../..\n') fail(`${join(admin, name, 'commondir')} points elsewhere`);
  if (kind(join(worktree, '.git')) !== 'file' || read(join(worktree, '.git')) !== `gitdir: ${join(admin, name)}\n`) {
    fail(`${join(worktree, '.git')} does not link back to ${join(admin, name)}`);
  }
}

/** `git version 2.42.0` → whether it meets the managed minimum. */
export function supportedGitVersion(text: string): boolean {
  const version = /^git version (\d+)\.(\d+)/.exec(text.trim());
  if (version === null) return false;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major > MANAGED_GIT_MINIMUM.major || (major === MANAGED_GIT_MINIMUM.major && minor >= MANAGED_GIT_MINIMUM.minor);
}

// ── the service ─────────────────────────────────────────────────────────

/** Refuse a root that is not an owner-only directory of this user's, reached without a symlink. */
function checkRoot(path: string): void {
  const fail = (why: string): never => {
    throw new OrkError(`${path} ${why} — refusing it as a managed root`, ORK_MANAGED_ROOT);
  };
  if (!isAbsolute(path)) fail('is not absolute');
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return fail('does not exist');
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) fail('is not a directory');
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) fail('belongs to another user');
  if ((stats.mode & 0o077) !== 0) fail('is readable or writable by others');
  if (realpathSync(path) !== resolve(path)) fail('is reached through a symlink');
}

function checkExecutable(path: string, what: string): void {
  if (!isAbsolute(path)) {
    throw new OrkError(`the ${what} must be named by absolute path, not ${path}`, ORK_RUNNER_UNAVAILABLE);
  }
  try {
    accessSync(path, constants.X_OK);
  } catch (err) {
    throw new OrkError(
      `the ${what} ${path} cannot be executed (${(err as Error).message}) — no git child is started ` +
        'without it, and none is started any other way',
      ORK_RUNNER_UNAVAILABLE,
    );
  }
}

/** A refusal for a lock someone else holds, with the holders named. */
function heldError(path: string, code: string, what: string): OrkHeldError {
  const here = heldInThisProcess(path);
  const scan = scanHolders(statOf(path), { exclude: [process.pid] });
  const who = here !== null ? 'held by this process already' : describeHolders(scan);
  return new OrkHeldError(
    `${what} is owned elsewhere: ${path} is ${who}. no timeout breaks this — it frees when the last ` +
      'holder exits',
    code,
    path,
    scan,
  );
}

function statOf(path: string): { dev: bigint; ino: bigint } {
  const stats = statSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino };
}

/** Holders of a lock file other than this process. */
function othersHolding(lock: PermanentLock): HolderScan {
  return scanHolders({ dev: lock.dev, ino: lock.ino }, { exclude: [process.pid] });
}

export interface ManagedService {
  readonly home: string;
  readonly admission: Admission;
  /** Git's `--version` line, as the runner reported it at open. */
  readonly gitVersion: string;
  /**
   * Open a graph's managed repository under its permanent lock. `boundary`
   * runs before every Git invocation the graph admits (the caller's held-root
   * checks); throwing closes the graph's admission.
   */
  openGraph(graphId: string, options?: { create?: boolean; boundary?: () => void }): Promise<ManagedGraph>;
  /** Other processes holding the home lock right now. */
  holders(): HolderScan;
  /** Close admission, drain every graph and runner, then close the home lock. */
  stop(): Promise<StopReport>;
}

export interface ManagedGraph {
  readonly graphId: string;
  /** The managed repository. */
  readonly repository: string;
  /** Its data worktree. */
  readonly worktree: string;
  readonly lockPath: string;
  /** Every Git child this graph starts, constrained and supervised. */
  readonly spawn: GitSpawn;
  readonly seam: GitSeam;
  readonly admission: Admission;
  /** Runners still alive — Git, or something Git left behind. */
  readonly live: number;
  readonly survivors: readonly SurvivorRecord[];
  /**
   * Open (or, with `create`, initialize) the graph's OrkStore over this
   * graph's seam. With `serverAuthority`, the store is this service's
   * format-4 server-authority graph (`StoreOptions.serverAuthority`).
   */
  store(options?: { create?: boolean; serverAuthority?: ServerAuthority }): Promise<OrkStore>;
  /** Explicit, supervised maintenance: `git maintenance run --task=gc --quiet`. */
  maintain(): Promise<GitResult>;
  /**
   * Publication's own supervised capability (`publicationArgs`): inspect the
   * configured remote graph ref, or fast-forward it to one pinned commit.
   * Never reachable through `spawn`. An aborted `signal` stops the child
   * (SIGTERM to Git under the still-supervising runner; Linux) — the
   * publisher's whole-attempt deadline and its stop.
   */
  publication(request: PublicationRequest, options?: { signal?: AbortSignal }): Promise<GitResult>;
  /**
   * The initial history import's own supervised capability (`importArgs`).
   * Never reachable through `spawn`.
   */
  importHistory(request: ImportRequest): Promise<GitResult>;
  /**
   * The recovery checkpoint worker's own supervised capability
   * (`checkpointArgs`). Never reachable through `spawn`. An aborted `signal`
   * stops a remote child, as publication's does. A `commit` leaves its
   * private index file (`checkpoints/<checkpoint ID>.index`) for the caller
   * to remove; the next commit's `read-tree --empty` resets it regardless.
   */
  checkpoint(request: CheckpointRequest, options?: { signal?: AbortSignal }): Promise<GitResult>;
  /**
   * The administrator restore procedure's own supervised capability
   * (`restoreArgs`). Never reachable through `spawn`. An aborted `signal`
   * stops a remote child, as publication's does.
   */
  restore(request: RestoreRequest, options?: { signal?: AbortSignal }): Promise<GitResult>;
  /** Other processes holding this graph's lock right now. */
  holders(): HolderScan;
  /**
   * The integrity hold that closed this graph's admission, once one has;
   * null for an open graph and for a planned close (`closeAdmission`,
   * `close`, the service stopping).
   */
  readonly hold: IntegrityHold | null;
  /** Close this graph's admission with a reason; nothing further starts. A planned close: never a hold. */
  closeAdmission(reason: string): void;
  /** Close admission, wait for every runner and descendant, report, release the lock. */
  close(): Promise<DrainReport>;
}

/**
 * Open the managed service: take the home lock, prove the runner and Git
 * work through supervision, and return the interface every graph opens from.
 *
 * Refuses — and holds nothing afterwards — when the home lock is held
 * (`ORK_SERVICE_HELD`, holders named), the runner is missing or cannot run
 * Git (`ORK_RUNNER_UNAVAILABLE`), or Git is older than 2.42
 * (`ORK_GIT_UNSUPPORTED`).
 */
export async function openManagedService(options: ManagedServiceOptions): Promise<ManagedService> {
  const home = options.home;
  checkRoot(home);
  checkExecutable(options.runner, 'native runner');
  checkExecutable(options.git, 'git executable');
  const homeLockPath = join(home, 'service.lock');
  const homeLock = acquirePermanentLock(homeLockPath, (path) =>
    heldError(path, ORK_SERVICE_HELD, `the managed service home ${home}`),
  );

  // Service scratch, outside every graph's repository: Git's HOME (empty)
  // and the template directory `git init` copies (empty, so no sample hooks,
  // no `info/exclude`, no template config).
  const scratch = join(home, 'git-env');
  const scratchHome = join(scratch, 'home');
  const template = join(scratch, 'template');
  try {
    for (const dir of [scratch, scratchHome, template]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      checkRoot(dir);
    }
    for (const dir of [scratchHome, template]) {
      if (readdirSync(dir).length !== 0) {
        throw new OrkError(`${dir} is not empty; the service never writes into it`, ORK_MANAGED_ROOT);
      }
    }
  } catch (err) {
    homeLock.release();
    throw err;
  }

  const admission: Admission = { open: true, reason: null };
  const graphs = new Map<string, ManagedGraphImpl>();
  const close = (reason: string): void => {
    if (!admission.open) return;
    admission.open = false;
    admission.reason = reason;
    for (const graph of graphs.values()) graph.closeAdmission(reason);
    homeRunner.closeAdmission();
  };
  const supervision = (): Supervision => ({
    host: options.runner,
    homeLockFd: homeLock.fd,
    git: options.git,
    onHostLost: (reason: string) => close(`runner unavailable: ${reason}`),
    onRunnerKilled: (signal: string) =>
      close(`a runner was killed by ${signal}; its git children are no longer supervised by this service`),
  });
  const homeRunner = supervisedRunner(supervision(), null);
  const env = (format?: 'sha1' | 'sha256'): NodeJS.ProcessEnv =>
    managedEnv({ git: options.git, scratchHome, identity: options.identity, objectFormat: format });

  // The first supervised child: Git's version, through the runner, under the
  // home lock. A runner that cannot do this much never admits anything.
  let gitVersion: string;
  try {
    const probe = await homeRunner.spawn({ cwd: scratchHome, args: [...enforcedConfig(options.identity), '--version'], env: env() });
    if (probe.code !== 0 || !admission.open) {
      throw new OrkError(
        `the native runner ${options.runner} could not run ${options.git}: ${admission.reason ?? (probe.stderr.trim() || `exit ${probe.code}`)}`,
        ORK_RUNNER_UNAVAILABLE,
      );
    }
    gitVersion = probe.stdout.trim();
    if (!supportedGitVersion(gitVersion)) {
      throw new OrkError(
        `${options.git} reports '${gitVersion}'; the managed service needs Git ` +
          `${MANAGED_GIT_MINIMUM.major}.${MANAGED_GIT_MINIMUM.minor} or newer`,
        ORK_GIT_UNSUPPORTED,
      );
    }
  } catch (err) {
    close(`startup refused: ${(err as Error).message}`);
    await homeRunner.settle();
    homeLock.release();
    throw err;
  }

  const service: ManagedService = {
    home,
    get admission(): Admission {
      return { ...admission };
    },
    gitVersion,
    async openGraph(graphId, openOptions = {}) {
      if (!admission.open) throw new OrkError(`admission is closed: ${admission.reason}`, ORK_ADMISSION_CLOSED);
      if (!isUlid(graphId)) throw new OrkError(`'${graphId}' is not a graph ID`, ORK_MANAGED_ROOT);
      const root = join(home, 'graphs', graphId);
      if (openOptions.create === true) mkdirSync(root, { recursive: true, mode: 0o700 });
      checkRoot(join(home, 'graphs'));
      checkRoot(root);
      const lock = acquirePermanentLock(join(root, 'graph.lock'), (path) =>
        heldError(path, ORK_REPO_HELD, `graph ${graphId}`),
      );
      const runner = supervisedRunner(supervision(), lock.fd);
      try {
        const graph = new ManagedGraphImpl({
          graphId,
          root,
          lock,
          runner,
          env,
          identity: options.identity,
          template,
          serviceAdmission: admission,
          boundary: openOptions.boundary,
          onHeld: (hold) => options.onGraphHeld?.(graphId, hold),
          onClosed: () => graphs.delete(graphId),
        });
        await graph.prepare(openOptions.create === true);
        graphs.set(graphId, graph);
        return graph;
      } catch (err) {
        // Drain before letting go, as on every other path: a runner that ran
        // a check still holds the lock until it has exited.
        runner.closeAdmission();
        await runner.settle();
        lock.release();
        throw err;
      }
    },
    holders: () => othersHolding(homeLock),
    async stop() {
      close('the service is stopping');
      const reports: Record<string, DrainReport> = {};
      for (const [id, graph] of [...graphs]) reports[id] = await graph.close();
      await homeRunner.settle();
      const report: StopReport = {
        graphs: reports,
        home: { survivors: [...homeRunner.survivorRecords], holders: othersHolding(homeLock) },
      };
      homeLock.release();
      return report;
    },
  };
  return service;
}

class ManagedGraphImpl implements ManagedGraph {
  readonly graphId: string;
  readonly repository: string;
  readonly worktree: string;
  readonly lockPath: string;
  readonly spawn: GitSpawn;
  readonly seam: GitSeam;
  private readonly own: Admission = { open: true, reason: null };
  private heldBy: IntegrityHold | null = null;
  private format: 'sha1' | 'sha256' = 'sha1';
  private readonly scope: InvocationScope;
  private closing: Promise<DrainReport> | null = null;
  /** The validated `config` file's SHA-256, once `prepare` has validated it. */
  private configDigest: string | null = null;

  constructor(
    private readonly input: {
      graphId: string;
      root: string;
      lock: PermanentLock;
      runner: SupervisedRunner;
      env: (format?: 'sha1' | 'sha256') => NodeJS.ProcessEnv;
      identity: ManagedGitIdentity;
      template: string;
      serviceAdmission: Admission;
      boundary?: () => void;
      onHeld?: (hold: IntegrityHold) => void;
      onClosed: () => void;
    },
  ) {
    this.graphId = input.graphId;
    this.repository = join(input.root, 'repo');
    this.worktree = join(this.repository, '.git', 'ork', 'worktree');
    this.lockPath = input.lock.path;
    this.scope = { cwds: [this.repository, this.worktree], paths: [this.worktree] };
    this.spawn = (invocation: GitInvocation) => this.run(invocation.cwd, () =>
      constrainArgs(invocation.args, invocation.cwd, this.scope, input.identity),
    );
    this.seam = gitSeam(this.spawn);
  }

  get admission(): Admission {
    if (!this.input.serviceAdmission.open) return { ...this.input.serviceAdmission };
    return { ...this.own };
  }

  get live(): number {
    return this.input.runner.live;
  }

  get survivors(): readonly SurvivorRecord[] {
    return this.input.runner.survivorRecords;
  }

  get hold(): IntegrityHold | null {
    return this.heldBy === null ? null : { ...this.heldBy };
  }

  closeAdmission(reason: string): void {
    if (!this.own.open) return;
    this.own.open = false;
    this.own.reason = reason;
    this.input.runner.closeAdmission();
  }

  /** An integrity failure was detected: close admission and record the hold, once; tell the owner. */
  private holdAdmission(code: string, reason: string): void {
    if (this.heldBy !== null || !this.own.open) {
      this.closeAdmission(reason);
      return;
    }
    this.heldBy = { code, reason };
    this.closeAdmission(reason);
    try {
      this.input.onHeld?.({ ...this.heldBy });
    } catch {
      // The owner's listener never changes what was detected.
    }
  }

  /**
   * Run one Git child, or refuse. Admission first, then the lock file must
   * still be the inode this graph holds (a replaced or unlinked lock file
   * closes admission), then the allowlist, then the runner.
   */
  private async run(cwd: string, argsFor: () => string[], internal = false, extraEnv?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<GitResult> {
    const admission = this.admission;
    if (!admission.open) {
      throw new OrkError(`graph ${this.graphId}: admission is closed: ${admission.reason}`, ORK_ADMISSION_CLOSED);
    }
    let current: { dev: bigint; ino: bigint } | null = null;
    try {
      current = statOf(this.lockPath);
    } catch {
      current = null;
    }
    if (current === null || current.dev !== this.input.lock.dev || current.ino !== this.input.lock.ino) {
      this.holdAdmission(ORK_MANAGED_ROOT, `the lock file ${this.lockPath} no longer names the lock this graph holds`);
      throw new OrkError(`graph ${this.graphId}: ${this.own.reason}`, ORK_ADMISSION_CLOSED);
    }
    try {
      this.input.boundary?.();
    } catch (err) {
      this.holdAdmission((err as OrkError).code ?? ORK_MANAGED_ROOT, (err as Error).message);
      throw new OrkError(`graph ${this.graphId}: ${this.own.reason}`, ORK_ADMISSION_CLOSED);
    }
    this.recheckLocal();
    if (!internal && !this.scope.cwds.includes(resolve(cwd))) {
      throw new OrkError(`managed git refused cwd ${cwd}`, ORK_GIT_REFUSED);
    }
    const args = argsFor();
    return this.input.runner.spawn({ cwd, args, env: { ...this.input.env(this.format), ...extraEnv }, ...(signal === undefined ? {} : { signal }) });
  }

  /** The local-configuration recheck described at the top of this module. */
  private recheckLocal(): void {
    if (this.configDigest === null) return;
    let problem: string | null = null;
    try {
      if (this.currentConfigDigest() !== this.configDigest) {
        problem = 'its configuration changed after it was validated';
      } else {
        checkGitLinks(this.repository, this.worktree);
      }
    } catch (err) {
      problem = (err as Error).message;
    }
    if (problem !== null) {
      this.holdAdmission(ORK_GIT_CONFIG, `tampering detected in graph ${this.graphId}'s managed repository: ${problem}`);
      throw new OrkError(this.own.reason!, ORK_GIT_CONFIG);
    }
  }

  /** An internal invocation: same runner, environment and configuration; not reachable by `spawn`. */
  private async internal(cwd: string, args: string[]): Promise<GitResult> {
    return this.run(cwd, () => [...enforcedConfig(this.input.identity), ...args], true);
  }

  /** Initialize the repository when asked to, then check what it carries. */
  async prepare(create: boolean): Promise<void> {
    if (!existsSync(join(this.repository, '.git'))) {
      if (!create) {
        throw new OrkError(`graph ${this.graphId} has no managed repository at ${this.repository}`, ORK_MANAGED_ROOT);
      }
      if (existsSync(this.repository) && readdirSync(this.repository).length !== 0) {
        throw new OrkError(`${this.repository} exists and is not a repository; refusing to adopt it`, ORK_MANAGED_ROOT);
      }
      mkdirSync(this.repository, { recursive: true, mode: 0o700 });
      const init = await this.internal(this.input.root, [
        'init',
        '--quiet',
        `--template=${this.input.template}`,
        '--initial-branch=main',
        this.repository,
      ]);
      if (init.code !== 0) throw new OrkError(`git init failed: ${init.stderr.trim()}`, ORK_GIT_CONFIG);
    }
    checkRoot(this.repository);
    const listing = await this.internal(this.repository, ['config', '--local', '--no-includes', '--list', '-z']);
    if (listing.code !== 0) {
      throw new OrkError(`could not read the managed repository's configuration: ${listing.stderr.trim()}`, ORK_GIT_CONFIG);
    }
    this.format = checkLocalConfig(listing.stdout, join(this.repository, '.git'));
    checkGitLinks(this.repository, this.worktree);
    this.configDigest = this.currentConfigDigest();
  }

  /** The `config` file's SHA-256, or `absent` — a file appearing later is a change like any other. */
  private currentConfigDigest(): string {
    const path = join(this.repository, '.git', 'config');
    if (!existsSync(path)) return 'absent';
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  }

  async store(options: { create?: boolean; serverAuthority?: ServerAuthority } = {}): Promise<OrkStore> {
    const opts = {
      spawnGit: this.spawn,
      worktreeDir: this.worktree,
      ...(options.serverAuthority === undefined ? {} : { serverAuthority: options.serverAuthority }),
    };
    return options.create === true ? OrkStore.init(this.repository, opts) : OrkStore.open(this.repository, opts);
  }

  async maintain(): Promise<GitResult> {
    return this.internal(this.worktree, ['maintenance', 'run', '--task=gc', '--quiet']);
  }

  async publication(request: PublicationRequest, options: { signal?: AbortSignal } = {}): Promise<GitResult> {
    const invocation = publicationArgs(request, this.input.identity);
    return this.run(this.repository, () => invocation.args, true, invocation.env, options.signal);
  }

  async importHistory(request: ImportRequest): Promise<GitResult> {
    const args = importArgs(request, this.input.root, DATA_BRANCH);
    return this.internal(this.repository, args);
  }

  async checkpoint(request: CheckpointRequest, options: { signal?: AbortSignal } = {}): Promise<GitResult> {
    const steps = checkpointArgs(request, this.input.root, this.input.identity);
    let tree: string | null = null;
    let last: GitResult = { code: 0, stdout: '', stderr: '' };
    for (const [i, step] of steps.entries()) {
      // A commit's last step names the tree its previous step wrote.
      const args = request.kind === 'commit' && i === steps.length - 1 ? [...step.args.slice(0, step.args.indexOf('commit-tree') + 1), tree!, ...step.args.slice(step.args.indexOf('commit-tree') + 1)] : step.args;
      last = await this.run(this.repository, () => args, true, step.env, step.remote ? options.signal : undefined);
      // A guard that does not hold refuses the request; nothing after it runs.
      if (step.guard !== undefined && last.code !== 0) throw new OrkError(`managed git refused checkpoint: ${step.guard}`, ORK_GIT_REFUSED);
      if (last.code !== 0) break;
      if (request.kind === 'commit' && args.includes('write-tree')) {
        tree = last.stdout.trim();
        if (!FULL_COMMIT.test(tree)) return { code: 1, stdout: '', stderr: 'write-tree did not name a tree' };
      }
    }
    return last;
  }

  async restore(request: RestoreRequest, options: { signal?: AbortSignal } = {}): Promise<GitResult> {
    const invocation = restoreArgs(request, this.input.identity);
    return this.run(this.repository, () => invocation.args, true, invocation.env, invocation.remote ? options.signal : undefined);
  }

  holders(): HolderScan {
    return othersHolding(this.input.lock);
  }

  close(): Promise<DrainReport> {
    if (this.closing === null) {
      this.closing = (async () => {
        this.closeAdmission('the graph is closing');
        // Started work finishes: nothing is signalled, and the runner's
        // lifetime is its whole subtree's.
        await this.input.runner.settle();
        const report: DrainReport = {
          survivors: [...this.input.runner.survivorRecords],
          holders: othersHolding(this.input.lock),
        };
        this.input.lock.release();
        this.input.onClosed();
        return report;
      })();
    }
    return this.closing;
  }
}
