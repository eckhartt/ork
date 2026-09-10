#!/usr/bin/env bun
/**
 * Gate 11: old writers are excluded, proved against artifacts that really are
 * old.
 *
 * "Run actual supported legacy packaged CLI/daemon/migration artifacts against
 * disposable cutover fixtures: already-open legacy processes block
 * preparation; retired managed entry points refuse; post-conversion ordinary
 * and migration entry points reject format 3. A synthetic format predicate
 * test alone is insufficient evidence of old-writer exclusion. Save the tested
 * legacy artifact IDs in release evidence." (specification `01M21RJYQP`,
 * testing gate 11.)
 *
 * The sentence that matters is the second-last one. Everywhere else in this
 * repository "a legacy repository" is a fixture: a repository this build
 * initialized, with `{"format":2}` written over its manifest afterwards. That
 * proves the *predicate* and nothing about the binaries, which is exactly what
 * the gate says is not enough. Nothing in this branch is old — the cutover
 * retired all of it — so the retired artifacts have to be built from the
 * revision that still had them.
 *
 * That is what this script does: `git archive` the named revision into a
 * throwaway directory, install and build it there, bundle it with its own
 * bundler, and run *those* files. They are unmodified — no patch, no shim, no
 * define — and they run on Node, which is the runtime they were supported on;
 * `node` is therefore a prerequisite here, and the script says so rather than
 * quietly running them on a runtime they never shipped for.
 *
 * Their IDs, recorded in the evidence, are the SHA-256 of each artifact plus
 * the revision they were archived from. The `ORK_BUILD` string those bundles
 * carry is `nogit@<time>`, because a `git archive` extraction has no checkout
 * to read a revision from — which is precisely why the digest, not that
 * string, is the identity.
 *
 *   bun scripts/legacy-exclusion.mjs
 *   bun scripts/legacy-exclusion.mjs --rev v0.3.0
 *   bun scripts/legacy-exclusion.mjs --artifacts /tmp/already-built --json out.json
 *
 * `--artifacts` names a directory holding `cli/ork.mjs`, `daemon/main.mjs` and
 * `daemon/init.mjs` already built, so a second run costs nothing.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const resources = join(root, 'app/src-tauri/resources');

if (!process.versions.bun) {
  console.error('legacy-exclusion runs on Bun 1.4.2 or newer: bun scripts/legacy-exclusion.mjs');
  process.exit(1);
}
const BUN = process.execPath;

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(name);
  return at === -1 ? fallback : argv[at + 1];
};
const REV = flag('--rev', 'main');
const PREBUILT = flag('--artifacts', process.env.ORK_LEGACY_ARTIFACTS ?? null);
const JSON_OUT = flag('--json', null);

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok' : 'FAIL'} - ${name}${ok ? '' : `: ${detail}`}`);
  if (!ok) failures += 1;
};

/**
 * The Node the retired artifacts are run on.
 *
 * They predate the runtime ruling (`01M21P31YA`) and shipped for Node; running
 * them on Bun would be testing a combination that was never supported, and a
 * refusal from the wrong runtime would prove nothing about old-writer
 * exclusion.
 */
const NODE = (() => {
  const which = spawnSync('sh', ['-c', 'command -v node'], { encoding: 'utf8' });
  const path = (which.stdout ?? '').trim();
  if (path === '') {
    console.error(
      'gate 11 needs `node` on PATH: the retired artifacts shipped for Node, and running them ' +
        'on Bun would prove nothing about the binaries users actually have.',
    );
    process.exit(1);
  }
  return path;
})();

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ork-legacy-')));
// The same guard the packaged smoke opens with: nothing here may reach the
// developer's own home, service or atc.
process.env.ORK_ATC_EVENTS_SOCKET = join(scratch, 'no-atc.sock');
// The legacy build's own name for it — a retired daemon connects to the live
// atc otherwise, which is somebody's real agent fleet.
process.env.ATC_EVENTS_SOCKET = join(scratch, 'no-atc.sock');

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// ── the retired artifacts ───────────────────────────────────────────────

/**
 * Build the packaged artifacts of `rev` into a directory of their own.
 *
 * `git archive` rather than a worktree or a checkout: it writes a plain tree
 * with no `.git`, so nothing here can touch the branch the caller is on, and
 * the extraction is disposable by construction. The tree is then installed and
 * bundled by *its own* scripts — this build's bundler would produce this
 * build's artifacts, which is the opposite of the point.
 */
function buildLegacy(rev) {
  if (PREBUILT !== null) {
    console.log(`# retired artifacts: ${PREBUILT} (prebuilt)`);
    return { dir: PREBUILT, rev: 'prebuilt', src: null };
  }
  const src = join(scratch, 'legacy-src');
  mkdirSync(src, { recursive: true });
  console.log(`# archiving ${rev} into ${src}`);
  const tar = spawnSync('sh', ['-c', `git archive ${rev} | tar -x -C ${src}`], {
    cwd: root,
    encoding: 'utf8',
  });
  if (tar.status !== 0) {
    console.error(`git archive ${rev} failed: ${tar.stderr}`);
    process.exit(1);
  }
  console.log('# installing and bundling it with its own scripts');
  execFileSync(BUN, ['install'], { cwd: src, stdio: 'inherit' });
  // Its bundler runs `npm run build` and drives esbuild; it is that build's
  // code and is run unmodified, on Node, the way that build ran it.
  execFileSync(NODE, ['scripts/bundle-resources.mjs'], { cwd: src, stdio: 'inherit' });
  return { dir: join(src, 'app/src-tauri/resources'), rev, src };
}

const legacy = buildLegacy(REV);
const artifacts = {
  cli: join(legacy.dir, 'cli/ork.mjs'),
  daemon: join(legacy.dir, 'daemon/main.mjs'),
  init: join(legacy.dir, 'daemon/init.mjs'),
};
for (const [name, path] of Object.entries(artifacts)) {
  if (!existsSync(path)) {
    console.error(`the retired ${name} is not at ${path}`);
    process.exit(1);
  }
}
const artifactIds = Object.fromEntries(
  Object.entries(artifacts).map(([name, path]) => [
    name,
    { path, sha256: sha256(path), bytes: readFileSync(path).length },
  ]),
);
const legacyStamp = existsSync(join(legacy.dir, 'BUILD'))
  ? readFileSync(join(legacy.dir, 'BUILD'), 'utf8').trim()
  : null;

console.log('');
console.log(`# retired artifacts from ${legacy.rev}${legacyStamp ? ` (stamp ${legacyStamp})` : ''}`);
for (const [name, id] of Object.entries(artifactIds)) {
  console.log(`#   ${name.padEnd(6)} sha256 ${id.sha256}`);
}
console.log('');

// ── running them ────────────────────────────────────────────────────────

const legacyEnv = (extra = {}) => ({
  ...process.env,
  ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
  ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
  ...extra,
});

/** One retired artifact, run the way its build ran it. */
const runLegacy = (artifact, cwd, ...args) =>
  spawnSync(NODE, [artifacts[artifact], ...args], { cwd, encoding: 'utf8', env: legacyEnv() });

/** This build's packaged CLI, on system Bun, at `home`. */
const cli = (home, args, cwd = scratch) => {
  const res = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
    cwd,
    encoding: 'utf8',
    env: legacyEnv({ ORK_HOME: home, ORK_BUN: BUN }),
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout ?? '');
  } catch {
    /* the caller reports what it got */
  }
  return { ...res, json };
};

const gitIn = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/**
 * A repository the retired CLI made: a real `ork init` from that build, so its
 * manifest, its taxonomy, its branch layout and its format stamp are that
 * build's own output rather than this one's with a `2` written over it.
 */
function retiredRepository(name) {
  const repo = join(scratch, name);
  mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '--quiet', '-b', 'main', '.');
  writeFileSync(join(repo, 'README.md'), `${name}\n`);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '--quiet', '-m', 'init');
  const init = runLegacy('cli', repo, 'init');
  if (init.status !== 0) {
    console.error(`the retired ork init failed in ${repo}: ${init.stdout}${init.stderr}`);
    process.exit(1);
  }
  const format = JSON.parse(gitIn(repo, 'show', 'orchestrator:manifest.json'));
  return { repo, format: format.format, head: () => gitIn(repo, 'rev-parse', 'orchestrator') };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitFor = (predicate, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return predicate();
};

const evidence = {
  gate: 11,
  at: new Date().toISOString(),
  revision: legacy.rev,
  runtime: { legacy: NODE, current: BUN, bun: process.versions.bun },
  artifacts: artifactIds,
  legacyStamp,
  probes: {},
};

const strays = [];

try {
  // ── 1. an already-open legacy process blocks preparation ─────────────
  //
  // The one thing a lock cannot do. "A socket lock cannot stop an already-open
  // old store, so it has to exit" — the old daemon opened the graph before
  // this build existed, and the only safe answer is to refuse and name it.
  {
    const home = join(scratch, 'home-open');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const repo = retiredRepository('open-repo');
    check(
      'the retired CLI initialized a real format-2 repository',
      repo.format === 2,
      `manifest format ${repo.format}`,
    );

    const before = repo.head();
    const daemon = spawn(NODE, [artifacts.daemon], {
      cwd: repo.repo,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: legacyEnv(),
    });
    strays.push(daemon.pid);
    const endpoint = join(repo.repo, '.git', 'ork', 'ork.sock');
    const up = waitFor(() => existsSync(endpoint), 15_000);
    check('the retired daemon is up and holding its per-repository endpoint', up, endpoint);

    const recents = join(scratch, 'recents-open.json');
    writeFileSync(
      recents,
      JSON.stringify({
        version: 1,
        repos: [{ path: repo.repo, name: 'open-repo', lastOpened: '2026-09-05T12:00:00.000Z' }],
      }) + '\n',
    );

    const blocked = cli(home, [
      'migrate',
      '--shared-daemon',
      '--initial',
      '--recents',
      recents,
      '--json',
    ]);
    check(
      'the cutover refuses to prepare while a retired daemon holds the repository',
      blocked.status !== 0 && blocked.json?.error?.code === 'ORK_CUTOVER_BLOCKED',
      `exit ${blocked.status} ${JSON.stringify(blocked.json ?? blocked.stdout)}`,
    );
    check(
      'and it names the endpoint that blocked it, and what to do about it',
      (blocked.json?.error?.message ?? '').includes(endpoint) &&
        /stop it with the old ork/.test(blocked.json?.error?.message ?? ''),
      blocked.json?.error?.message ?? '(no message)',
    );
    check(
      'and nothing was converted: the branch is exactly where the retired build left it',
      repo.head() === before &&
        JSON.parse(gitIn(repo.repo, 'show', 'orchestrator:manifest.json')).format === 2,
      `head ${repo.head()} vs ${before}`,
    );

    daemon.kill('SIGTERM');
    waitFor(() => !alive(daemon.pid), 5000);
    rmSync(endpoint, { force: true });

    evidence.probes.preparationBlocked = {
      endpoint,
      code: blocked.json?.error?.code ?? null,
      headUnchanged: repo.head() === before,
    };
  }

  // ── 2. retired managed entry points refuse ───────────────────────────
  //
  // The cutover moves the installed shim aside and puts a refusal in its
  // place, so a user whose PATH still finds `ork` is told the home is in
  // maintenance rather than being handed a client that would open the store
  // under it. The fixture is a real populated home — this build's own install
  // layout — with the cutover stopped at `cutover-prepared`, which is the
  // instant after the entry points are retired.
  {
    const home = join(scratch, 'home-retired');
    const repo = retiredRepository('retired-repo');
    const homeRs = readFileSync(join(root, 'app/src-tauri/src/home.rs'), 'utf8');
    const shimText = homeRs.match(/pub const SHIM: &str = r#"([\s\S]*?)"#;/)?.[1] ?? null;
    if (shimText === null) {
      check('home.rs still declares the shim as a raw string', false, 'SHIM const not found');
    } else {
      const stamp = JSON.parse(readFileSync(join(resources, 'ork-build.json'), 'utf8')).id;
      const safe = stamp.replace(/[^A-Za-z0-9.@_-]/g, '-');
      mkdirSync(join(home, 'bin'), { recursive: true, mode: 0o700 });
      cpSync(resources, join(home, 'versions', safe), { recursive: true });
      symlinkSync(join('versions', safe), join(home, 'current'));
      const shim = join(home, 'bin', 'ork');
      writeFileSync(shim, shimText);
      chmodSync(shim, 0o755);
      const shimBefore = readFileSync(shim, 'utf8');

      const recents = join(scratch, 'recents-retired.json');
      writeFileSync(
        recents,
        JSON.stringify({
          version: 1,
          repos: [
            { path: repo.repo, name: 'retired-repo', lastOpened: '2026-09-05T12:00:00.000Z' },
          ],
        }) + '\n',
      );

      const killed = spawnSync(
        BUN,
        [
          join(resources, 'cli/ork.mjs'),
          'migrate',
          '--shared-daemon',
          '--initial',
          '--recents',
          recents,
          '--json',
        ],
        {
          cwd: scratch,
          encoding: 'utf8',
          env: legacyEnv({
            ORK_HOME: home,
            ORK_BUN: BUN,
            ORK_LOCAL_STATE_KILL_AT: 'cutover-prepared',
          }),
        },
      );
      check(
        'the cutover was stopped at cutover-prepared, with the entry points retired',
        killed.status !== 0 && readFileSync(shim, 'utf8') !== shimBefore,
        `exit ${killed.status}; shim ${readFileSync(shim, 'utf8') === shimBefore ? 'unchanged' : 'changed'}`,
      );

      const onPath = `${dirname(BUN)}:${process.env.PATH ?? ''}`;
      const refused = spawnSync(shim, ['ls'], {
        cwd: repo.repo,
        encoding: 'utf8',
        env: legacyEnv({ ORK_HOME: home, ORK_BUN: '', PATH: onPath }),
      });
      check(
        'the retired managed entry point refuses, and says the home is in maintenance',
        refused.status !== 0 && /in maintenance/.test(refused.stderr ?? ''),
        `exit ${refused.status} ${JSON.stringify((refused.stderr ?? '').slice(0, 200))}`,
      );
      check(
        'and it refuses without running a client at all: no usage, no graph, no store',
        !/^Usage:/m.test(refused.stdout ?? '') && (refused.stdout ?? '') === '',
        `stdout ${JSON.stringify((refused.stdout ?? '').slice(0, 200))}`,
      );

      // The original bytes are in the recovery set, not gone: the retirement
      // is reversible, which is what makes it safe to do before conversion.
      const migrations = join(home, 'migrations');
      const kept = existsSync(migrations)
        ? readdirSync(migrations, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => join(entry.parentPath, entry.name))
            .filter((path) => readFileSync(path, 'utf8') === shimBefore)
        : [];
      check(
        'the shim it replaced was copied into the recovery set first',
        kept.length > 0,
        `no copy of the installed shim under ${migrations}`,
      );

      // And the home really is closed: this build's own CLI is refused too.
      const ordinary = cli(home, ['--repo', repo.repo, 'ls', '--json']);
      check(
        'ordinary work on that home is refused while it is in maintenance',
        ordinary.status !== 0 &&
          /ORK_SERVICE_MAINTENANCE|maintenance/.test(
            `${ordinary.stdout ?? ''}${ordinary.stderr ?? ''}`,
          ),
        `exit ${ordinary.status} ${JSON.stringify((ordinary.stdout ?? ordinary.stderr ?? '').slice(0, 200))}`,
      );

      evidence.probes.retiredEntryPoints = {
        shim,
        exit: refused.status,
        recoverySetHasOriginal: kept.length > 0,
      };
    }
  }

  // ── 3. post-conversion, every retired entry point rejects format 3 ───
  //
  // The one the gate is really about. The repository is converted by this
  // build, and then each artifact of the retired build is pointed at it: the
  // ordinary CLI, the migration command, the per-repository daemon, and the
  // one-shot initializer the cutover retired. Each must refuse on the format
  // stamp *before* it opens anything, and leave the branch untouched.
  {
    const home = join(scratch, 'home-converted');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const repo = retiredRepository('converted-repo');
    const beforeConversion = repo.head();

    const recents = join(scratch, 'recents-converted.json');
    writeFileSync(
      recents,
      JSON.stringify({
        version: 1,
        repos: [
          { path: repo.repo, name: 'converted-repo', lastOpened: '2026-09-05T12:00:00.000Z' },
        ],
      }) + '\n',
    );
    const cutover = cli(home, [
      'migrate',
      '--shared-daemon',
      '--initial',
      '--recents',
      recents,
      '--json',
    ]);
    check(
      'this build converts the retired repository to format 3',
      cutover.status === 0 &&
        cutover.json?.state === 'ready' &&
        JSON.parse(gitIn(repo.repo, 'show', 'orchestrator:manifest.json')).format === 3,
      `exit ${cutover.status} ${JSON.stringify(cutover.json?.error ?? cutover.json?.state)}`,
    );
    cli(home, ['daemon', 'stop', '--json']);

    const converted = repo.head();
    check(
      'and the conversion is a commit on the data branch, not a rewrite of history',
      converted !== beforeConversion,
      `head ${converted}`,
    );

    const attempts = {
      'the retired CLI reading the graph': runLegacy('cli', repo.repo, 'ls'),
      'the retired CLI writing a node': runLegacy(
        'cli',
        repo.repo,
        'create',
        'feature',
        'an old writer',
      ),
      'the retired migration command': runLegacy('cli', repo.repo, 'migrate'),
      'the retired per-repository daemon': runLegacy('daemon', repo.repo),
      'the retired one-shot initializer': runLegacy('init', repo.repo),
    };

    const refusals = {};
    for (const [what, res] of Object.entries(attempts)) {
      const said = `${res.stdout ?? ''}${res.stderr ?? ''}`;
      const refused = res.status !== 0 && /format is 3|format 3/.test(said);
      check(
        `${what} rejects format 3`,
        refused,
        `exit ${res.status} ${JSON.stringify(said.slice(0, 220))}`,
      );
      refusals[what] = { exit: res.status, said: said.trim().split('\n')[0] ?? '' };
    }

    check(
      'and after all five, the data branch is byte-for-byte where the conversion left it',
      repo.head() === converted,
      `head ${repo.head()} vs ${converted}`,
    );
    check(
      'the retired daemon bound no endpoint on the converted repository',
      !existsSync(join(repo.repo, '.git', 'ork', 'ork.sock')),
      'a retired daemon left a socket behind',
    );

    evidence.probes.postConversion = {
      head: converted,
      format: 3,
      refusals,
      headUnchanged: repo.head() === converted,
    };
  }
} finally {
  for (const pid of strays) {
    if (pid === undefined || !alive(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  // Anything this run elected, before the directory goes.
  for (const entry of readdirSync(scratch, { withFileTypes: true, recursive: true })) {
    if (entry.name !== 'service.json' || !entry.isFile()) continue;
    try {
      const pid = JSON.parse(readFileSync(join(entry.parentPath, entry.name), 'utf8')).pid;
      if (typeof pid === 'number' && alive(pid)) process.kill(pid, 'SIGKILL');
    } catch {
      /* nothing to end */
    }
  }
  rmSync(scratch, { recursive: true, force: true });
}

evidence.failures = failures;
if (JSON_OUT !== null) {
  writeFileSync(JSON_OUT, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`\nwrote ${JSON_OUT}`);
}

console.log('');
console.log(`gate 11: ${failures === 0 ? 'every probe passed' : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
